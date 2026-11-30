import inventoryReceipt from './inventoryReceipt.cjs'
import { loadStyleAliases, loadColorAliases } from './styleNames.js'
import { resolveStyleName } from '../src/utils/styleNames.js'
import { resolveColorName } from '../src/utils/colorNames.js'
import { applyProductionAction, emptyProductionState, productionReport, productionLots, productionSku, productionCatalogGroups } from '../src/utils/productionInventory.js'

export async function ensureProductionTable(sql) {
  await sql`CREATE TABLE IF NOT EXISTS production_inventory_state (key TEXT PRIMARY KEY, value JSONB NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
  await sql`INSERT INTO production_inventory_state(key,value) VALUES ('state',${JSON.stringify(emptyProductionState())}::jsonb) ON CONFLICT DO NOTHING`
}
export default async function productionInventoryHandler(sql, req, res, user) {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' })
  try {
    await ensureProductionTable(sql)
    const [stored] = await sql`SELECT value,revision FROM production_inventory_state WHERE key='state'`
    const [inventory, aliases, colors] = await Promise.all([
      sql`SELECT id,style,color,size,quantity FROM inventory_balance ORDER BY style,color,size,id`,
      loadStyleAliases(sql), loadColorAliases(sql),
    ])
    const canonical = row => {
      const style = resolveStyleName(row.style, aliases)
      return { ...row, style, color: resolveColorName(style, row.color, colors) }
    }
    let state = stored.value, revision = stored.revision
    if (req.method === 'POST') {
      const body = req.body || {}
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision !== revision) return res.status(409).json({ error: '数据已变化，请刷新后再操作。没有重复记账。' })
      // Production identifiers belong to this independent ledger. The parent API's
      // alias resolution is useful for receipts, but must not rewrite stored lot IDs.
      if (body.action === 'map') {
        const target = inventory.find(row => row.id === Number(body.targetId))
        if (!target) throw new Error('请选择现有库存中的款式、颜色、尺码')
        if (productionCatalogGroups(inventory).find(group => group.key === productionSku(target))?.members.length > 1) throw new Error('此组合有多条库存记录，请在「库存目录核对」确认并指定入库行')
        body.target = { id: target.id, style: target.style, color: target.color, size: target.size }
      }
      const next = applyProductionAction(state, body, user.username, undefined, undefined, { inventory, canonical })
      if (body.action === 'map' && productionReport(next, inventory, canonical).some(row => row.mappingConflict)) throw new Error('多个生产SKU不能对应同一个现有库存SKU，请检查对应关系')
      if (body.action === 'receive') {
        const report = productionReport(state, inventory, canonical)
        const lots = productionLots(state), rows = new Map()
        const entry = next.receipts.at(-1)
        for (const line of entry.lines) {
          const lot = lots.find(l => l.id === line.lotId)
          const source = report.find(row => row.key === productionSku(lot))
          if (!source?.target) throw new Error(`${lot.style} / ${lot.color} / ${lot.size} 尚未对应唯一的现有库存SKU，请先设置对应关系`)
          const stock = source.target
          if (!rows.has(stock.id)) rows.set(stock.id, { ...stock, quantity: 0 })
          rows.get(stock.id).quantity += line.quantity
          line.target = { id: stock.id, style: stock.style, color: stock.color, size: stock.size }
        }
        const receipt = inventoryReceipt.normalizeReceipt({ reference: `Production:${entry.id}`, rows: [...rows.values()] })
        entry.inventoryReference = receipt.reference
        entry.inventoryHash = receipt.hash
        const result = await inventoryReceipt.receiveInventory(sql, receipt, user.username, { state: next, revision, businessDay: entry.date })
        if (!Number(result.updated)) return res.status(409).json({ error: '收货未保存：库存对应关系或生产数据已变化，请刷新核对。' })
      } else {
        const updated = await sql`UPDATE production_inventory_state SET value=${JSON.stringify(next)}::jsonb, revision=revision+1, updated_at=NOW() WHERE key='state' AND revision=${revision} RETURNING revision`
        if (!updated.length) return res.status(409).json({ error: '数据已变化，请刷新后再操作。' })
      }
      // Read through GET after writes so balances and production state share the
      // same response path; retried POSTs are rejected by the revision check.
      return res.json({ ok: true, revision: revision + 1 })
    }
    const linked = state.receipts.filter(r => r.inventoryHash).map(r => r.inventoryHash)
    const transactions = linked.length ? await sql`SELECT id,source_hash,(rolled_back_at IS NOT NULL) AS rolled_back FROM inventory_transactions WHERE source_hash=ANY(${linked}::text[])` : []
    const warnings = state.receipts.filter(receipt => receipt.inventoryHash && !transactions.some(t => t.source_hash === receipt.inventoryHash && !t.rolled_back)).map(receipt => `收货单 ${receipt.reference} 在现有库存中的入库流水已撤销或缺失，请核对。`)
    return res.json({ state, revision, inventory, catalogGroups: productionCatalogGroups(inventory, state.catalogResolutions), report: productionReport(state, inventory, canonical), warnings })
  } catch (error) {
    return res.status(['40001', '40P01'].includes(error.code) ? 409 : error.code ? 500 : 400).json({ error: ['40001', '40P01'].includes(error.code) ? '其他人正在更新库存，请刷新后重试。' : error.message })
  }
}
