// Production quantities and movements are independent of the live Miami balance.
const text = value => String(value ?? '').trim()
const norm = value => text(value).toUpperCase()
// Inventory is a source of SKU identities, not proof that arbitrary text is a size.
export const isProductionSize = value => /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[1-9]X(?:L)?|[2-5]XS|[2-5]XL|P(?:XS|S|M|L|XL)|OS|OSFA|ONE[ -]?SIZE|TU|UNI|\d{1,3}(?:W|L)?)(?:\s*[/-]\s*(?:XXS|XS|S|M|L|XL|XXL|XXXL|[1-9]X(?:L)?|\d{1,3}(?:W|L)?))?$/.test(norm(value))
export const productionSku = row => JSON.stringify([norm(row.style), norm(row.color), norm(row.size).replace(/^([1-5])XL$/, '$1X')])
export const emptyProductionState = () => ({ batches: [], shipments: [], receipts: [], adjustments: [], mappings: {}, mappingHistory: [], catalogResolutions: {}, catalogReviews: [], corrections: [] })
export const productionDay = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
export const productionFingerprint = rows => {
  const quantities = new Map()
  for (const row of rows) { const key = productionSku(row); quantities.set(key, (quantities.get(key) || 0) + row.quantity) }
  return JSON.stringify([...quantities].sort(([a], [b]) => a.localeCompare(b)))
}
export const catalogSignature = rows => JSON.stringify(rows.map(row => [Number(row.id), row.style, row.color, row.size]).sort((a, b) => a[0] - b[0]))
export function productionCatalogGroups(inventory, resolutions = {}) {
  const groups = new Map(), styles = new Map(), colors = new Map()
  for (const row of [...inventory].sort((a, b) => Number(a.id) - Number(b.id))) {
    if (!styles.has(norm(row.style))) styles.set(norm(row.style), text(row.style))
    const colorKey = JSON.stringify([norm(row.style), norm(row.color)])
    if (!colors.has(colorKey)) colors.set(colorKey, text(row.color))
  }
  for (const row of inventory) {
    const key = productionSku(row)
    groups.set(key, [...(groups.get(key) || []), row])
  }
  return [...groups].map(([key, members]) => {
    const sorted = [...members].sort((a, b) => Number(a.id) - Number(b.id))
    const standard = sorted.find(row => norm(row.size) === JSON.parse(key)[2]) || sorted[0]
    const signature = catalogSignature(members), resolution = resolutions[key]
    const reviewed = !!resolution && resolution.signature === signature && members.some(row => row.id === resolution.targetId)
    const needsReview = members.length > 1 || !!resolution && !reviewed
    return { key, style: styles.get(norm(standard.style)), color: colors.get(JSON.stringify([norm(standard.style), norm(standard.color)])), size: norm(standard.size), members, signature, needsReview,
      quantity: members.reduce((sum, row) => sum + Number(row.quantity), 0), reviewed,
      target: !needsReview ? members[0] : reviewed ? members.find(row => row.id === resolution.targetId) : null,
      resolution: reviewed ? resolution : null }
  })
}
const fail = message => { throw new Error(message) }
export function whole(value, label, signed = false) {
  const number = Number(value)
  if (!['number', 'string'].includes(typeof value) || !text(value) || !Number.isSafeInteger(number) || Math.abs(number) > 2147483647 || (!signed && number < 1) || (signed && !number)) fail(`${label}必须是${signed ? '非零' : '正'}整数`)
  return number
}
function required(value, label) {
  const result = text(value)
  if (!result || result.length > 100) fail(`${label}必填，最多100个字符`)
  return result
}
export function parseProductionRows(source, inventory = null, canonical = row => row) {
  if (!Array.isArray(source) || !source.length || source.length > 10000) fail('请上传1–10000行生产明细')
  source = expandProductionSizeRows(source, inventory)
  if (source.length > 10000) fail('一次最多导入10000条尺码明细')
  const read = (row, names) => {
    const keys = Object.keys(row).filter(key => names.includes(text(key).toLowerCase()))
    if (keys.length > 1) fail(`存在重复列：${names[0]}`)
    return keys.length ? row[keys[0]] : ''
  }
  const catalog = new Map()
  if (inventory) for (const row of inventory) {
    const key = productionSku(row)
    catalog.set(key, [...(catalog.get(key) || []), row])
  }
  const result = [], seen = new Set(), bulk = new Map(), units = new Map()
  for (const [index, row] of source.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`第${index + 2}行：生产明细格式无效`)
    if (Object.entries(row).filter(([key]) => key !== '__rowNum__').every(([, value]) => !text(value))) continue
    const rowNumber = Number.isInteger(row.__rowNum__) ? row.__rowNum__ + 1 : index + 2
    let style = text(read(row, ['款式', '款号', 'style']))
    let color = text(read(row, ['颜色', 'color']))
    let size = text(read(row, ['尺码', 'size'])).toUpperCase()
    if (!style || !color || !size) fail(`第${rowNumber}行：请选择完整的款式、颜色和尺码`)
    if (!isProductionSize(size)) fail(`第${rowNumber}行：${size} 不是有效尺码，请先核对现有库存的尺码字段`)
    required(style, '款式'); required(color, '颜色'); required(size, '尺码')
    const notes = text(read(row, ['备注', 'notes', 'note', 'remarks', 'remark', 'observaciones']))
    if (notes.length > 500) fail(`第${rowNumber}行：备注最多500个字符`)
    const noteFields = notes ? { notes } : {}
    const rawId = read(row, ['库存编号', 'inventory id', 'inventoryid'])
    let inventoryId = text(rawId) ? whole(rawId, `第${rowNumber}行库存编号`) : null
    if (inventory) {
      const matches = catalog.get(productionSku(canonical({ style, color, size }))) || []
      if (!matches.length) fail(`第${rowNumber}行：${style} / ${color} / ${size} 不是现有库存组合，请使用模板下拉选项；新款或新颜色需先建立库存`)
      const group = productionCatalogGroups(matches)[0]
      if (inventoryId != null && !matches.some(row => row.id === inventoryId)) fail(`第${rowNumber}行：库存编号与款式、颜色、尺码不符，或库存已更新，请重新下载模板`)
      style = group.style; color = group.color; size = group.size; inventoryId = inventoryId ?? group.target?.id ?? null
    }
    const inputCarton = text(read(row, ['箱号', 'carton']))
    const carton = inputCarton || `未装箱-${index + 1}`
    const countValue = read(row, ['箱数', 'boxes'])
    const count = text(countValue) ? whole(countValue, '箱数') : 1
    const perValue = read(row, ['每箱条数', 'units per box'])
    const qtyValue = read(row, ['条数', 'quantity'])
    const per = text(perValue) ? whole(perValue, '每箱条数') : null
    const qty = text(qtyValue) ? whole(qtyValue, '条数') : null
    if ((!per && !qty) || (!per && count > 1)) fail(`第${index + 2}行：多箱请填写每箱条数，单箱或混箱请填写条数`)
    if (qty && per && qty !== count * per) fail(`第${index + 2}行：条数与箱数 × 每箱条数不一致`)
    if (!inputCarton && per) {
      const key = JSON.stringify([productionSku({ style, color, size }), per, notes])
      const existing = bulk.get(key)
      if (existing) {
        if (existing.inventoryId != null && inventoryId != null && existing.inventoryId !== inventoryId) fail('相同汇总组合的库存编号不一致，请先核对')
        existing.boxes += count; existing.quantity += count * per
      } else {
        const item = { style, color, size, ...noteFields, carton: `汇总装箱-${per}条/箱`, quantity: count * per, boxes: count, unitsPerBox: per, packing: 'bulk', packed: true, ...(inventoryId == null ? {} : { inventoryId }) }
        bulk.set(key, item); result.push(item)
      }
      continue
    }
    if (!inputCarton) {
      const key = JSON.stringify([productionSku({ style, color, size }), notes]), existing = units.get(key)
      if (existing) {
        if (existing.inventoryId != null && inventoryId != null && existing.inventoryId !== inventoryId) fail('相同款色码的库存编号不一致，请先核对')
        existing.quantity += qty
      } else {
        const item = { style, color, size, ...noteFields, carton: '按条汇总', quantity: qty, packing: 'units', packed: false, ...(inventoryId == null ? {} : { inventoryId }) }
        units.set(key, item); result.push(item)
      }
      continue
    }
    if (count > 10000 || result.length + count > 10000) fail('一次最多导入10000条箱内明细')
    for (let n = 0; n < count; n++) {
      const item = { style, color, size, ...noteFields, carton: required(count > 1 ? `${carton}-${n + 1}` : carton, '箱号'), quantity: per || qty, ...(inventoryId == null ? {} : { inventoryId }), packed: !carton.startsWith('未装箱-') }
      const key = JSON.stringify([item.carton.toUpperCase(), productionSku(item)])
      if (seen.has(key)) fail(`箱号 ${item.carton} 的相同款式、颜色、尺码重复，请合并数量`)
      seen.add(key); result.push(item)
    }
  }
  if (!result.length) fail('请填写至少一行生产数量')
  if (result.length > 10000) fail('一次最多导入10000条生产明细')
  if (result.reduce((sum, row) => sum + row.quantity, 0) > 2147483647) fail('本批数量超出限制')
  return result
}
const sizeName = value => norm(value).replace(/^([1-5])XL$/, '$1X')
const sizeHeader = value => isProductionSize(value)
const inputFields = ['箱号', 'carton', '款式', '款号', 'style', '颜色', 'color', '尺码', 'size', '条数', 'quantity', '库存编号', 'inventory id', 'inventoryid', '总条数', '合计', 'total', '箱数', 'boxes', '每箱条数', 'units per box']
export function expandProductionSizeRows(source, inventory = []) {
  return source.flatMap((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`第${index + 2}行：生产明细格式无效`)
    const sizes = Object.keys(row).filter(key => sizeHeader(key, inventory || []))
    if (!sizes.length) return [row]
    const prefix = `第${Number.isInteger(row.__rowNum__) ? row.__rowNum__ + 1 : index + 2}行：`
    const fields = Object.keys(row).filter(key => key !== '__rowNum__' && !sizes.includes(key))
    const noteNames = ['备注', 'notes', 'note', 'remarks', 'remark', 'observaciones']
    if (fields.some(key => ![...inputFields, ...noteNames].includes(text(key).toLowerCase()))) fail(prefix + '存在无法识别的列，请使用横向尺码模板')
    if (new Set(sizes.map(sizeName)).size !== sizes.length) fail(prefix + '尺码列重复（例如1X与1XL），请只保留一列')
    if (Object.values(row).every(value => !text(value))) return []
    const get = names => { const keys = fields.filter(key => names.includes(text(key).toLowerCase())); if (keys.length > 1) fail(prefix + '存在重复列'); return keys.length ? row[keys[0]] : '' }
    if (text(get(['尺码', 'size'])) || text(get(['箱数', 'boxes'])) || text(get(['每箱条数', 'units per box'])) || text(get(['库存编号', 'inventory id', 'inventoryid']))) fail(prefix + '横向尺码表只填各尺码条数，不要混填尺码、箱数或库存编号')
    const base = { style: get(['款式', '款号', 'style']), color: get(['颜色', 'color']), carton: get(['箱号', 'carton']), notes: get(noteNames) }
    const rows = sizes.filter(key => text(row[key]) && !(['number', 'string'].includes(typeof row[key]) && Number(row[key]) === 0)).map(key => ({ ...base, size: sizeName(key), quantity: whole(row[key], prefix + key + '条数'), __rowNum__: Number.isInteger(row.__rowNum__) ? row.__rowNum__ : index + 1 }))
    if (!rows.length) fail(prefix + '请填写至少一个尺码的正整数条数')
    const total = get(['总条数', '合计', 'total', '条数', 'quantity']), sum = rows.reduce((s, r) => s + r.quantity, 0)
    if (text(total) && whole(total, prefix + '总条数') !== sum) fail(prefix + `各尺码合计${sum}条，与填写的总条数${total}不一致`)
    return rows
  })
}
export function productionCartons(rows) {
  return rows.filter(r => r.packing === 'bulk').reduce((sum, r) => sum + r.boxes, 0) + new Set(rows.filter(r => r.packed && r.packing !== 'bulk').map(r => r.carton)).size
}
export function productionBoxBalance(lot, quantity = lot.guatemala) {
  if (lot.packing !== 'bulk') return '—'
  return `${Math.floor(quantity / lot.unitsPerBox)}箱${quantity % lot.unitsPerBox ? `＋${quantity % lot.unitsPerBox}条` : ''}（折合）`
}
export function productionShipmentQuantity(lot, line) {
  const hasBoxes = line.boxes != null && text(line.boxes) !== '' && Number(line.boxes) !== 0
  if (!hasBoxes) return whole(line.quantity, '发货条数')
  if (lot.packing !== 'bulk' || !Number.isSafeInteger(lot.unitsPerBox) || lot.unitsPerBox < 1) fail('此明细没有独立的每箱条数，混箱或旧箱号明细请按条数发货')
  const quantity = whole(whole(line.boxes, '发货箱数') * lot.unitsPerBox, '发货条数')
  if (line.quantity != null && text(line.quantity) !== '' && Number(line.quantity) !== 0 && whole(line.quantity, '发货条数') !== quantity) fail('发货箱数与条数不一致，请只填一项或核对换算数量')
  return quantity
}
export function productionLots(state) {
  return state.batches.filter(b => !b.voided).flatMap(batch => batch.rows.map(row => {
    const sent = state.shipments.filter(s => !s.voided).flatMap(s => s.lines).filter(l => l.lotId === row.id).reduce((s, l) => s + l.quantity, 0)
    const adjustment = state.adjustments.filter(a => !a.voided && a.lotId === row.id && !a.shipmentId).reduce((s, a) => s + a.quantity, 0)
    return { ...row, batch: batch.reference, date: batch.date, sent, adjustment, guatemala: row.quantity + adjustment - sent }
  }))
}
export function pendingShipment(state, shipment) {
  if (shipment.voided) return []
  return shipment.lines.map(line => {
    const received = state.receipts.filter(r => !r.voided).flatMap(r => r.lines).filter(l => l.shipmentId === shipment.id && l.lotId === line.lotId).reduce((s, l) => s + l.quantity, 0)
    const lost = state.adjustments.filter(a => !a.voided && a.shipmentId === shipment.id && a.lotId === line.lotId).reduce((s, a) => s - a.quantity, 0)
    return { ...line, received, lost, pending: line.quantity - received - lost }
  })
}
export function productionUndoTargets(state, type, id) {
  if (!['batches', 'shipments', 'receipts', 'adjustments'].includes(type)) fail('此操作不支持连锁撤销')
  const root = state[type].find(e => e.id === id && !e.voided)
  if (!root) fail('原记录不存在或已经撤销')
  const selected = new Map(), add = (kind, entry) => { if (!entry.voided) selected.set(`${kind}:${entry.id}`, { type: kind, entry }) }
  if (type === 'batches' || type === 'adjustments' && !root.shipmentId) {
    const ids = new Set(type === 'batches' ? root.rows.map(r => r.id) : [root.lotId])
    for (const shipment of state.shipments) if (shipment.lines.some(l => ids.has(l.lotId))) add('shipments', shipment)
    for (const adjustment of state.adjustments) if (!adjustment.shipmentId && ids.has(adjustment.lotId) &&
      (type === 'batches' || state.adjustments.indexOf(adjustment) >= state.adjustments.indexOf(root))) add('adjustments', adjustment)
  }
  add(type, root)
  const ships = new Set([...selected.values()].filter(t => t.type === 'shipments').map(t => t.entry.id))
  for (const receipt of state.receipts) if (ships.has(receipt.shipmentId)) add('receipts', receipt)
  for (const adjustment of state.adjustments) if (ships.has(adjustment.shipmentId)) add('adjustments', adjustment)
  const rank = { receipts: 0, adjustments: 1, shipments: 2, batches: 3 }
  return [...selected.values()].sort((a, b) => rank[a.type] - rank[b.type] || b.entry.at.localeCompare(a.entry.at))
}
export function productionUndoStockRows(state, inventory, targets, links = [], canonical = row => row) {
  const rows = new Map(), receipts = targets.filter(t => t.type === 'receipts')
  for (const { entry } of receipts) {
    const link = links.find(l => l.receiptId === entry.id)
    if (!link || link.status === 'missing') fail(`收货单 ${entry.reference} 的入库流水缺失，不能自动撤销，请先核对`)
    if (link.status === 'rolled_back') continue
    for (const line of entry.lines) {
      const stock = inventory.find(r => r.id === line.target?.id)
      if (!stock || productionSku(canonical(stock)) !== productionSku(canonical(line.target))) fail(`收货单 ${entry.reference} 的原入库行已变化，请先核对`)
      if (!rows.has(stock.id)) rows.set(stock.id, { id: stock.id, style: stock.style, color: stock.color, size: stock.size, before: Number(stock.quantity), delta: 0 })
      rows.get(stock.id).delta -= line.quantity
    }
  }
  return [...rows.values()].map(row => {
    const after = row.before + row.delta
    if (!Number.isSafeInteger(after) || after < -2147483648 || after > 2147483647) fail('撤销后的库存条数超出系统范围')
    return { ...row, after }
  })
}
export function applyProductionCascade(state, body, user, id = crypto.randomUUID(), now = new Date().toISOString()) {
  const reason = text(body.reason)
  if (!reason || reason.length > 500) fail('请填写连锁撤销原因，最多500个字符')
  const targets = productionUndoTargets(state, body.targetType, body.targetId), next = structuredClone(state)
  next.corrections ||= []
  for (const [index, target] of targets.entries()) {
    const entry = next[target.type].find(e => e.id === target.entry.id), before = structuredClone(entry)
    const root = target.type === body.targetType && entry.id === body.targetId
    const meta = { id: `${id}:${index}`, cascadeId: id, reference: entry.reference || '', at: now, date: productionDay(new Date(now)), by: user, reason,
      ...(root && body.requestId ? { requestId: body.requestId, commandHash: body.commandHash } : {}) }
    entry.voided = { id: meta.id, cascadeId: id, at: now, by: user, reason }
    next.corrections.push({ ...meta, operation: 'cascade-void', targetType: target.type, targetId: entry.id, before, after: structuredClone(entry) })
  }
  if (productionLots(next).some(l => l.guatemala < 0 || l.guatemala > 2147483647)) fail('连锁撤销后危地马拉库存超出范围，请核对关联调整')
  if (next.shipments.filter(s => !s.voided).some(s => pendingShipment(next, s).some(l => l.pending < 0))) fail('连锁撤销后在途数量不足')
  const ids = targets.flatMap(t => t.type === 'batches' ? t.entry.rows.map(r => r.id) : t.type === 'adjustments' ? [t.entry.lotId] : (t.entry.lines || []).map(l => l.lotId))
  validateProductionTimeline(next, ids)
  return next
}
function validateProductionTimeline(state, ids) {
  const selected = new Set(ids)
  for (const batch of state.batches.filter(b => !b.voided)) for (const lot of batch.rows.filter(l => selected.has(l.id))) {
    const days = new Map([[batch.date, lot.quantity]])
    const add = (date, quantity) => days.set(date, (days.get(date) || 0) + quantity)
    for (const adjustment of state.adjustments.filter(a => !a.voided && !a.shipmentId && a.lotId === lot.id)) add(adjustment.date, adjustment.quantity)
    for (const shipment of state.shipments.filter(s => !s.voided)) for (const line of shipment.lines.filter(l => l.lotId === lot.id)) add(shipment.date, -line.quantity)
    let balance = 0
    for (const [date, change] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
      balance += change
      if (balance < 0 || balance > 2147483647) fail(`业务日期会导致 ${date} 的危地马拉库存超出范围（${lot.style} / ${lot.color} / ${lot.size}），请先核对生产、调整和发货日期`)
    }
  }
}
export function applyProductionAction(state, body, user, id = crypto.randomUUID(), now = new Date().toISOString(), catalog = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('操作格式无效')
  if (body.action === 'cascade-void') return applyProductionCascade(state, body, user, id, now)
  const next = structuredClone(state)
  const reference = ['import', 'edit-batch', 'ship', 'receive'].includes(body.action) ? required(body.reference, '单号') : ''
  const meta = { id, reference, at: now, by: user, date: text(body.date) || productionDay(new Date(now)), reason: text(body.reason), ...(body.requestId ? { requestId: body.requestId, commandHash: body.commandHash } : {}) }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date) || Number.isNaN(Date.parse(meta.date)) || new Date(meta.date).toISOString().slice(0, 10) !== meta.date) fail('日期无效')
  if (meta.date > productionDay(new Date(now))) fail('业务日期不能晚于今天（纽约时间）')
  if (body.action === 'import') {
    if (next.batches.some(b => norm(b.reference) === norm(reference))) fail('此生产批次已导入，请勿重复上传')
    const rows = parseProductionRows(body.rows, catalog?.inventory, catalog?.canonical)
    const fingerprint = productionFingerprint(rows)
    if (next.batches.some(b => !b.voided && productionFingerprint(b.rows) === fingerprint) && body.confirmDuplicate !== true) fail('相同生产明细已导入，请核对原批次；若确为新批次，请勾选确认')
    next.batches.push({ ...meta, fingerprint, confirmedDuplicate: body.confirmDuplicate === true, rows: rows.map((row, i) => ({ ...row, id: `${id}:${i}` })) })
  } else if (body.action === 'ship' || body.action === 'receive') {
    const list = body.action === 'ship' ? next.shipments : next.receipts
    if (list.some(s => norm(s.reference) === norm(reference))) fail('此单号已使用，请勿重复提交')
    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 10000) fail('请选择货物并填写数量')
    const lots = productionLots(next), seen = new Set()
    const shipment = body.action === 'receive' ? next.shipments.find(s => !s.voided && s.id === body.shipmentId) : null
    if (body.action === 'receive' && !shipment) fail('发货单不存在')
    const pending = shipment ? pendingShipment(next, shipment) : []
    const lines = body.lines.map(line => {
      if (!line || typeof line !== 'object') fail('货物明细格式无效')
      const lot = lots.find(l => l.id === line.lotId)
      if (!lot || seen.has(line.lotId)) fail('货物不存在或重复')
      seen.add(line.lotId)
      if (meta.date < (shipment?.date || lot.date)) fail(shipment ? '收货日期不能早于发货日期' : '发货日期不能早于生产日期')
      const quantity = shipment ? whole(line.quantity, '数量') : productionShipmentQuantity(lot, line)
      const available = shipment ? pending.find(l => l.lotId === lot.id)?.pending : lot.guatemala
      if (available == null || quantity > available) fail(`${lot.carton} / ${lot.size} 数量超过${shipment ? '待收货' : '危地马拉剩余'}数量`)
      return { lotId: lot.id, quantity, ...(shipment ? { shipmentId: shipment.id } : {}) }
    })
    if (lines.reduce((sum, line) => sum + line.quantity, 0) > 2147483647) fail('本次数量超出限制')
    list.push({ ...meta, ...(shipment ? { shipmentId: shipment.id } : {}), lines })
  } else if (body.action === 'adjust') {
    if (!meta.reason || meta.reason.length > 500) fail('请填写调整原因，最多500个字符')
    const lot = productionLots(next).find(l => l.id === body.lotId)
    if (!lot) fail('货物不存在')
    if (meta.date < lot.date) fail('调整日期不能早于生产日期')
    const quantity = whole(body.quantity, '调整数量', true)
    if (body.shipmentId) {
      const shipment = next.shipments.find(s => !s.voided && s.id === body.shipmentId)
      if (shipment && meta.date < shipment.date) fail('报损日期不能早于发货日期')
      const line = shipment && pendingShipment(next, shipment).find(l => l.lotId === lot.id)
      if (!line || quantity > 0 || -quantity > line.pending) fail('在途报损不能超过待收货数量，且必须填负数')
    } else if (lot.guatemala + quantity < 0 || lot.guatemala + quantity > 2147483647) fail('调整后危地马拉数量超出范围')
    next.adjustments.push({ ...meta, lotId: lot.id, quantity, shipmentId: body.shipmentId || null })
  } else if (['void', 'restore-batch', 'edit-batch'].includes(body.action)) {
    if (!meta.reason || meta.reason.length > 500) fail('请填写更正原因，最多500个字符')
    const kind = body.action === 'void' ? body.targetType : 'batches'
    if (!['batches', 'shipments', 'receipts', 'adjustments', 'mappingHistory', 'catalogReviews'].includes(kind)) fail('不支持撤销此类记录')
    const entry = (next[kind] || []).find(e => e.id === body.targetId)
    if (!entry) fail('原记录不存在')
    const restoring = body.action === 'restore-batch'
    if (restoring ? !entry.voided : !!entry.voided) fail(restoring ? '该批次未删除' : '该记录已撤销或删除')
    const before = structuredClone(entry)
    if (kind === 'batches' && !restoring) {
      const ids = new Set(entry.rows.map(r => r.id))
      if (next.shipments.some(s => !s.voided && s.lines.some(l => ids.has(l.lotId)))) fail('此批次已有发货，请先撤销关联收货、报损和发货，再修改或删除批次')
      if (next.adjustments.some(a => !a.voided && ids.has(a.lotId))) fail('此批次已有数量调整，请先撤销关联调整')
    }
    if (kind === 'shipments') {
      if (next.receipts.some(r => !r.voided && r.shipmentId === entry.id)) fail('请先撤销此发货单的收货记录')
      if (next.adjustments.some(a => !a.voided && a.shipmentId === entry.id)) fail('请先撤销此发货单的在途报损')
    }
    if (kind === 'mappingHistory') {
      const keys = entry.sourceKeys || [entry.sku]
      const index = next.mappingHistory.indexOf(entry)
      if (next.mappingHistory.slice(index + 1).some(e => !e.voided && (e.sourceKeys || [e.sku]).some(k => keys.includes(k)))) fail('请先撤销同一款式之后的对应关系修改')
      for (const key of keys) {
        const previous = entry.previousMappings ? entry.previousMappings[key] : entry.previous
        if (previous) next.mappings[key] = structuredClone(previous)
        else delete next.mappings[key]
      }
    }
    if (kind === 'catalogReviews') {
      if (next.catalogResolutions?.[entry.sku]?.id !== entry.id) fail('请先撤销这个组合之后的核对记录')
      const previous = next.catalogReviews.slice(0, next.catalogReviews.indexOf(entry)).filter(e => !e.voided && e.sku === entry.sku).at(-1)
      if (previous) next.catalogResolutions[entry.sku] = structuredClone(previous)
      else delete next.catalogResolutions[entry.sku]
    }
    if (body.action === 'edit-batch') {
      if (next.batches.some(b => b.id !== entry.id && norm(b.reference) === norm(reference))) fail('此生产批次单号已使用')
      const rows = parseProductionRows(body.rows, catalog?.inventory, catalog?.canonical)
      const fingerprint = productionFingerprint(rows)
      if (next.batches.some(b => b.id !== entry.id && !b.voided && productionFingerprint(b.rows) === fingerprint) && body.confirmDuplicate !== true) fail('相同生产明细已导入，请核对或确认独立批次')
      Object.assign(entry, { reference, date: meta.date, fingerprint, rows: rows.map((row, i) => ({ ...row, id: `${id}:${i}` })), editedAt: now, editedBy: user })
    } else if (restoring) {
      if (next.batches.some(b => b.id !== entry.id && !b.voided && productionFingerprint(b.rows) === productionFingerprint(entry.rows)) && body.confirmDuplicate !== true) fail('已有相同明细的有效批次，请核对并确认这是另一批生产，再恢复')
      delete entry.voided
    } else {
      entry.voided = { id, at: now, by: user, reason: meta.reason }
    }
    // Later movements can consume a positive adjustment; undo must revalidate
    // the entire affected ledger, rather than simply flipping an audit flag.
    if (productionLots(next).some(l => l.guatemala < 0 || l.guatemala > 2147483647)) fail('撤销后危地马拉数量超出范围，请先处理后续发货或数量调整')
    if (next.shipments.filter(s => !s.voided).some(s => pendingShipment(next, s).some(l => l.pending < 0))) fail('撤销后在途数量不足，请先处理后续收货或报损')
    next.corrections = [...(next.corrections || []), { ...meta, operation: body.action, targetType: kind, targetId: entry.id, reference: entry.reference, confirmedDuplicate: body.confirmDuplicate === true, before, after: structuredClone(entry) }]
  } else if (body.action === 'catalog-review') {
    if (!catalog?.inventory) fail('请刷新库存目录后核对')
    const group = productionCatalogGroups(catalog.inventory, next.catalogResolutions).find(group => group.key === body.sku)
    const targetId = Number(body.targetId)
    if (!group || !group.needsReview || group.signature !== body.signature) fail('该组合的库存记录已变化，请刷新后重新核对')
    if (!group.members.some(row => row.id === targetId) || body.confirmSameSku !== true) fail('请选择该组合内的入库记录，并确认这些记录属于同一种货')
    const resolution = { ...meta, sku: group.key, targetId, signature: group.signature }
    next.catalogResolutions = { ...(next.catalogResolutions || {}), [group.key]: resolution }
    next.catalogReviews = [...(next.catalogReviews || []), resolution]
  } else if (body.action === 'map') {
    if (!productionLots(next).some(l => productionSku(catalog?.canonical ? catalog.canonical(l) : l) === body.sku)) fail('生产款式不存在')
    if (!meta.reason || meta.reason.length > 500 || body.confirmRemap !== true) fail('请填写对应关系调整原因，并确认所选款式、颜色和尺码')
    if (!body.target || !body.target.style || !body.target.color || !body.target.size) fail('请选择现有库存SKU')
    const sourceKeys = [...new Set([body.sku, ...productionLots(next).filter(l => productionSku(catalog?.canonical ? catalog.canonical(l) : l) === body.sku).map(productionSku)])]
    const previousMappings = Object.fromEntries(sourceKeys.map(key => [key, next.mappings[key] || null]))
    next.mappingHistory = [...(next.mappingHistory || []), { ...meta, sku: body.sku, previous: next.mappings[body.sku] || null, previousMappings, sourceKeys, target: body.target }]
    for (const key of sourceKeys) next.mappings[key] = { id: body.target.id, style: body.target.style, color: body.target.color, size: body.target.size, at: now, by: user }
  } else fail('不支持的操作')
  const original = body.action === 'void' ? (state[body.targetType] || []).find(e => e.id === body.targetId) : null
  const affected = body.action === 'ship' ? next.shipments.at(-1).lines.map(l => l.lotId)
    : body.action === 'adjust' ? [body.lotId]
    : original && body.targetType === 'adjustments' ? [original.lotId]
    : original && body.targetType === 'shipments' ? original.lines.map(l => l.lotId) : []
  if (affected.length) validateProductionTimeline(next, affected)
  return next
}

