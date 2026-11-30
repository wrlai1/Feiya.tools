// Production quantities and movements are independent of the live Miami balance.
const text = value => String(value ?? '').trim()
const norm = value => text(value).toUpperCase()
export const productionSku = row => JSON.stringify([norm(row.style), norm(row.color), norm(row.size).replace(/^([1-5])XL$/, '$1X')])
export const emptyProductionState = () => ({ batches: [], shipments: [], receipts: [], adjustments: [], mappings: {}, mappingHistory: [] })
export const productionDay = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
export const productionFingerprint = rows => JSON.stringify(rows.map(r => [productionSku(r), norm(r.carton), r.quantity]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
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
  const result = [], seen = new Set()
  for (const [index, row] of source.entries()) {
    if (Object.entries(row).filter(([key]) => key !== '__rowNum__').every(([, value]) => !text(value))) continue
    const rowNumber = Number.isInteger(row.__rowNum__) ? row.__rowNum__ + 1 : index + 2
    let style = text(read(row, ['款式', '款号', 'style']))
    let color = text(read(row, ['颜色', 'color']))
    let size = text(read(row, ['尺码', 'size'])).toUpperCase()
    if (!style || !color || !size) fail(`第${rowNumber}行：请选择完整的款式、颜色和尺码`)
    required(style, '款式'); required(color, '颜色'); required(size, '尺码')
    const rawId = read(row, ['库存编号', 'inventory id', 'inventoryid'])
    let inventoryId = text(rawId) ? whole(rawId, `第${rowNumber}行库存编号`) : null
    if (inventory) {
      const matches = catalog.get(productionSku(canonical({ style, color, size }))) || []
      if (matches.length !== 1) fail(`第${rowNumber}行：${style} / ${color} / ${size} ${matches.length ? '对应多条库存，请先核对库存目录' : '不是现有库存组合，请使用模板下拉选项；新款或新颜色需先建立库存'}`)
      const target = matches[0]
      if (inventoryId != null && inventoryId !== target.id) fail(`第${rowNumber}行：库存编号与款式、颜色、尺码不符，或库存已更新，请重新下载模板`)
      style = target.style; color = target.color; size = target.size; inventoryId = target.id
    }
    const carton = text(read(row, ['箱号', 'carton'])) || `未装箱-${index + 1}`
    const countValue = read(row, ['箱数', 'boxes'])
    const count = text(countValue) ? whole(countValue, '箱数') : 1
    const perValue = read(row, ['每箱条数', 'units per box'])
    const qtyValue = read(row, ['条数', 'quantity'])
    const per = text(perValue) ? whole(perValue, '每箱条数') : null
    const qty = text(qtyValue) ? whole(qtyValue, '条数') : null
    if ((!per && !qty) || (!per && count > 1)) fail(`第${index + 2}行：多箱请填写每箱条数，单箱或混箱请填写条数`)
    if (qty && per && qty !== count * per) fail(`第${index + 2}行：条数与箱数 × 每箱条数不一致`)
    if (count > 10000 || result.length + count > 10000) fail('一次最多导入10000条箱内明细')
    for (let n = 0; n < count; n++) {
      const item = { style, color, size, carton: required(count > 1 ? `${carton}-${n + 1}` : carton, '箱号'), quantity: per || qty, ...(inventoryId == null ? {} : { inventoryId }), packed: !carton.startsWith('未装箱-') }
      const key = JSON.stringify([item.carton.toUpperCase(), productionSku(item)])
      if (seen.has(key)) fail(`箱号 ${item.carton} 的相同款式、颜色、尺码重复，请合并数量`)
      seen.add(key); result.push(item)
    }
  }
  if (!result.length) fail('请填写至少一行生产数量')
  if (result.reduce((sum, row) => sum + row.quantity, 0) > 2147483647) fail('本批数量超出限制')
  return result
}
export function productionLots(state) {
  return state.batches.flatMap(batch => batch.rows.map(row => {
    const sent = state.shipments.flatMap(s => s.lines).filter(l => l.lotId === row.id).reduce((s, l) => s + l.quantity, 0)
    const adjustment = state.adjustments.filter(a => a.lotId === row.id && !a.shipmentId).reduce((s, a) => s + a.quantity, 0)
    return { ...row, batch: batch.reference, date: batch.date, sent, adjustment, guatemala: row.quantity + adjustment - sent }
  }))
}
export function pendingShipment(state, shipment) {
  return shipment.lines.map(line => {
    const received = state.receipts.flatMap(r => r.lines).filter(l => l.shipmentId === shipment.id && l.lotId === line.lotId).reduce((s, l) => s + l.quantity, 0)
    const lost = state.adjustments.filter(a => a.shipmentId === shipment.id && a.lotId === line.lotId).reduce((s, a) => s - a.quantity, 0)
    return { ...line, received, lost, pending: line.quantity - received - lost }
  })
}
export function applyProductionAction(state, body, user, id = crypto.randomUUID(), now = new Date().toISOString(), catalog = null) {
  const next = structuredClone(state)
  const reference = ['import', 'ship', 'receive'].includes(body.action) ? required(body.reference, '单号') : ''
  const meta = { id, reference, at: now, by: user, date: text(body.date) || productionDay(new Date(now)), reason: text(body.reason) }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date) || Number.isNaN(Date.parse(meta.date)) || new Date(meta.date).toISOString().slice(0, 10) !== meta.date) fail('日期无效')
  if (body.action === 'import') {
    if (next.batches.some(b => norm(b.reference) === norm(reference))) fail('此生产批次已导入，请勿重复上传')
    const rows = parseProductionRows(body.rows, catalog?.inventory, catalog?.canonical)
    const fingerprint = productionFingerprint(rows)
    if (next.batches.some(b => b.fingerprint === fingerprint) && body.confirmDuplicate !== true) fail('相同生产明细已导入，请核对原批次；若确为新批次，请勾选确认')
    next.batches.push({ ...meta, fingerprint, confirmedDuplicate: body.confirmDuplicate === true, rows: rows.map((row, i) => ({ ...row, id: `${id}:${i}` })) })
  } else if (body.action === 'ship' || body.action === 'receive') {
    const list = body.action === 'ship' ? next.shipments : next.receipts
    if (list.some(s => norm(s.reference) === norm(reference))) fail('此单号已使用，请勿重复提交')
    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 10000) fail('请选择货物并填写数量')
    const lots = productionLots(next), seen = new Set()
    const shipment = body.action === 'receive' ? next.shipments.find(s => s.id === body.shipmentId) : null
    if (body.action === 'receive' && !shipment) fail('发货单不存在')
    const pending = shipment ? pendingShipment(next, shipment) : []
    const lines = body.lines.map(line => {
      const lot = lots.find(l => l.id === line.lotId)
      if (!lot || seen.has(line.lotId)) fail('货物不存在或重复')
      seen.add(line.lotId)
      const quantity = whole(line.quantity, '数量')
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
    const quantity = whole(body.quantity, '调整数量', true)
    if (body.shipmentId) {
      const shipment = next.shipments.find(s => s.id === body.shipmentId)
      const line = shipment && pendingShipment(next, shipment).find(l => l.lotId === lot.id)
      if (!line || quantity > 0 || -quantity > line.pending) fail('在途报损不能超过待收货数量，且必须填负数')
    } else if (lot.guatemala + quantity < 0 || lot.guatemala + quantity > 2147483647) fail('调整后危地马拉数量超出范围')
    next.adjustments.push({ ...meta, lotId: lot.id, quantity, shipmentId: body.shipmentId || null })
  } else if (body.action === 'map') {
    if (!productionLots(next).some(l => productionSku(l) === body.sku)) fail('生产款式不存在')
    if (!body.target || !body.target.style || !body.target.color || !body.target.size) fail('请选择现有库存SKU')
    next.mappingHistory = [...(next.mappingHistory || []), { ...meta, sku: body.sku, previous: next.mappings[body.sku] || null, target: body.target }]
    next.mappings[body.sku] = { style: body.target.style, color: body.target.color, size: body.target.size, at: now, by: user }
  } else fail('不支持的操作')
  return next
}

