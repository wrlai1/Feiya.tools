import catalogGuard from './productionCatalogGuard.cjs'
import commands from './productionCommand.cjs'
import inventoryReceipt from './inventoryReceipt.cjs'
import receiptUndo from './productionReceiptUndo.cjs'
import { loadStyleAliases, loadColorAliases } from './styleNames.js'
import { resolveStyleName } from '../src/utils/styleNames.js'
import { resolveColorName } from '../src/utils/colorNames.js'
import { applyProductionAction, emptyProductionState, productionReport, productionLots, productionSku, productionCatalogGroups, isProductionSize } from '../src/utils/productionInventory.js'
import { parseShippingRows } from '../src/utils/productionShippingExcel.js'
import { prepareProductionCascade, commitProductionCascade } from './productionCascade.js'

export async function ensureProductionTable(sql) {
  await sql`CREATE TABLE IF NOT EXISTS production_inventory_state (key TEXT PRIMARY KEY, value JSONB NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
  await sql`INSERT INTO production_inventory_state(key,value) VALUES ('state',${JSON.stringify(emptyProductionState())}::jsonb) ON CONFLICT DO NOTHING`
}
export default async function productionInventoryHandler(sql, req, res, user) {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' })
  try {
    await ensureProductionTable(sql)
    // A read must not combine an old in-transit balance with newly received
    // Miami stock. POST rechecks its prepared state/catalog in the write txn.
    let stored, inventory
    if (req.method === 'GET') {
      const snapshot = await sql.transaction(txn => [
        txn`SELECT value,revision FROM production_inventory_state WHERE key='state'`,
        txn`SELECT id,style,color,size,quantity FROM inventory_balance ORDER BY style,color,size,id`,
      ], { isolationLevel: 'RepeatableRead', readOnly: true })
      stored = snapshot[0][0]; inventory = snapshot[1]
    } else {
      const stateRows = await sql`SELECT value,revision FROM production_inventory_state WHERE key='state'`
      stored = stateRows[0]
      inventory = await sql`SELECT id,style,color,size,quantity FROM inventory_balance ORDER BY style,color,size,id`
    }
    const [aliases, colors] = await Promise.all([loadStyleAliases(sql), loadColorAliases(sql)])
    const canonical = row => {
      const style = resolveStyleName(row.style, aliases)
      return { ...row, style, color: resolveColorName(style, row.color, colors) }
    }
    let state = stored.value, revision = stored.revision
    if (req.method === 'POST') {
      const body = { ...req.body }
      const command = commands.productionCommand(body), previous = commands.findProductionCommand(state, command.requestId)
      if (previous) {
        if (previous.commandHash !== command.commandHash) return res.status(409).json({ error: '同一个操作编号不能用于不同内容，请重新打开操作窗口。' })
        return res.json({ ok: true, revision, replayed: true })
      }
      Object.assign(body, command)
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision !== revision) return res.status(409).json({ error: '数据已变化，请刷新后再操作。没有重复记账。' })
      if (['undo-preview', 'cascade-void'].includes(body.action)) {
        const preview = await prepareProductionCascade(sql, state, inventory, revision, canonical, body)
        if (body.action === 'undo-preview') return res.json(preview)
        if (body.planHash !== preview.planHash) return res.status(409).json({ error: '撤销链或库存数量已变化，请刷新预览并重新确认。没有撤销或扣减库存。' })
        if (preview.requiresNegativeConfirmation && body.confirmNegative !== true) throw new Error('撤销后部分迈阿密库存为负数，请先核对预览并明确确认')
        const next = applyProductionAction(state, body, user.username)
        if (!await commitProductionCascade(sql, next, preview, user.username)) return res.status(409).json({ error: '生产记录、库存或入库回滚状态已变化，请刷新预览。整条链均未撤销。' })
        return res.json({ ok: true, revision: revision + 1 })
      }
      if (body.action === 'ship' && body.shippingRows != null) body.lines = parseShippingRows(body.shippingRows, state)
      // Production identifiers belong to this independent ledger. The parent API's
      // alias resolution is useful for receipts, but must not rewrite stored lot IDs.
      if (body.action === 'map') {
        const target = inventory.find(row => row.id === Number(body.targetId))
        if (!target) throw new Error('请选择现有库存中的款式、颜色、尺码')
        if (!isProductionSize(target.size)) throw new Error('所选库存的尺码字段异常，请先核对，不能把品牌名称作为尺码')
        const group = productionCatalogGroups(inventory, state.catalogResolutions).find(group => group.key === productionSku(target))
        if (group?.needsReview && (!group.reviewed || group.target?.id !== target.id)) throw new Error('此组合有多条库存记录，请在「库存目录核对」确认，并选择已指定的入库行')
        body.target = { id: target.id, style: target.style, color: target.color, size: target.size }
      }
      const next = applyProductionAction(state, body, user.username, undefined, undefined, { inventory, canonical })
      const catalogGroups = productionCatalogGroups(inventory, state.catalogResolutions)
      const checks = new Map()
      const checkGroup = group => {
        if (!group) throw new Error('库存目录已变化，请刷新后重新操作')
        const [style, color, size] = JSON.parse(group.key)
        checks.set(group.key, { style, color, size, members: JSON.parse(group.signature) })
      }
      if (body.action === 'catalog-review') checkGroup(catalogGroups.find(group => group.key === body.sku))
      if (body.action === 'map') checkGroup(catalogGroups.find(group => group.key === productionSku(body.target)))
      if (['import', 'edit-batch'].includes(body.action)) for (const row of (body.action === 'import' ? next.batches.at(-1) : next.batches.find(b => b.id === body.targetId)).rows) checkGroup(catalogGroups.find(group => group.key === productionSku(row)))
      if (body.action === 'map' && productionReport(next, inventory, canonical).some(row => row.mappingConflict)) throw new Error('多个生产SKU不能对应同一个现有库存SKU，请检查对应关系')
      if (body.action === 'void' && body.targetType === 'mappingHistory' && productionReport(next, inventory, canonical).some(row => row.mappingConflict)) throw new Error('撤销对应关系会产生库存对应冲突，请先核对其他款式的对应关系')
      if (body.action === 'map' || body.action === 'void' && body.targetType === 'mappingHistory') {
        const keys = body.action === 'map' ? [body.sku] : (state.mappingHistory.find(e => e.id === body.targetId)?.sourceKeys || [])
        const lots = productionLots(next), report = productionReport(next, inventory, canonical)
        for (const receipt of next.receipts.filter(r => !r.voided)) for (const line of receipt.lines) {
          const lot = lots.find(l => l.id === line.lotId)
          if (!lot || !keys.some(key => key === productionSku(canonical(lot)) || key === productionSku(lot))) continue
          const row = report.find(r => r.sourceKeys.includes(productionSku(lot)))
          // Follow the actual original stock ID through subsequent renames. A
          // mapping must not move already received units onto an unrelated SKU.
          const original = inventory.find(stock => stock.id === line.target?.id)
          if (original) checkGroup(catalogGroups.find(group => group.key === productionSku(original)))
          if (!original || !row?.stockRows.some(stock => productionSku(canonical(stock)) === productionSku(canonical(original)))) throw new Error('此款式已有收货入库，不能改到另一种货；请先撤销关联收货，再修改对应关系')
        }
      }
      if (body.action === 'receive') {
        const report = productionReport(state, inventory, canonical)
        const lots = productionLots(state), rows = new Map()
        const entry = next.receipts.at(-1)
        for (const line of entry.lines) {
          const lot = lots.find(l => l.id === line.lotId)
          const source = report.find(row => row.sourceKeys.includes(productionSku(lot)))
          if (!source?.target) throw new Error(`${lot.style} / ${lot.color} / ${lot.size} 尚未对应唯一的现有库存SKU，请先设置对应关系`)
          const stock = source.target
          if (!isProductionSize(stock.size)) throw new Error('收货对应的库存尺码字段异常，请先核对现有库存')
          checkGroup(catalogGroups.find(group => group.key === productionSku(stock)))
          if (!rows.has(stock.id)) rows.set(stock.id, { ...stock, quantity: 0 })
          rows.get(stock.id).quantity += line.quantity
          line.target = { id: stock.id, style: stock.style, color: stock.color, size: stock.size }
        }
        const receipt = inventoryReceipt.normalizeReceipt({ reference: `Production:${entry.id}`, rows: [...rows.values()] })
        entry.inventoryReference = receipt.reference
        entry.inventoryHash = receipt.hash
        const result = await inventoryReceipt.receiveInventory(sql, receipt, user.username, { state: next, revision, businessDay: entry.date, catalogChecks: [...checks.values()] })
        if (!Number(result.updated)) return res.status(409).json({ error: '收货未保存：库存对应关系或生产数据已变化，请刷新核对。' })
      } else if (body.action === 'void' && body.targetType === 'receipts') {
        const entry = state.receipts.find(r => r.id === body.targetId), rows = new Map()
        if (!entry.inventoryHash) throw new Error('原收货缺少入库关联，请先核对现有库存，不能自动撤销')
        for (const line of entry.lines) {
          const stock = inventory.find(r => r.id === line.target?.id)
          if (!stock || productionSku(canonical(stock)) !== productionSku(canonical(line.target))) throw new Error('原收货的库存编号或款式已变化，请先核对，不能扣减其他库存行')
          checkGroup(catalogGroups.find(g => g.key === productionSku(stock)))
          if (!rows.has(stock.id)) rows.set(stock.id, { id: stock.id, quantity: 0 })
          rows.get(stock.id).quantity += line.quantity
        }
        const changed = await receiptUndo.undoProductionReceipt(sql, entry, [...rows.values()], next.corrections.at(-1), next, revision, user.username, [...checks.values()])
        if (!changed) return res.status(409).json({ error: '未撤销：当前库存不足、原入库流水已被其他操作回滚，或数据已变化。请刷新核对；没有扣减库存。' })
      } else {
        const results = await sql.transaction(txn => [
          txn`SELECT pg_advisory_xact_lock(hashtext('inventory-balance-write'))`,
          txn`WITH catalog_guard AS (${catalogGuard.productionCatalogGuard(txn, [...checks.values()])})
            UPDATE production_inventory_state SET value=${JSON.stringify(next)}::jsonb, revision=revision+1, updated_at=NOW()
            WHERE key='state' AND revision=${revision} AND (SELECT ok FROM catalog_guard) RETURNING revision`,
        ], { isolationLevel: 'Serializable' })
        if (!results[1].length) return res.status(409).json({ error: '生产数据或库存目录已变化，请刷新后重新操作。没有修改库存。' })
      }
      // Read through GET after writes so balances and production state share the
      // same response path; retried POSTs are rejected by the revision check.
      return res.json({ ok: true, revision: revision + 1 })
    }
    const activeReceipts = state.receipts.filter(r => !r.voided)
    const reversals = (state.corrections || []).filter(c => c.inventoryHash)
    const linked = [...activeReceipts, ...reversals].filter(r => r.inventoryHash).map(r => r.inventoryHash)
    const transactions = linked.length ? await sql`SELECT id,source_hash,(rolled_back_at IS NOT NULL) AS rolled_back FROM inventory_transactions WHERE source_hash=ANY(${linked}::text[])` : []
    const warnings = [...activeReceipts, ...reversals].filter(receipt => receipt.inventoryHash && !transactions.some(t => t.source_hash === receipt.inventoryHash && !t.rolled_back)).map(receipt => `收货或撤销记录 ${receipt.reference} 在现有库存中的关联流水已撤销或缺失，请核对。`)
    return res.json({ state, revision, inventory, catalogGroups: productionCatalogGroups(inventory, state.catalogResolutions), report: productionReport(state, inventory, canonical), warnings })
  } catch (error) {
    return res.status(['40001', '40P01'].includes(error.code) ? 409 : error.code ? 500 : 400).json({ error: ['40001', '40P01'].includes(error.code) ? '其他人正在更新库存，请刷新后重试。' : error.message })
  }
}