export function productionReport(state, inventory, canonical = row => row) {
  const groups = new Map()
  const lots = productionLots(state)
  for (const lot of lots) {
    const identity = canonical(lot), key = productionSku(identity)
    if (!groups.has(key)) groups.set(key, { key, sourceKeys: [], style: identity.style, color: identity.color, size: identity.size, produced: 0, guatemala: 0, sent: 0, received: 0, transit: 0, adjustment: 0, lots: [] })
    const row = groups.get(key)
    if (!row.sourceKeys.includes(productionSku(lot))) row.sourceKeys.push(productionSku(lot))
    row.produced += lot.quantity; row.guatemala += lot.guatemala; row.sent += lot.sent; row.adjustment += state.adjustments.filter(a => !a.voided && a.lotId === lot.id && !a.shipmentId).reduce((s, a) => s + a.quantity, 0); row.lots.push(lot)
  }
  for (const shipment of state.shipments.filter(s => !s.voided)) for (const line of pendingShipment(state, shipment)) {
    const lot = lots.find(l => l.id === line.lotId), row = groups.get(productionSku(canonical(lot)))
    row.received += line.received; row.transit += line.pending
  }
  const claimed = new Map()
  const catalogGroups = new Map(productionCatalogGroups(inventory, state.catalogResolutions).map(group => [group.key, group]))
  for (const row of groups.values()) {
    const mappings = [state.mappings[row.key], ...row.sourceKeys.map(key => state.mappings[key])].filter(Boolean)
    const mapping = mappings[0]
    const mappingConflict = new Set(mappings.map(mapping => productionSku(canonical(mapping)))).size > 1
    const targetKey = productionSku(canonical(mapping || row)), group = catalogGroups.get(targetKey)
    row.stockRows = mappingConflict ? [] : group?.members || []
    row.mappingConflict = mappingConflict
    row.target = mappingConflict ? null : group?.needsReview ? group?.target || null : mapping?.id ? row.stockRows.find(stock => stock.id === mapping.id) || null : group?.target || null
    row.reviewed = group?.reviewed || false
    row.quantityUnverified = !!group?.needsReview && !group.reviewed
    row.hasNegativeBalance = row.stockRows.some(stock => Number(stock.quantity) < 0)
    if (group) claimed.set(targetKey, [...(claimed.get(targetKey) || []), row])
  }
  for (const rows of claimed.values()) if (rows.length > 1) for (const row of rows) { row.target = null; row.stockRows = []; row.mappingConflict = true }
  return [...groups.values()].map(row => {
    const miami = row.stockRows.length ? row.stockRows.reduce((sum, stock) => sum + Number(stock.quantity), 0) : null
    return { ...row, miami, total: miami == null || row.quantityUnverified || row.hasNegativeBalance ? null : row.guatemala + row.transit + miami }
  }).sort((a, b) => a.style.localeCompare(b.style, undefined, { numeric: true }) || a.color.localeCompare(b.color) || a.size.localeCompare(b.size))
}