export function productionReport(state, inventory, canonical = row => row) {
  const groups = new Map(), targets = new Map()
  for (const stock of inventory) {
    const key = productionSku(stock)
    targets.set(key, [...(targets.get(key) || []), stock])
  }
  const lots = productionLots(state)
  for (const lot of lots) {
    const key = productionSku(lot)
    if (!groups.has(key)) groups.set(key, { key, style: lot.style, color: lot.color, size: lot.size, produced: 0, guatemala: 0, sent: 0, received: 0, transit: 0, adjustment: 0, lots: [] })
    const row = groups.get(key)
    row.produced += lot.quantity; row.guatemala += lot.guatemala; row.sent += lot.sent; row.adjustment += state.adjustments.filter(a => a.lotId === lot.id && !a.shipmentId).reduce((s, a) => s + a.quantity, 0); row.lots.push(lot)
  }
  for (const shipment of state.shipments) for (const line of pendingShipment(state, shipment)) {
    const lot = lots.find(l => l.id === line.lotId), row = groups.get(productionSku(lot))
    row.received += line.received; row.transit += line.pending
  }
  const claimed = new Map()
  for (const row of groups.values()) {
    const matches = targets.get(productionSku(canonical(state.mappings[row.key] || row))) || []
    row.target = matches.length === 1 ? matches[0] : null
    if (row.target) claimed.set(row.target.id, [...(claimed.get(row.target.id) || []), row])
  }
  for (const rows of claimed.values()) if (rows.length > 1) for (const row of rows) { row.target = null; row.mappingConflict = true }
  return [...groups.values()].map(row => ({ ...row, miami: row.target ? Number(row.target.quantity) : null, total: row.target ? row.guatemala + row.transit + Number(row.target.quantity) : null })).sort((a, b) => a.style.localeCompare(b.style, undefined, { numeric: true }) || a.color.localeCompare(b.color) || a.size.localeCompare(b.size))
}
