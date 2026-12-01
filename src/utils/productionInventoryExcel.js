import { productionCatalogGroups, isProductionSize } from './productionInventory.js'

// Length prefixes keep lookup keys unambiguous even when names contain separators.
const lookupKey = values => values.map(value => `${String(value).length}:${value}`).join('')
const excelKey = cells => cells.map(cell => `LEN(${cell})&":"&${cell}`).join('&')
const exactLookup = expression => `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(${expression},"~","~~"),"*","~*"),"?","~?")`
export function buildProductionWorkbook(ExcelJS, inventory, entryRows = 1000) {
  if (!inventory?.length) throw new Error('现有库存没有可选SKU，请先在 Stock Management 建立款式、颜色和尺码')
  const invalidSizes = inventory.filter(row => !isProductionSize(row.size))
  inventory = inventory.filter(row => isProductionSize(row.size))
  if (!inventory.length) throw new Error('库存目录没有有效尺码，请先核对尺码字段')
  const groups = productionCatalogGroups(inventory)
  const rows = groups.map(group => ({ style: group.style, color: group.color, size: group.size, id: group.members.length === 1 ? group.members[0].id : '', quantity: group.quantity, count: group.members.length }))
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Feiya ERP'
  workbook.calcProperties.fullCalcOnLoad = true
  const sheet = workbook.addWorksheet('生产明细', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = [
    { header: '箱号', key: 'carton', width: 22 }, { header: '款式', key: 'style', width: 24 },
    { header: '颜色', key: 'color', width: 28 }, { header: '尺码', key: 'size', width: 14 },
    { header: '条数', key: 'quantity', width: 14 }, { header: '库存编号', key: 'inventoryId', width: 16 }, { header: '备注', key: 'notes', width: 48 },
  ]
  const catalog = workbook.addWorksheet('库存目录', { views: [{ state: 'frozen', ySplit: 1 }] })
  catalog.columns = [{ header: '款式', key: 'style', width: 24 }, { header: '颜色', key: 'color', width: 28 }, { header: '尺码', key: 'size', width: 14 }, { header: '库存编号', key: 'id', width: 16 }, { header: '当前库存合计', key: 'quantity', width: 18 }, { header: '对应记录数', key: 'count', width: 16 }]
  rows.forEach(row => catalog.addRow({ style: row.style, color: row.color, size: row.size, id: row.id, quantity: row.quantity, count: row.count }))
  catalog.autoFilter = `A1:F${rows.length + 1}`
  const duplicates = groups.filter(group => group.members.length > 1)
  if (duplicates.length) {
    const review = workbook.addWorksheet('重复组合核对')
    review.columns = [{ header: '标准款式', key: 'style', width: 22 }, { header: '标准颜色', key: 'color', width: 26 }, { header: '标准尺码', key: 'size', width: 14 }, { header: '库存编号', key: 'id', width: 14 }, { header: '原始款式', key: 'rawStyle', width: 22 }, { header: '原始颜色', key: 'rawColor', width: 26 }, { header: '原始尺码', key: 'rawSize', width: 14 }, { header: '当前条数', key: 'quantity', width: 14 }]
    for (const group of duplicates) for (const row of group.members) review.addRow({ style: group.style, color: group.color, size: group.size, id: row.id, rawStyle: row.style, rawColor: row.color, rawSize: row.size, quantity: row.quantity })
  }
  if (invalidSizes.length) {
    const review = workbook.addWorksheet('尺码待核对')
    review.columns = [{ header: '库存编号', key: 'id', width: 16 }, { header: '款式', key: 'style', width: 24 }, { header: '颜色', key: 'color', width: 28 }, { header: '原尺码字段（待核对）', key: 'size', width: 36 }, { header: '当前条数', key: 'quantity', width: 16 }]
    invalidSizes.forEach(row => review.addRow(row))
    review.getRow(1).font = { bold: true }
  }
  const lists = workbook.addWorksheet('选项数据', { state: 'veryHidden' })
  let offset = 2
  const addList = (name, values) => {
    const start = offset
    values.forEach(value => { lists.getCell(offset++, 1).value = value })
    workbook.definedNames.add(`'选项数据'!$A$${start}:$A$${offset - 1}`, name)
  }
  workbook.definedNames.add("'选项数据'!$A$1", 'P_EMPTY')
  const styles = [...new Set(rows.map(row => row.style))]
  addList('P_STYLES', styles)
  const combinations = new Map()
  for (const row of rows) {
    const key = lookupKey([row.style, row.color])
    if (!combinations.has(key)) combinations.set(key, [])
    combinations.get(key).push(row.size)
  }
  styles.forEach((style, index) => {
    const name = `P_COLORS_${index + 1}`
    addList(name, [...new Set(rows.filter(row => row.style === style).map(row => row.color))])
    lists.getCell(index + 2, 3).value = style; lists.getCell(index + 2, 4).value = name
  })
  let groupIndex = 0
  for (const [key, sizes] of combinations) {
    const name = `P_SIZES_${++groupIndex}`
    addList(name, [...new Set(sizes)])
    lists.getCell(groupIndex + 1, 6).value = key; lists.getCell(groupIndex + 1, 7).value = name
  }
  rows.forEach((row, index) => {
    lists.getCell(index + 2, 9).value = lookupKey([row.style, row.color, row.size])
    lists.getCell(index + 2, 10).value = row.id
  })
  workbook.definedNames.add(`'选项数据'!$C$2:$D$${styles.length + 1}`, 'P_STYLE_LOOKUP')
  workbook.definedNames.add(`'选项数据'!$F$2:$G$${combinations.size + 1}`, 'P_SIZE_LOOKUP')
  workbook.definedNames.add(`'选项数据'!$I$2:$J$${rows.length + 1}`, 'P_SKU_LOOKUP')
  const validation = formula => ({ type: 'list', allowBlank: true, showErrorMessage: true, errorStyle: 'stop', errorTitle: '请选择库存目录中的组合', error: '先选款式，再选该款颜色和尺码。复制粘贴后上传仍会重新校验。', formulae: [formula] })
  for (let r = 2; r <= entryRows + 1; r++) {
    for (const col of ['A', 'B', 'C', 'D']) sheet.getCell(`${col}${r}`).numFmt = '@'
    sheet.getCell(`B${r}`).dataValidation = validation('P_STYLES')
    sheet.getCell(`C${r}`).dataValidation = validation(`INDIRECT(IFERROR(VLOOKUP(${exactLookup(`$B${r}`)},P_STYLE_LOOKUP,2,FALSE),"P_EMPTY"))`)
    sheet.getCell(`D${r}`).dataValidation = validation(`INDIRECT(IFERROR(VLOOKUP(${exactLookup(excelKey([`$B${r}`, `$C${r}`]))},P_SIZE_LOOKUP,2,FALSE),"P_EMPTY"))`)
    for (const col of ['E']) sheet.getCell(`${col}${r}`).dataValidation = { type: 'whole', operator: 'between', allowBlank: true, formulae: [1, 2147483647], showErrorMessage: true, errorStyle: 'stop', error: '请填写正整数，未使用的行留空。' }
    const idLookup = `VLOOKUP(${exactLookup(excelKey([`B${r}`, `C${r}`, `D${r}`]))},P_SKU_LOOKUP,2,FALSE)`
    sheet.getCell(`F${r}`).value = { formula: `IF(COUNTA(B${r}:D${r})<3,"",IFERROR(IF(${idLookup}>0,${idLookup},""),""))`, result: '' }
    sheet.getCell(`G${r}`).alignment = { wrapText: true, vertical: 'top' }
    sheet.getCell(`F${r}`).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
  }
  sheet.getCell('F1').note = '随款式、颜色、尺码自动计算。请勿手动修改。上传时会与最新库存再次核对。'
  const instructions = workbook.addWorksheet('填写说明')
  instructions.getColumn(1).width = 110
  for (const text of [
    '生产库存导入模板', '尺码字段中的品牌名等异常内容不会加入下拉；若有异常，请查看“尺码待核对”页。这里只列出待核对记录，不修改现有库存。', '第一张表从第2行填写：先下拉选择款式，再选该款颜色和尺码；库存编号自动计算，无需填写。',
    `模板包含下载时的全部现有库存组合，可填${entryRows}行。库存目录页可筛选查询；新款或新颜色请先在现有库存建立，再重新下载。`,
    '重复组合在下拉中只显示一次，库存编号留空，当前库存为各记录合计。请到系统「库存目录核对」确认同一种货并指定收货记录；不会改动原有库存。',
    '修改款式后请重新选择颜色和尺码。Excel不会自动清除旧选择，上传时将拒绝无效组合。',
    '直接填写生产总条数，例如5010015 / Black / M / 750条；不需要填写箱数或每箱条数。箱号可留空，相同款式、颜色、尺码会合计条数。',
    '需要追踪混箱时，同一个箱号分行选择不同尺码，每行填写该尺码的实际条数。',
    '登记、发货和收货统一按条数追踪；箱号仅作为可选的追溯资料。', '备注可写工厂原颜色名称、色差或纸单信息，最多500字。款式、颜色、尺码仍使用标准下拉选项；备注不新建颜色。不同备注会保留各自明细。',
    '上传只读取生产明细页，确认预览后登记；不会因为拼写差异自动新建款式或颜色。',
    '复制粘贴可能绕过Excel下拉限制，因此上传和保存时都会按最新库存再次校验。',
  ]) instructions.addRow([text])
  for (const ws of [sheet, catalog]) {
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14532D' } }
    ws.getRow(1).height = 25
  }
  return workbook
}

export function productionRowsFromWorkbook(XLSX, book) {
  const sheet = book.Sheets['生产明细'] || book.Sheets[book.SheetNames[0]]
  if (!sheet) throw new Error('工作簿没有生产明细')
  const headers = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: true, defval: '' })[0] || []
  const normalized = headers.map(value => String(value).trim().toUpperCase().replace(/^([1-5])XL$/, '$1X')).filter(Boolean)
  if (new Set(normalized).size !== normalized.length) throw new Error('表头有重复列，请检查款式、数量和尺码列（1X与1XL只保留一列）')
  return XLSX.utils.sheet_to_json(sheet, { defval: '' })
}

