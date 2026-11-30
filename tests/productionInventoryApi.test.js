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
  let beforeBatch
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
    await post({ action: 'import', reference: 'P001', rows: [{ carton: 'MIX', style: 'a', color: 'black', size: 's', quantity: 250 }, { carton: 'MIX', style: 'A', color: 'Black', size: 'M', quantity: 250 }] })
    let state = await get(), lots = state.report.flatMap(r => r.lots)
    await t.test('imports and dispatch do not alter existing Miami inventory', async () => {
      assert.deepEqual(await balance(), [0, 0])
      await post({ action: 'ship', reference: 'S001', lines: lots.map(l => ({ lotId: l.id, quantity: 100 })) })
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
      await post({ action: 'map', sku: before.report.find(r => r.size === 'M').key, targetId: 2 })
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
  } finally {
    neonConfig.fetchFunction = previousFetch
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret
    await db.close()
  }
})
