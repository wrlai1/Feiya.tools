const { createHash } = require('node:crypto')
function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  return value
}
function productionCommand(body) {
  if (body.requestId == null) return {}
  if (typeof body.requestId !== 'string' || !/^[\w-]{16,100}$/.test(body.requestId)) throw new Error('操作编号无效，请重新打开操作窗口')
  const { requestId, expectedRevision, commandHash, ...input } = body
  return { requestId, commandHash: createHash('sha256').update(JSON.stringify(stable(input))).digest('hex') }
}
function findProductionCommand(state, requestId) {
  if (!requestId) return null
  return ['batches', 'shipments', 'receipts', 'adjustments', 'mappingHistory', 'catalogReviews', 'corrections'].flatMap(key => state[key] || []).find(entry => entry.requestId === requestId)
}
module.exports = { productionCommand, findProductionCommand }