export function buildProductionSizeWorkbook(ExcelJS, inventory, entryRows = 1000) {
  const workbook = buildProductionWorkbook(ExcelJS, inventory, 0), sheet = workbook.getWorksheet('生产明细')
  const sizes = [...new Set(productionCatalogGroups(inventory.filter(row => isProductionSize(row.size))).map(row => row.size))]
  const order = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '1X', '2X', '3X', '4X', '5X']
  sizes.sort((a, b) => (order.includes(a) ? order.indexOf(a) : 100) - (order.includes(b) ? order.indexOf(b) : 100) || a.localeCompare(b, undefined, { numeric: true }))
  sheet.spliceColumns(1, 7)
  sheet.columns = ['箱号', '款式', '颜色', ...sizes, '总条数', '备注'].map((header, i) => ({ header, width: i === sizes.length + 4 ? 48 : i < 3 ? 24 : 14 }))
  for (let r = 2; r <= entryRows + 1; r++) {
    for (let c = 1; c <= 3; c++) sheet.getCell(r, c).numFmt = '@'
    const validation = formula => ({ type: 'list', allowBlank: true, showErrorMessage: true, errorStyle: 'stop', formulae: [formula] })
    sheet.getCell(r, 2).dataValidation = validation('P_STYLES')
    sheet.getCell(r, 3).dataValidation = validation(`INDIRECT(IFERROR(VLOOKUP(${exactLookup(`$B${r}`)},P_STYLE_LOOKUP,2,FALSE),"P_EMPTY"))`)
    for (let c = 4; c <= sizes.length + 4; c++) {
      const cell = sheet.getCell(r, c)
      cell.dataValidation = { type: 'whole', operator: 'between', formulae: [0, 2147483647], allowBlank: true, showErrorMessage: true, errorStyle: 'stop', error: '各尺码填写实际条数；不生产的尺码留空或填0。' }
      cell.font = { color: { argb: 'FF1D4ED8' } }
    }
  }
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14532D' } }
  const guide = workbook.getWorksheet('填写说明')
  guide.spliceRows(1, guide.rowCount,
    ['横向尺码生产登记：一行填写款式、颜色和各尺码实际条数；款式、颜色使用下拉选项。'],
    ['例如1X、2X、3X各214条，合计642条。总条数可填写纸单总数用于核对，也可留空由系统合计。'],
    ['只填写该款颜色实际存在的尺码，不生产的尺码留空或0；不存在的组合上传时会提示先建立库存。'],
    ['箱号可留空。纸单若没有标准款号、颜色，请先核对，不能用手写描述代替标准名称。'],
    ['备注可写工厂原颜色名称或纸单信息，不改变标准颜色；最多500字。'],
    ['上传先预览，确认后登记；生产数量记入危地马拉，迈阿密库存不变。'])
  return workbook
}
