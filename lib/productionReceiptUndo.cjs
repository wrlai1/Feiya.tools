const { productionCatalogGuard } = require('./productionCatalogGuard.cjs')

// Reverse only this receipt's additions. Restoring a whole inventory snapshot
// here would erase unrelated sales, returns and other receipts made afterwards.
async function undoProductionReceipt(sql, receipt, rows, correction, next, revision, username, checks) {
  const hash = `production-undo:${correction.id}`
  correction.inventoryHash = hash
  const total = rows.reduce((sum, row) => sum + row.quantity, 0)
  const results = await sql.transaction(txn => [
    txn`SELECT pg_advisory_xact_lock(hashtext('inventory-balance-write'))`,
    txn`WITH gate AS MATERIALIZED (
      SELECT revision=${revision} AS ok FROM production_inventory_state WHERE key='state' FOR UPDATE
    ), catalog_guard AS (${productionCatalogGuard(txn, checks)}), requested AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id INTEGER,quantity INTEGER)
    ), matched AS MATERIALIZED (
      SELECT stock.id,stock.quantity AS available,requested.quantity FROM inventory_balance stock
      JOIN requested ON requested.id=stock.id FOR UPDATE OF stock
    ), original AS MATERIALIZED (
      SELECT id FROM inventory_transactions WHERE source_hash=${receipt.inventoryHash}
        AND transaction_type='adjustment' AND rolled_back_at IS NULL
        AND applied_units=${total} FOR UPDATE
    ), valid AS (
      SELECT COALESCE((SELECT ok FROM gate),FALSE) AND (SELECT ok FROM catalog_guard)
        AND (SELECT COUNT(*) FROM original)=1
        AND (SELECT COUNT(*) FROM matched)=${rows.length}
        AND NOT EXISTS(SELECT 1 FROM matched WHERE available<quantity) AS ok
    ), undone AS (
      UPDATE inventory_transactions SET rolled_back_at=NOW()
      WHERE id IN (SELECT id FROM original) AND (SELECT ok FROM valid) RETURNING id
    ), logged AS (
      INSERT INTO inventory_transactions(transaction_type,source_file,source_hash,applied_units,row_count,applied_by)
      SELECT 'production_undo',${`撤销生产收货 ${receipt.reference}：${correction.reason}`},${hash},${-total},${rows.length},${username}
      FROM undone RETURNING id
    ), saved AS (
      UPDATE production_inventory_state SET value=${JSON.stringify(next)}::jsonb,revision=revision+1,updated_at=NOW()
      WHERE key='state' AND EXISTS(SELECT 1 FROM logged) RETURNING revision
    ), changed AS (
      UPDATE inventory_balance stock SET quantity=stock.quantity-matched.quantity,updated_at=NOW()
      FROM matched WHERE stock.id=matched.id AND EXISTS(SELECT 1 FROM saved) RETURNING stock.id
    ) SELECT COUNT(*)::int AS updated FROM changed`,
  ], { isolationLevel: 'Serializable' })
  return results[1][0].updated
}
module.exports = { undoProductionReceipt }
