import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { neonConfig } from '@neondatabase/serverless'
import jwt from 'jsonwebtoken'
import handler from '../api/inventory-balance.js'

// All SQL executes against an isolated PostgreSQL database in memory. No live DB.
test('production API connects confirmed receipts to stock atomically', async t => {
  const db = new PGlite(), previousFetch = neonConfig.fetchFunction
  const previousUrl = process.env.DATABASE_URL, previousSecret = process.env.JWT_SECRET
  process.env.DATABASE_URL = 'postgresql://test:test@localhost/test'
  process.env.JWT_SECRET = 'production-local-test'
  let beforeBatch, snapshotReads = 0
  const execute = async (connection, { query, params }) => {
    const result = await connection.query(query, params)
    return { fields: result.fields.map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: result.rows.map(row => result.fields.map(f => {
      const v = row[f.name]
      return v == null ? null : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v)
    })) }
  }
  neonConfig.fetchFunction = async (_url, options) => {
    const request = JSON.parse(options.body)
    try {
      if (request.queries?.length === 2 && request.queries[0].query.includes('SELECT value,revision') && request.queries[1].query.includes('inventory_balance')) snapshotReads++
      if (request.queries && beforeBatch) { const callback = beforeBatch; beforeBatch = null; await callback() }
      const data = request.queries ? await db.transaction(async tx => {
        const results = []
        for (const query of request.queries) results.push(await execute(tx, query))
        return { results }
      }) : await execute(db, request)
      return { ok: true, json: async () => data }
    } catch (e) { return { ok: false, status: 400, json: async () => ({ message: e.message, code: e.code }) } }
  }
  const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET)
  const call = async (body, method = 'POST', action = 'production', auth = token) => {
    const response = { code: 200, setHeader() {}, status(code) { this.code = code; return this }, json(body) { this.body = body; return this } }
    await handler({ method, query: { action }, body, headers: { authorization: `Bearer ${auth}` } }, response)
    return response
  }
  const ok = async (...args) => { const r = await call(...args); assert.equal(r.code, 200, JSON.stringify(r.body)); return r.body }
  const get = () => ok(undefined, 'GET')
  const post = async body => { const current = await get(); return ok({ expectedRevision: current.revision, ...body }) }
  const balance = async () => (await db.query('SELECT quantity FROM inventory_balance ORDER BY id')).rows.map(r => r.quantity)
  try {
    await db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,role TEXT); INSERT INTO users VALUES(1,'admin','admin'),(2,'staff','user')")
    await ok({ rows: [{ Style: 'A', Color: 'Black', Size: 'S', Quantity: 0 }, { Style: 'A', Color: 'Black', Size: 'M', Quantity: 0 }] }, 'POST', 'init')
    await t.test('admin access is required', async () => {
      assert.equal((await call(undefined, 'GET', 'production', jwt.sign({ userId: 2 }, process.env.JWT_SECRET))).code, 403)
      assert.equal((await call(undefined, 'GET', 'production', 'invalid')).code, 401)
    })
    await t.test('overview reads production and Miami stock in a single snapshot', async () => {
      const count = snapshotReads
      await get()
      assert.equal(snapshotReads, count + 1)
    })
    await t.test('server refuses invented colors and stale IDs even when Excel validation is bypassed', async () => {
      const before = await get()
      for (const extra of [{ color: '黑色' }, { size: 'XL' }, { inventoryId: 999 }]) {
        const response = await call({ action: 'import', reference: 'INVALID', expectedRevision: before.revision, rows: [{ style: 'A', color: 'Black', size: 'S', quantity: 10, ...extra }] })
        assert.equal(response.code, 400, JSON.stringify(response.body))
        assert.match(response.body.error, /第2行/)
      }
      const after = await get()
      assert.equal(after.revision, before.revision)
      assert.equal(after.state.batches.length, 0)
      assert.deepEqual(await balance(), [0, 0])
    })
    await post({ action: 'import', reference: 'P001', date: '2026-11-20', rows: [{ carton: 'MIX', style: 'a', color: 'black', size: 's', quantity: 250 }, { carton: 'MIX', style: 'A', color: 'Black', size: 'M', quantity: 250 }] })
    let state = await get(), lots = state.report.flatMap(r => r.lots)
    await t.test('imports and dispatch do not alter existing Miami inventory', async () => {
      assert.deepEqual(await balance(), [0, 0])
      await post({ action: 'ship', reference: 'S001', date: '2026-11-21', lines: lots.map(l => ({ lotId: l.id, quantity: 100 })) })
      state = await get()
      assert.deepEqual(await balance(), [0, 0])
      assert.deepEqual(state.report.map(r => [r.guatemala, r.transit]), [[150, 100], [150, 100]])
    })
    const shipmentId = state.state.shipments[0].id
    await t.test('partial mixed-carton receipt updates production, balance, and IN ledger once', async () => {
      const payload = { expectedRevision: state.revision, action: 'receive', reference: 'R001', date: '2026-11-28', shipmentId, lines: lots.map(l => ({ lotId: l.id, quantity: 98 })) }
      await ok(payload)
      assert.deepEqual(await balance(), [98, 98])
      assert.equal((await call(payload)).code, 409)
      assert.deepEqual(await balance(), [98, 98])
      state = await get()
      assert.deepEqual(state.report.map(r => [r.received, r.transit]), [[98, 2], [98, 2]])
      assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM inventory_txn_rows WHERE txn_type='in'")).rows[0].n, 2)
      assert.equal((await db.query("SELECT MIN(business_day)::text AS day FROM inventory_txn_rows WHERE txn_type='in'")).rows[0].day, '2026-11-28')
      assert.equal(state.warnings.length, 0)
    })
    await t.test('live Miami stock includes subsequent sales and returns', async () => {
      await db.exec('UPDATE inventory_balance SET quantity=83')
      state = await get()
      assert.deepEqual(state.report.map(r => [r.miami, r.total, r.produced]), [[83, 235, 250], [83, 235, 250]])
    })
    await t.test('revision changes between read and receipt transaction change neither side', async () => {
      const before = await get(), receipts = before.state.receipts.length
      beforeBatch = () => db.exec("UPDATE production_inventory_state SET revision=revision+1 WHERE key='state'")
      const r = await call({ expectedRevision: before.revision, action: 'receive', reference: 'R-RACE', shipmentId, lines: [{ lotId: lots[0].id, quantity: 1 }] })
      assert.equal(r.code, 409, JSON.stringify(r.body))
      assert.deepEqual(await balance(), [83, 83])
      assert.equal((await get()).state.receipts.length, receipts)
    })
    await t.test('an inventory write failure rolls back production and receipt audit', async () => {
      await db.exec("CREATE FUNCTION reject_production_stock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated write failure'; END $$; CREATE TRIGGER reject_stock BEFORE UPDATE ON inventory_balance FOR EACH ROW EXECUTE FUNCTION reject_production_stock()")
      const before = await get()
      const response = await call({ expectedRevision: before.revision, action: 'receive', reference: 'R-FAIL', shipmentId, lines: [{ lotId: lots[0].id, quantity: 1 }] })
      assert.equal(response.code, 500)
      const after = await get()
      assert.deepEqual(after.state, before.state)
      assert.equal(after.revision, before.revision)
      assert.deepEqual(await balance(), [83, 83])
      await db.exec('DROP TRIGGER reject_stock ON inventory_balance')
    })
    await t.test('a production state write failure also rolls back live inventory', async () => {
      await db.exec("CREATE FUNCTION reject_production_state() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated production state failure'; END $$; CREATE TRIGGER reject_state BEFORE UPDATE ON production_inventory_state FOR EACH ROW EXECUTE FUNCTION reject_production_state()")
      const before = await get()
      const response = await call({ expectedRevision: before.revision, action: 'receive', reference: 'R-STATE-FAIL', shipmentId, lines: [{ lotId: lots[0].id, quantity: 1 }] })
      assert.equal(response.code, 500)
      assert.deepEqual(await balance(), [83, 83])
      assert.deepEqual((await get()).state, before.state)
      await db.exec('DROP TRIGGER reject_state ON production_inventory_state')
    })
    await t.test('missing targets and stock overflow reject receipts without touching production', async () => {
      const before = await get()
      await db.exec('UPDATE inventory_balance SET quantity=2147483647 WHERE id=1')
      let response = await call({ expectedRevision: before.revision, action: 'receive', reference: 'R-OVER', shipmentId, lines: [{ lotId: lots.find(l => l.size === 'S').id, quantity: 1 }] })
      assert.equal(response.code, 409)
      assert.equal((await get()).revision, before.revision)
      await db.exec("UPDATE inventory_balance SET quantity=83 WHERE id=1; UPDATE inventory_balance SET color='Changed' WHERE id=2")
      response = await call({ expectedRevision: before.revision, action: 'receive', reference: 'R-MISSING', shipmentId, lines: [{ lotId: lots.find(l => l.size === 'M').id, quantity: 1 }] })
      assert.equal(response.code, 400)
      assert.equal((await get()).revision, before.revision)
      await post({ action: 'map', sku: before.report.find(r => r.size === 'M').key, targetId: 2, reason: '核实库存颜色名称修正', confirmRemap: true })
      await post({ action: 'receive', reference: 'R-MAPPED', shipmentId, lines: [{ lotId: lots.find(l => l.size === 'M').id, quantity: 1 }] })
      assert.deepEqual(await balance(), [83, 84])
    })
    await t.test('rolled-back receipt transactions are visible as reconciliation warnings', async () => {
      await db.exec("UPDATE inventory_transactions SET rolled_back_at=NOW() WHERE source_file LIKE 'Goods receipt: Production:%'")
      assert.ok((await get()).warnings.length > 0)
    })
    await t.test('duplicate catalog review is independent and receipt only updates the selected row', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('80405W','Yellow/Pink','1XL',20),('80405W','Yellow/Pink','1X',30)")
      const before = await get(), group = before.catalogGroups.find(g => g.style === '80405W')
      assert.equal(group.members.length, 2); assert.equal(group.quantity, 50); assert.equal(group.target, null)
      await post({ action: 'import', reference: 'P-DUP', rows: [{ style: '80405W', color: 'Yellow/Pink', size: '1XL', quantity: 100 }] })
      let data = await get(), row = data.report.find(r => r.style === '80405W')
      assert.equal(row.miami, 50); assert.equal(row.target, null)
      await post({ action: 'ship', reference: 'S-DUP', lines: [{ lotId: row.lots[0].id, quantity: 10 }] })
      const shipment = (await get()).state.shipments.at(-1)
      data = await get()
      let response = await call({ expectedRevision: data.revision, action: 'receive', reference: 'R-DUP', shipmentId: shipment.id, lines: [{ lotId: row.lots[0].id, quantity: 10 }] })
      assert.equal(response.code, 400, 'ambiguous receipts must not guess which row to increment')
      const target = group.members.find(m => m.size === '1XL')
      const quantities = await balance()
      await post({ action: 'catalog-review', sku: group.key, signature: group.signature, targetId: target.id, confirmSameSku: true })
      assert.deepEqual(await balance(), quantities, 'review changes no existing balance')
      data = await get(); row = data.report.find(r => r.style === '80405W')
      assert.equal(row.target.id, target.id); assert.equal(row.miami, 50)
      assert.equal(data.catalogGroups.find(g => g.key === group.key).reviewed, true)
      await post({ action: 'receive', reference: 'R-DUP', shipmentId: shipment.id, lines: [{ lotId: row.lots[0].id, quantity: 10 }] })
      const stocks = (await db.query("SELECT size,quantity FROM inventory_balance WHERE style='80405W' ORDER BY size")).rows
      assert.deepEqual(stocks, [{ size: '1X', quantity: 30 }, { size: '1XL', quantity: 30 }])
      data = await get()
      assert.equal(data.report.find(r => r.style === '80405W').miami, 60)
      assert.equal(data.catalogGroups.find(g => g.key === group.key).reviewed, true, 'sales and receipt quantities do not invalidate a review')
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('80405W','yellow/pink','1X',1)")
      data = await get()
      assert.equal(data.catalogGroups.find(g => g.key === group.key).reviewed, false)
      assert.equal(data.report.find(r => r.style === '80405W').target, null)
      response = await call({ expectedRevision: data.revision, action: 'catalog-review', sku: group.key, signature: group.signature, targetId: target.id, confirmSameSku: true })
      assert.equal(response.code, 400, 'stale group membership cannot be approved')
    })
    await t.test('catalog changes during receipt or import reject both sides atomically', async () => {
      let before = await get()
      const sLot = before.report.find(row => row.style === 'A' && row.size === 'S').lots[0]
      const payload = { expectedRevision: before.revision, action: 'receive', reference: 'R-CATALOG-RACE', shipmentId, lines: [{ lotId: sLot.id, quantity: 1 }] }
      const quantities = await balance()
      beforeBatch = () => db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('a','Black','S',4)")
      const response = await call(payload)
      assert.equal(response.code, 409)
      assert.equal((await get()).state.receipts.length, before.state.receipts.length)
      assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=1')).rows[0].quantity, quantities[0])
      await db.exec("DELETE FROM inventory_balance WHERE style='a'")
      before = await get()
      beforeBatch = () => db.exec("UPDATE inventory_balance SET color='Black ' WHERE id=1")
      const imported = await call({ expectedRevision: before.revision, action: 'import', reference: 'P-CATALOG-RACE', rows: [{ carton: 'NEW', style: 'A', color: 'Black', size: 'S', quantity: 1 }] })
      assert.equal(imported.code, 409)
      assert.equal((await get()).state.batches.length, before.state.batches.length)
      await db.exec("UPDATE inventory_balance SET color='Black' WHERE id=1")
    })
    await t.test('catalog review is revalidated inside its transaction', async () => {
      const before = await get(), group = before.catalogGroups.find(g => g.style === '80405W')
      const target = group.members[0]
      beforeBatch = () => db.query('UPDATE inventory_balance SET color=$1 WHERE id=$2', ['Yellow/Pink ', target.id])
      const response = await call({ expectedRevision: before.revision, action: 'catalog-review', sku: group.key, signature: group.signature, targetId: target.id, confirmSameSku: true })
      assert.equal(response.code, 409)
      assert.equal((await get()).state.catalogReviews.length, before.state.catalogReviews.length)
    })
    await t.test('lost-response retries cannot repeat adjustments or receipts', async () => {
      let before = await get(), lot = before.report.find(row => row.style === 'A' && row.size === 'S').lots[0]
      const adjust = { expectedRevision: before.revision, requestId: 'adjust-retry-00001', action: 'adjust', lotId: lot.id, quantity: -1, reason: 'verified adjustment' }
      await ok(adjust)
      assert.equal((await ok(adjust)).replayed, true)
      let after = await get()
      assert.equal(after.state.adjustments.length, before.state.adjustments.length + 1)
      assert.equal((await call({ ...adjust, expectedRevision: after.revision, quantity: -2 })).code, 409)
      before = after
      const payload = { expectedRevision: before.revision, requestId: 'receipt-retry-0001', action: 'receive', reference: 'R-RETRY', shipmentId, lines: [{ lotId: lot.id, quantity: 1 }] }
      const quantities = await balance()
      await ok(payload)
      assert.equal((await ok(payload)).replayed, true)
      assert.equal((await balance())[0], quantities[0] + 1)
      after = await get()
      assert.equal(after.state.receipts.length, before.state.receipts.length + 1)
    })
    await t.test('inventory renames preserve historical lots and do not count Miami stock twice', async () => {
      await db.exec("CREATE TABLE IF NOT EXISTS inventory_style_aliases(alias_key TEXT PRIMARY KEY,style TEXT NOT NULL); INSERT INTO inventory_style_aliases(alias_key,style) VALUES('A','RENAMED') ON CONFLICT(alias_key) DO UPDATE SET style=EXCLUDED.style; UPDATE inventory_balance SET style='RENAMED' WHERE style='A'")
      await post({ action: 'import', reference: 'P-RENAMED', rows: [{ carton: 'RENAME', style: 'RENAMED', color: 'Black', size: 'S', quantity: 5 }] })
      let data = await get()
      const rows = data.report.filter(r => r.style === 'RENAMED' && r.color === 'Black' && r.size === 'S')
      assert.equal(rows.length, 1); assert.equal(rows[0].produced, 255); assert.equal(rows[0].sourceKeys.length, 2)
      const oldLot = rows[0].lots.find(l => l.style === 'A'), quantity = (await balance())[0]
      await post({ action: 'receive', reference: 'R-AFTER-RENAME', shipmentId, lines: [{ lotId: oldLot.id, quantity: 1 }] })
      assert.equal((await balance())[0], quantity + 1)
      data = await get()
      assert.equal(data.state.batches[0].rows[0].style, 'A')
    })

    await t.test('corrections undo only their own stock delta, enforce dependencies and replay once', async () => {
      await post({ action: 'import', reference: 'P-CORRECT', rows: [{ carton: 'FIX', style: 'RENAMED', color: 'Black', size: 'S', quantity: 100 }] })
      let data = await get(), batch = data.state.batches.at(-1), lotId = batch.rows[0].id
      await post({ action: 'ship', reference: 'S-CORRECT', lines: [{ lotId, quantity: 80 }] })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-CORRECT', shipmentId: shipment.id, lines: [{ lotId, quantity: 30 }] })
      data = await get()
      const receipt = data.state.receipts.at(-1), stockId = receipt.lines[0].target.id
      const undo = { action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '重复收货登记', requestId: crypto.randomUUID() }
      let response = await call({ expectedRevision: data.revision, action: 'void', targetType: 'shipments', targetId: shipment.id, reason: '错误发货' })
      assert.equal(response.code, 400); assert.match(response.body.error, /先撤销.*收货/)
      // Later sales and returns are represented by a current stock of 45, not
      // the receipt-time snapshot. Undo 30 must preserve the other 15 units.
      await db.query('UPDATE inventory_balance SET quantity=45 WHERE id=$1', [stockId])
      const before = await get()
      await ok({ ...undo, expectedRevision: before.revision })
      assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=$1', [stockId])).rows[0].quantity, 15)
      data = await get()
      assert.equal(data.state.receipts.at(-1).voided.reason, undo.reason)
      assert.equal(data.report.find(r => r.lots.some(l => l.id === lotId)).transit >= 80, true)
      assert.equal((await db.query('SELECT rolled_back_at IS NOT NULL AS undone FROM inventory_transactions WHERE source_hash=$1', [receipt.inventoryHash])).rows[0].undone, true)
      assert.equal(data.warnings.length, before.warnings.length)
      const replay = await ok({ ...undo, expectedRevision: before.revision })
      assert.equal(replay.replayed, true)
      assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=$1', [stockId])).rows[0].quantity, 15)
      await post({ action: 'void', targetType: 'shipments', targetId: shipment.id, reason: '错误发货' })
      assert.equal((await get()).report.flatMap(r => r.lots).find(l => l.id === lotId).guatemala, 100)
      await post({ action: 'edit-batch', targetId: batch.id, reference: 'P-CORRECT-EDITED', rows: [{ carton: 'FIX', style: 'RENAMED', color: 'Black', size: 'S', quantity: 90 }], reason: '生产原数更正' })
      data = await get(); batch = data.state.batches.at(-1)
      assert.equal(batch.rows[0].quantity, 90)
      assert.equal(data.state.corrections.at(-1).before.rows[0].quantity, 100)
      await post({ action: 'void', targetType: 'batches', targetId: batch.id, reason: '误加批次' })
      assert.equal((await get()).report.flatMap(r => r.lots).some(l => l.id === batch.rows[0].id), false)
      await post({ action: 'restore-batch', targetId: batch.id, reason: '误删恢复' })
      assert.equal((await get()).report.flatMap(r => r.lots).find(l => l.id === batch.rows[0].id).guatemala, 90)
    })
    await t.test('receipt undo refuses insufficient stock and atomically rolls back on failure or races', async () => {
      let data = await get(), batch = data.state.batches.at(-1), lotId = batch.rows[0].id
      await post({ action: 'ship', reference: 'S-UNDO-GUARDS', lines: [{ lotId, quantity: 20 }] })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-UNDO-GUARDS', shipmentId: shipment.id, lines: [{ lotId, quantity: 20 }] })
      data = await get()
      const receipt = data.state.receipts.at(-1), stockId = receipt.lines[0].target.id
      const payload = { action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '更正收货', requestId: crypto.randomUUID() }
      await db.query('UPDATE inventory_balance SET quantity=19 WHERE id=$1', [stockId])
      let before = await get(), response = await call({ ...payload, expectedRevision: before.revision })
      assert.equal(response.code, 409); assert.deepEqual((await get()).state, before.state)
      assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=$1', [stockId])).rows[0].quantity, 19)
      await db.query('UPDATE inventory_balance SET quantity=25 WHERE id=$1', [stockId])
      for (const table of ['inventory_balance', 'production_inventory_state']) {
        await db.exec('CREATE TRIGGER reject_undo BEFORE UPDATE ON ' + table + ' FOR EACH ROW EXECUTE FUNCTION reject_production_stock()')
        before = await get(); response = await call({ ...payload, expectedRevision: before.revision })
        assert.equal(response.code, 500, JSON.stringify(response.body))
        assert.deepEqual((await get()).state, before.state)
        assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=$1', [stockId])).rows[0].quantity, 25)
        assert.equal((await db.query('SELECT rolled_back_at FROM inventory_transactions WHERE source_hash=$1', [receipt.inventoryHash])).rows[0].rolled_back_at, null)
        await db.exec('DROP TRIGGER reject_undo ON ' + table)
      }
      before = await get()
      beforeBatch = () => db.exec("UPDATE production_inventory_state SET revision=revision+1 WHERE key='state'")
      response = await call({ ...payload, expectedRevision: before.revision })
      assert.equal(response.code, 409); assert.deepEqual((await get()).state, before.state)
      before = await get()
      beforeBatch = () => db.query("UPDATE inventory_balance SET color='UNDO-RACE' WHERE id=$1", [stockId])
      response = await call({ ...payload, expectedRevision: before.revision })
      assert.equal(response.code, 409); assert.deepEqual((await get()).state, before.state)
      await db.query("UPDATE inventory_balance SET color='Black' WHERE id=$1", [stockId])
      await db.query('UPDATE inventory_transactions SET rolled_back_at=NOW() WHERE source_hash=$1', [receipt.inventoryHash])
      before = await get(); response = await call({ ...payload, expectedRevision: before.revision })
      assert.equal(response.code, 409); assert.deepEqual((await get()).state, before.state)
      assert.equal((await db.query('SELECT quantity FROM inventory_balance WHERE id=$1', [stockId])).rows[0].quantity, 25)
    })

    await t.test('mixed-SKU undo is all-or-nothing when any one row is insufficient', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('UNDO-TEST','Black','S',0),('UNDO-TEST','Black','M',0)")
      await post({ action: 'import', reference: 'P-MIX-UNDO', rows: ['S', 'M'].map(size => ({ carton: 'MIX-UNDO', style: 'UNDO-TEST', color: 'Black', size, quantity: 10 })) })
      const batch = (await get()).state.batches.at(-1)
      await post({ action: 'ship', reference: 'S-MIX-UNDO', lines: batch.rows.map(r => ({ lotId: r.id, quantity: 10 })) })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-MIX-UNDO', shipmentId: shipment.id, lines: batch.rows.map(r => ({ lotId: r.id, quantity: 10 })) })
      const data = await get(), receipt = data.state.receipts.at(-1)
      await db.query('UPDATE inventory_balance SET quantity=5 WHERE id=$1', [receipt.lines[1].target.id])
      const before = await get(), balances = await balance()
      const r = await call({ action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '混箱核对', expectedRevision: before.revision })
      assert.equal(r.code, 409); assert.deepEqual(await balance(), balances); assert.deepEqual((await get()).state, before.state)
    })

    await t.test('bulk shipping validates uploaded identities and current quantities on the server', async () => {
      await post({ action: 'import', reference: 'P-BULK-SHIP', rows: ['S', 'M'].map(size => ({ carton: 'BULK', style: 'UNDO-TEST', color: 'Black', size, quantity: 50 })) })
      const data = await get(), batch = data.state.batches.at(-1)
      const shippingRows = batch.rows.map(lot => ({ 生产批次: batch.reference, 箱号: lot.carton, 款式: lot.style, 颜色: lot.color, 尺码: lot.size, 本次发货条数: 30, 发货明细编号: lot.id }))
      const balances = await balance()
      for (const invalid of [[shippingRows[0], shippingRows[0]], [{ ...shippingRows[0], 箱号: 'wrong' }], [{ ...shippingRows[0], 本次发货条数: 51 }]]) {
        const r = await call({ action: 'ship', reference: 'BAD-BULK', shippingRows: invalid, expectedRevision: data.revision })
        assert.equal(r.code, 400); assert.deepEqual((await get()).state, data.state); assert.deepEqual(await balance(), balances)
      }
      const payload = { action: 'ship', reference: 'S-BULK-SHIP', shippingRows, expectedRevision: data.revision, requestId: crypto.randomUUID() }
      await ok(payload)
      let after = await get()
      assert.deepEqual(after.state.shipments.at(-1).lines, batch.rows.map(r => ({ lotId: r.id, quantity: 30 })))
      assert.deepEqual(await balance(), balances, 'dispatch must never increase existing Miami inventory')
      assert.equal((await ok(payload)).replayed, true)
      assert.equal((await get()).revision, after.revision)
      const stale = await call({ action: 'ship', reference: 'S-STALE-BULK', shippingRows, expectedRevision: after.revision })
      assert.equal(stale.code, 400); assert.match(stale.body.error, /最新可发20条/)
      assert.deepEqual((await get()).state, after.state)
      beforeBatch = () => db.exec("UPDATE production_inventory_state SET revision=revision+1 WHERE key='state'")
      const race = await call({ action: 'ship', reference: 'S-BULK-RACE', shippingRows: shippingRows.map(r => ({ ...r, 本次发货条数: 1 })), expectedRevision: after.revision })
      assert.equal(race.code, 409); assert.deepEqual((await get()).state, after.state)
    })

    await t.test('carton summaries persist through Excel-shaped imports, box dispatch, receipt and undo', async () => {
      await post({ action: 'import', reference: 'P-CARTON-SUMMARY', rows: [{ 款式: 'UNDO-TEST', 颜色: 'Black', 尺码: 'M', 箱数: 10, 每箱条数: 50 }, { 款式: 'UNDO-TEST', 颜色: 'Black', 尺码: 'M', 箱数: 5, 每箱条数: 50 }] })
      let data = await get(), batch = data.state.batches.at(-1), lot = batch.rows[0]
      assert.equal(batch.rows.length, 1); assert.equal(lot.boxes, 15); assert.equal(lot.quantity, 750)
      const balances = await balance()
      await post({ action: 'ship', reference: 'S-CARTON-SUMMARY', lines: [{ lotId: lot.id, boxes: 5 }] })
      data = await get(); const shipment = data.state.shipments.at(-1)
      assert.equal(shipment.lines[0].quantity, 250); assert.deepEqual(await balance(), balances)
      assert.equal(data.report.flatMap(r => r.lots).find(l => l.id === lot.id).guatemala, 500)
      await post({ action: 'receive', reference: 'R-CARTON-SUMMARY', shipmentId: shipment.id, lines: [{ lotId: lot.id, quantity: 250 }] })
      const receipt = (await get()).state.receipts.at(-1)
      await post({ action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '核对撤销' })
      assert.deepEqual(await balance(), balances)
      await post({ action: 'void', targetType: 'shipments', targetId: shipment.id, reason: '核对撤销' })
      data = await get(); assert.equal(data.report.flatMap(r => r.lots).find(l => l.id === lot.id).guatemala, 750)
    })

    await t.test('received goods cannot be remapped to another SKU, including undoing a mapping', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('AUDIT-MAP','Black','M',0),('AUDIT-MAP','Blue','M',0)")
      await post({ action: 'import', reference: 'P-AUDIT-MAP', rows: [{ style: 'AUDIT-MAP', color: 'Black', size: 'M', quantity: 17 }] })
      let data = await get(); const lot = data.state.batches.at(-1).rows[0], blue = data.inventory.find(s => s.style === 'AUDIT-MAP' && s.color === 'Blue'), sku = data.report.find(r => r.style === 'AUDIT-MAP').key
      await post({ action: 'ship', reference: 'S-AUDIT-MAP', lines: [{ lotId: lot.id, quantity: 5 }] })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-AUDIT-MAP', shipmentId: shipment.id, lines: [{ lotId: lot.id, quantity: 5 }] })
      const receipt = (await get()).state.receipts.at(-1)
      data = await get(); const balances = await balance()
      const map = { action: 'map', sku, targetId: blue.id, reason: '核对', confirmRemap: true }
      let response = await call({ ...map, expectedRevision: data.revision })
      assert.equal(response.code, 400); assert.match(response.body.error, /已有收货入库/)
      assert.deepEqual((await get()).state, data.state); assert.deepEqual(await balance(), balances)
      await post({ action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '先撤销再更正' })
      await post(map)
      const mapping = (await get()).state.mappingHistory.at(-1)
      await post({ action: 'receive', reference: 'R-AUDIT-REMAPPED', shipmentId: shipment.id, lines: [{ lotId: lot.id, quantity: 5 }] })
      data = await get()
      response = await call({ action: 'void', targetType: 'mappingHistory', targetId: mapping.id, reason: '撤销对应', expectedRevision: data.revision })
      assert.equal(response.code, 400); assert.match(response.body.error, /已有收货入库/)
      assert.deepEqual((await get()).state, data.state)
    })
    await t.test('reviewed duplicates allow mapping only to the designated receiving record', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('AUDIT-SOURCE','Black','1X',0),('AUDIT-DUP','Black','1X',0),('AUDIT-DUP','Black','1XL',0)")
      await post({ action: 'import', reference: 'P-AUDIT-DUP', rows: [{ style: 'AUDIT-SOURCE', color: 'Black', size: '1X', quantity: 13 }] })
      let data = await get(); const group = data.catalogGroups.find(g => g.style === 'AUDIT-DUP'), sku = data.report.find(r => r.style === 'AUDIT-SOURCE').key
      await post({ action: 'catalog-review', sku: group.key, signature: group.signature, targetId: group.members[0].id, confirmSameSku: true })
      await post({ action: 'map', sku, targetId: group.members[0].id, reason: '核对指定行', confirmRemap: true })
      data = await get()
      assert.equal(data.report.find(r => r.style === 'AUDIT-SOURCE').target.id, group.members[0].id)
      const response = await call({ action: 'map', sku, targetId: group.members[1].id, reason: '选错行', confirmRemap: true, expectedRevision: data.revision })
      assert.equal(response.code, 400); assert.deepEqual((await get()).state, data.state)
    })

    await t.test('paper and Excel quantities complete the full partial-receipt, correction and restore workflow', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('PAPER-FLOW','Black','S',0),('PAPER-FLOW','Black','M',0),('PAPER-FLOW','Black','1X',0)")
      await post({ action: 'import', reference: 'P-PAPER-FLOW', rows: [{ 款式: 'PAPER-FLOW', 颜色: 'Black', S: 250, M: 250, '1X': 250, 总条数: 750 }] })
      let data = await get(); const batch = data.state.batches.at(-1), lot = batch.rows.find(r => r.size === 'S')
      const balances = await balance()
      await post({ action: 'ship', reference: 'S-PAPER-FLOW', lines: [{ lotId: lot.id, quantity: 100 }] })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-PAPER-FLOW', shipmentId: shipment.id, lines: [{ lotId: lot.id, quantity: 60 }] })
      const receipt = (await get()).state.receipts.at(-1)
      await post({ action: 'adjust', lotId: lot.id, shipmentId: shipment.id, quantity: -5, reason: '确认短少' })
      data = await get(); const loss = data.state.adjustments.at(-1), row = data.report.find(r => r.style === 'PAPER-FLOW' && r.size === 'S')
      assert.deepEqual([row.produced, row.guatemala, row.transit, row.miami, row.total], [250, 150, 35, 60, 245])
      await post({ action: 'void', targetType: 'receipts', targetId: receipt.id, reason: '纠正收货录入' })
      await post({ action: 'void', targetType: 'adjustments', targetId: loss.id, reason: '找回短少' })
      await post({ action: 'void', targetType: 'shipments', targetId: shipment.id, reason: '纠正发货录入' })
      assert.deepEqual(await balance(), balances)
      await post({ action: 'edit-batch', targetId: batch.id, reference: batch.reference, reason: '纸单数量核对', rows: [{ 款式: 'PAPER-FLOW', 颜色: 'Black', S: 240, M: 250, '1X': 250, 总条数: 740 }] })
      data = await get(); assert.equal(data.state.corrections.at(-1).before.rows.reduce((s, r) => s + r.quantity, 0), 750)
      await post({ action: 'void', targetType: 'batches', targetId: batch.id, reason: '测试误删' })
      await post({ action: 'restore-batch', targetId: batch.id, reason: '误删恢复' })
      data = await get(); assert.equal(data.report.filter(r => r.style === 'PAPER-FLOW').reduce((s, r) => s + r.guatemala, 0), 740)
    })

    await t.test('brand text in the inventory size field cannot become a production or receiving size', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('BAD-SIZE','Black','Lauren & Riley',9)")
      const before = await get(), target = before.inventory.find(r => r.style === 'BAD-SIZE')
      let response = await call({ action: 'import', reference: 'BAD-SIZE', expectedRevision: before.revision, rows: [{ style: target.style, color: target.color, size: target.size, quantity: 10 }] })
      assert.equal(response.code, 400); assert.match(response.body.error, /不是有效尺码/)
      const sku = before.report.find(r => r.style === 'PAPER-FLOW').key
      response = await call({ action: 'map', sku, targetId: target.id, reason: '测试错误尺码', confirmRemap: true, expectedRevision: before.revision })
      assert.equal(response.code, 400); assert.match(response.body.error, /尺码字段异常/)
      assert.deepEqual((await get()).state, before.state)
      assert.equal((await get()).inventory.find(r => r.id === target.id).quantity, 9)
    })

    const undoPreview = async (targetType, targetId) => { const data = await get(); return ok({ action: 'undo-preview', targetType, targetId, expectedRevision: data.revision }) }
    await t.test('cascade from production reverses receipts atomically, restoring negative stock while preserving sales and returns', async () => {
      await db.exec("INSERT INTO inventory_balance(style,color,size,quantity) VALUES('CHAIN','Black','S',-100),('CHAIN','Black','M',40)")
      await post({ action: 'import', reference: 'P-CHAIN', rows: [{ style: 'CHAIN', color: 'Black', size: 'S', quantity: 500, 备注: '工厂色名Negro，对应Black' }, { style: 'CHAIN', color: 'Black', size: 'M', quantity: 100 }] })
      const root = (await get()).state.batches.at(-1), sLot = root.rows.find(r => r.size === 'S'), mLot = root.rows.find(r => r.size === 'M')
      await post({ action: 'import', reference: 'P-CHAIN-OTHER', rows: [{ style: 'CHAIN', color: 'Black', size: 'S', quantity: 50 }] })
      const other = (await get()).state.batches.at(-1)
      await post({ action: 'ship', reference: 'S-CHAIN-MIX', lines: [{ lotId: sLot.id, quantity: 240 }, { lotId: other.rows[0].id, quantity: 10 }] })
      const mixed = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-CHAIN-1', shipmentId: mixed.id, lines: [{ lotId: sLot.id, quantity: 120 }, { lotId: other.rows[0].id, quantity: 10 }] })
      await post({ action: 'receive', reference: 'R-CHAIN-2', shipmentId: mixed.id, lines: [{ lotId: sLot.id, quantity: 100 }] })
      await post({ action: 'adjust', shipmentId: mixed.id, lotId: sLot.id, quantity: -5, reason: '短少' })
      await post({ action: 'adjust', lotId: sLot.id, quantity: 3, reason: '盘点补记' })
      await post({ action: 'ship', reference: 'S-CHAIN-M', lines: [{ lotId: mLot.id, quantity: 20 }] })
      const mShip = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-CHAIN-M', shipmentId: mShip.id, lines: [{ lotId: mLot.id, quantity: 5 }] })
      await db.exec("UPDATE inventory_balance SET quantity=quantity-15 WHERE style='CHAIN' AND size='S'; INSERT INTO inventory_transactions(transaction_type,source_file,applied_units,row_count,applied_by) VALUES('sales','CHAIN-SALE',20,1,'test'),('returns','CHAIN-RETURN',5,1,'test')")
      const preview = await undoPreview('batches', root.id)
      assert.equal(preview.requiresNegativeConfirmation, true)
      assert.deepEqual(preview.rows.map(r => [r.size,r.before,r.after]).sort(), [['M',45,40],['S',115,-115]])
      assert.equal(preview.operations.filter(o => o.type === 'receipts').length, 3)
      assert.equal(preview.operations.some(o => o.type === 'batches' && o.id === other.id), false)
      const body = { action: 'cascade-void', targetType: 'batches', targetId: root.id, reason: '撤销整条生产链', planHash: preview.planHash, expectedRevision: preview.revision, requestId: crypto.randomUUID() }
      assert.equal((await call(body)).code, 400, 'negative results require explicit confirmation')
      const payload = { ...body, confirmNegative: true }
      await ok(payload)
      let data = await get()
      assert.equal(data.state.batches.find(b => b.id === root.id).voided != null, true)
      assert.equal(data.state.corrections.find(c => c.operation === 'cascade-void' && c.targetId === root.id).before.rows[0].notes, '工厂色名Negro，对应Black')
      assert.equal(data.state.batches.find(b => b.id === other.id).voided, undefined)
      assert.equal(data.report.flatMap(r => r.lots).find(l => l.id === other.rows[0].id).guatemala, 50)
      assert.deepEqual(data.inventory.filter(r => r.style === 'CHAIN').map(r => [r.size,r.quantity]).sort(), [['M',40],['S',-115]])
      assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE source_file IN ('CHAIN-SALE','CHAIN-RETURN') AND rolled_back_at IS NULL")).rows[0].n, 2)
      assert.equal((await db.query("SELECT applied_units FROM inventory_transactions WHERE transaction_type='production_cascade' ORDER BY id DESC LIMIT 1")).rows[0].applied_units, -235)
      const quantities = await balance()
      assert.equal((await ok(payload)).replayed, true); assert.deepEqual(await balance(), quantities)
    })
    const cascadeFixture = async suffix => {
      const style = 'CHAIN-' + suffix
      await db.query('INSERT INTO inventory_balance(style,color,size,quantity) VALUES($1,$2,$3,12)', [style,'Black','S'])
      await post({ action: 'import', reference: 'P-' + suffix, rows: [{ style, color: 'Black', size: 'S', quantity: 50 }] })
      const batch = (await get()).state.batches.at(-1)
      await post({ action: 'ship', reference: 'S-' + suffix, lines: [{ lotId: batch.rows[0].id, quantity: 20 }] })
      const shipment = (await get()).state.shipments.at(-1)
      await post({ action: 'receive', reference: 'R-' + suffix, shipmentId: shipment.id, lines: [{ lotId: batch.rows[0].id, quantity: 20 }] })
      const receipt = (await get()).state.receipts.at(-1)
      return { batch, shipment, receipt, stockId: receipt.lines[0].target.id }
    }
    await t.test('already rolled-back receipts synchronize without a second stock deduction, even after stock IDs change', async () => {
      const f = await cascadeFixture('SYNC')
      await db.query("UPDATE inventory_balance SET quantity=12,color='RESTORED' WHERE id=$1", [f.stockId])
      await db.query('UPDATE inventory_transactions SET rolled_back_at=NOW() WHERE source_hash=$1', [f.receipt.inventoryHash])
      const preview = await undoPreview('shipments', f.shipment.id), quantities = await balance()
      assert.equal(preview.links[0].status, 'rolled_back'); assert.deepEqual(preview.rows, [])
      await ok({ action: 'cascade-void', targetType: 'shipments', targetId: f.shipment.id, reason: '现有库存已恢复，同步回溯', expectedRevision: preview.revision, planHash: preview.planHash })
      assert.deepEqual(await balance(), quantities)
      const data = await get()
      assert.equal(data.state.receipts.find(r => r.id === f.receipt.id).voided != null, true)
      assert.equal(data.report.flatMap(r => r.lots).find(l => l.id === f.batch.rows[0].id).guatemala, 50)
      assert.equal(data.state.corrections.find(c => c.targetId === f.receipt.id && c.operation === 'cascade-void').inventoryEffect, 'already_rolled_back')
    })
    await t.test('cascade failures, changed preview and concurrent stock writes never partially undo the chain', async () => {
      const f = await cascadeFixture('FAIL')
      let preview = await undoPreview('batches', f.batch.id)
      const body = { action: 'cascade-void', targetType: 'batches', targetId: f.batch.id, reason: '连锁核对', expectedRevision: preview.revision, planHash: preview.planHash }
      for (const table of ['inventory_balance', 'production_inventory_state']) {
        await db.exec('CREATE TRIGGER reject_cascade BEFORE UPDATE ON ' + table + ' FOR EACH ROW EXECUTE FUNCTION reject_production_stock()')
        const before = await get(), quantities = await balance()
        const response = await call(body)
        assert.equal(response.code, 500, JSON.stringify(response.body))
        assert.deepEqual((await get()).state, before.state); assert.deepEqual(await balance(), quantities)
        assert.equal((await db.query('SELECT rolled_back_at FROM inventory_transactions WHERE source_hash=$1', [f.receipt.inventoryHash])).rows[0].rolled_back_at, null)
        await db.exec('DROP TRIGGER reject_cascade ON ' + table)
      }
      await db.query('UPDATE inventory_balance SET quantity=quantity+1 WHERE id=$1', [f.stockId])
      assert.equal((await call(body)).code, 409, 'an old preview must not be silently updated')
      preview = await undoPreview('batches', f.batch.id)
      const before = await get()
      beforeBatch = () => db.query('UPDATE inventory_balance SET quantity=quantity+1 WHERE id=$1', [f.stockId])
      const response = await call({ ...body, expectedRevision: preview.revision, planHash: preview.planHash })
      assert.equal(response.code, 409, JSON.stringify(response.body)); assert.deepEqual((await get()).state, before.state)
      assert.equal((await db.query('SELECT rolled_back_at FROM inventory_transactions WHERE source_hash=$1', [f.receipt.inventoryHash])).rows[0].rolled_back_at, null)
    })
    await t.test('missing receipt transactions cannot be treated as already restored', async () => {
      const f = await cascadeFixture('MISSING')
      await db.query('DELETE FROM inventory_transactions WHERE source_hash=$1', [f.receipt.inventoryHash])
      const before = await get(), quantities = await balance()
      const response = await call({ action: 'undo-preview', targetType: 'batches', targetId: f.batch.id, expectedRevision: before.revision })
      assert.equal(response.code, 400); assert.match(response.body.error, /流水缺失/)
      assert.deepEqual((await get()).state, before.state); assert.deepEqual(await balance(), quantities)
    })
  } finally {
    neonConfig.fetchFunction = previousFetch
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret
    await db.close()
  }
})
