// Composable SQL: check names/membership under the same transaction and lock as
// receipt writes. Quantities intentionally remain live (sales/returns may change).
function productionCatalogGuard(sql, checks = []) {
  if (!checks.length) return sql`SELECT TRUE AS ok`
  return sql`SELECT NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(checks)}::jsonb)
      AS expected(style TEXT, color TEXT, size TEXT, members JSONB)
    WHERE expected.members IS DISTINCT FROM (
      SELECT jsonb_agg(jsonb_build_array(stock.id,stock.style,stock.color,stock.size) ORDER BY stock.id)
      FROM inventory_balance stock
      WHERE UPPER(BTRIM(stock.style))=expected.style AND UPPER(BTRIM(stock.color))=expected.color
        AND CASE UPPER(BTRIM(stock.size)) WHEN '1XL' THEN '1X' WHEN '2XL' THEN '2X' WHEN '3XL' THEN '3X' WHEN '4XL' THEN '4X' WHEN '5XL' THEN '5X' ELSE UPPER(BTRIM(stock.size)) END=expected.size
    )
  ) AS ok`
}
module.exports = { productionCatalogGuard }
