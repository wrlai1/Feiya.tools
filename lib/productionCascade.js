import { createHash } from 'node:crypto'
import { productionUndoTargets, productionUndoStockRows } from '../src/utils/productionInventory.js'

export async function prepareProductionCascade(sql, state, inventory, revision, canonical, body) {
  const targets = productionUndoTargets(state, body.targetType, body.targetId)
  const receipts = targets.filter(t => t.type === 'receipts').map(t => t.entry)
  const hashes = receipts.map(r => r.inventoryHash).filter(Boolean)
  const transactions = hashes.length ? await sql`SELECT id,source_hash,transaction_type,applied_units,rolled_back_at::text AS rolled_back_at FROM inventory_transactions WHERE source_hash=ANY(${hashes}::text[]) ORDER BY id` : []
  const originals = [], links = receipts.map(receipt => {
    const matches = transactions.filter(t => t.source_hash === receipt.inventoryHash)
    const transaction = matches.length === 1 ? matches[0] : null
    const quantity = receipt.lines.reduce((sum, line) => sum + line.quantity, 0)
    if (!transaction || transaction.transaction_type !== 'adjustment' || transaction.applied_units !== quantity) throw new Error(`收货单 ${receipt.reference} 的原入库流水缺失或数量不符，不能自动撤销`)
    originals.push({ id: transaction.id, hash: transaction.source_hash, quantity, rolled_back_at: transaction.rolled_back_at })
    return { receiptId: receipt.id, reference: receipt.reference, status: transaction.rolled_back_at ? 'rolled_back' : 'active', quantity }
  })
  const rows = productionUndoStockRows(state, inventory, targets, links, canonical)
  const operations = targets.map(t => ({ type: t.type, id: t.entry.id, reference: t.entry.reference || t.entry.reason, quantity: t.type === 'batches' ? t.entry.rows.reduce((s, r) => s + r.quantity, 0) : t.type === 'adjustments' ? t.entry.quantity : t.entry.lines.reduce((s, r) => s + r.quantity, 0) }))
  const hash = createHash('sha256').update(JSON.stringify({ targetType: body.targetType, targetId: body.targetId, revision, operations, originals, rows })).digest('hex')
  return { targetType: body.targetType, targetId: body.targetId, revision, operations, originals, links, rows, planHash: hash, requiresNegativeConfirmation: rows.some(r => r.after < 0) }
}

export async function commitProductionCascade(sql, next, preview, username) {
  const cascadeId = next.corrections.at(-1).cascadeId, inventoryHash = `production-cascade:${cascadeId}`
  for (const correction of next.corrections.filter(c => c.cascadeId === cascadeId)) {
    correction.inventoryHash = inventoryHash
    if (correction.targetType === preview.targetType && correction.targetId === preview.targetId) correction.inventoryChanges = preview.rows
    if (correction.targetType === 'receipts') correction.inventoryEffect = preview.links.find(l => l.receiptId === correction.targetId)?.status === 'rolled_back' ? 'already_rolled_back' : 'reversed'
  }
  const totalDelta = preview.rows.reduce((sum, row) => sum + row.delta, 0)
  const loggedUnits = totalDelta >= -2147483648 && totalDelta <= 2147483647 ? totalDelta : null
  const results = await sql.transaction(tx => [
    tx`SELECT pg_advisory_xact_lock(hashtext('inventory-balance-write'))`,
    tx`WITH gate AS MATERIALIZED (
      SELECT revision=${preview.revision} AS ok FROM production_inventory_state WHERE key='state' FOR UPDATE
    ), requested AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(preview.rows)}::jsonb) AS r(id INTEGER,style TEXT,color TEXT,size TEXT,before INTEGER,delta BIGINT)
    ), stock AS MATERIALIZED (
      SELECT inventory.id,inventory.quantity,r.before,r.delta FROM inventory_balance inventory JOIN requested r
        ON inventory.id=r.id AND inventory.style=r.style AND inventory.color=r.color AND inventory.size=r.size FOR UPDATE OF inventory
    ), expected AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(preview.originals)}::jsonb) AS r(id INTEGER,hash TEXT,quantity INTEGER,rolled_back_at TEXT)
    ), originals AS MATERIALIZED (
      SELECT t.id,t.rolled_back_at FROM inventory_transactions t JOIN expected e ON t.id=e.id
        AND t.source_hash=e.hash AND t.applied_units=e.quantity AND t.transaction_type='adjustment'
        AND t.rolled_back_at::text IS NOT DISTINCT FROM e.rolled_back_at FOR UPDATE OF t
    ), valid AS (
      SELECT COALESCE((SELECT ok FROM gate),FALSE)
        AND (SELECT COUNT(*) FROM stock)=${preview.rows.length}
        AND NOT EXISTS(SELECT 1 FROM stock WHERE quantity<>before OR quantity::bigint+delta < -2147483648 OR quantity::bigint+delta > 2147483647)
        AND (SELECT COUNT(*) FROM originals)=${preview.originals.length} AS ok
    ), logged AS (
      INSERT INTO inventory_transactions(transaction_type,source_file,source_hash,applied_units,row_count,applied_by)
      SELECT 'production_cascade',${'生产连锁撤销：' + next.corrections.at(-1).reason},${inventoryHash},${loggedUnits},${preview.rows.length},${username} WHERE (SELECT ok FROM valid) RETURNING id
    ), saved AS (
      UPDATE production_inventory_state SET value=${JSON.stringify(next)}::jsonb,revision=revision+1,updated_at=NOW()
      WHERE key='state' AND EXISTS(SELECT 1 FROM logged) RETURNING revision
    ), marked AS (
      UPDATE inventory_transactions SET rolled_back_at=NOW() WHERE id IN (SELECT id FROM originals WHERE rolled_back_at IS NULL)
        AND EXISTS(SELECT 1 FROM saved) RETURNING id
    ), changed AS (
      UPDATE inventory_balance i SET quantity=(i.quantity::bigint+stock.delta)::int,updated_at=NOW() FROM stock
      WHERE i.id=stock.id AND EXISTS(SELECT 1 FROM saved) RETURNING i.id
    ) SELECT revision FROM saved`,
  ], { isolationLevel: 'Serializable' })
  return results[1].length > 0
}
