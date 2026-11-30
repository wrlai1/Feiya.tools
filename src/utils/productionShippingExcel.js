import { productionLots, productionSku, productionShipmentQuantity } from './productionInventory.js'

const text = value => String(value ?? '').trim()
export const shippingColumns = ['生产批次', '箱号', '款式', '颜色', '尺码', '可发条数（下载时）', '本次发货条数', '发货明细编号']

export function shippingRowsFromWorkbook(XLSX, book) {
  const sheet = book.Sheets['发货明细']
  if (!sheet) throw new Error('没有“发货明细”工作表，请使用“下载批量发货表”生成的文件')
  const headers = XLSX.utils.sheet_to_json(sheet, { header: 1, range: 0, blankrows: true, defval: '', raw: true })[0] || []
  for (const column of shippingColumns) if (headers.filter(value => value === column).length !== 1) throw new Error(`“${column}”列缺失或重复，请使用原发货表并保留列标题`)
  if (headers.filter(value => value === '本次发货箱数').length > 1) throw new Error('“本次发货箱数”列重复，请保留原发货表标题')
  return XLSX.utils.sheet_to_json(sheet, { defval: '' })
}

export function buildShippingWorkbook(ExcelJS, state) {
  const lots = productionLots(state).filter(lot => lot.guatemala > 0)
  if (!lots.length) throw new Error('危地马拉暂无可发货物')
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Feiya ERP'
  const sheet = workbook.addWorksheet('发货明细', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = [...shippingColumns, '每箱条数', '可发整箱数（下载时）', '本次发货箱数'].map((header, i) => ({ header, width: [30, 24, 22, 26, 12, 24, 20, 52, 16, 24, 20][i] }))
  sheet.getRow(1).height = 30
  sheet.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } }
  })
  for (const lot of lots) {
    const row = sheet.addRow([lot.batch, lot.carton, lot.style, lot.color, lot.size, lot.guatemala, null, lot.id, lot.packing === 'bulk' ? lot.unitsPerBox : '', lot.packing === 'bulk' ? Math.floor(lot.guatemala / lot.unitsPerBox) : '', null])
    for (const column of [1, 2, 3, 4, 5, 8]) row.getCell(column).numFmt = '@'
    const boxCell = row.getCell(11)
    boxCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } }
    boxCell.font = { color: { argb: 'FF1D4ED8' } }
    boxCell.dataValidation = { type: 'whole', operator: 'between', formulae: [0, lot.packing === 'bulk' ? Math.floor(lot.guatemala / lot.unitsPerBox) : 0], allowBlank: true, showErrorMessage: true, errorStyle: 'stop', error: '汇总装箱可按可发整箱数填写，其他明细请按条数发货。' }
    const quantity = row.getCell(7)
    quantity.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } }
    quantity.font = { color: { argb: 'FF1D4ED8' } }
    quantity.dataValidation = { type: 'whole', operator: 'between', formulae: [0, lot.guatemala], allowBlank: true,
      showErrorMessage: true, errorStyle: 'stop', errorTitle: '发货数量无效', error: `请填0至${lot.guatemala}的整数；不发的留空。` }
  }
  sheet.autoFilter = `A1:K${lots.length + 1}`
  const guide = workbook.addWorksheet('填写说明')
  guide.columns = [{ width: 110 }]
  for (const line of [
    '批量发货：填写蓝色的“本次发货箱数”或“本次发货条数”，建议只填其中一项。',
    '不发的货留空或填0；可删除不发的行。可按生产批次、箱号、款式、颜色、尺码筛选后填写。',
    '同一个箱号有多个尺码时，每个尺码各占一行，请分别填写本次发出的条数。',
    '汇总装箱：箱数×系统记录的每箱条数自动换算；不同每箱条数分行。混箱和旧箱号明细请只填条数。',
    '请保留其他列和发货明细编号。编号用于区分不同批次、箱号与尺码，不能手工替换。',
    '可发数量是下载时的参考值。上传和最终确认时，系统会重新检查最新剩余数量。',
    '上传后只生成待确认预览；填好发货单号、业务日期并点击确认后才实际发货。',
    '发货仅把危地马拉数量转为在途；迈阿密确认收货后才增加现有库存。',
  ]) guide.addRow([line])
  guide.eachRow(row => { row.height = 34; row.getCell(1).alignment = { vertical: 'middle', wrapText: true } })
  return workbook
}

// Used by both the upload preview and the server at final confirmation. IDs
// identify physical lots; editable style/color names alone must never select one.
export function parseShippingRows(source, state) {
  if (!Array.isArray(source) || !source.length || source.length > 100000) throw new Error('请上传1–100000行发货明细')
  const lots = new Map(productionLots(state).map(lot => [lot.id, lot])), seen = new Set(), lines = []
  for (const [index, row] of source.entries()) {
    const prefix = `第${Number.isInteger(row?.__rowNum__) ? row.__rowNum__ + 1 : index + 2}行：`
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(prefix + '发货明细格式无效')
    const raw = row['本次发货条数']
    const rawBoxes = row['本次发货箱数']
    const selected = value => text(value) && !(['string', 'number'].includes(typeof value) && Number(value) === 0)
    if (!selected(raw) && !selected(rawBoxes)) continue
    const id = text(row['发货明细编号']), lot = lots.get(id)
    if (!lot) throw new Error(prefix + '发货明细编号不存在，或原批次已修改、删除，请重新下载发货表')
    if (seen.has(id)) throw new Error(prefix + '相同发货明细重复，请合并为一行')
    if (text(row['生产批次']) !== lot.batch || text(row['箱号']) !== lot.carton ||
      productionSku({ style: row['款式'], color: row['颜色'], size: row['尺码'] }) !== productionSku(lot)) throw new Error(prefix + '批次、箱号或款式颜色尺码与发货明细编号不符，请重新下载')
    const quantity = productionShipmentQuantity(lot, { quantity: raw, boxes: rawBoxes })
    if (quantity > lot.guatemala) throw new Error(prefix + `${lot.batch} / ${lot.carton} / ${lot.size} 最新可发${lot.guatemala}条，本次填写${quantity}条，请核对`)
    seen.add(id); lines.push({ lotId: id, quantity })
  }
  if (!lines.length) throw new Error('请在“本次发货条数”或“本次发货箱数”填写至少一行正整数；留空或0表示不发货')
  if (lines.length > 10000 || lines.reduce((sum, line) => sum + line.quantity, 0) > 2147483647) throw new Error('一次最多发出10000条明细，合计条数不能超过2147483647')
  return lines
}
