import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import XLSX from 'xlsx'
import { buildProductionWorkbook, buildProductionSizeWorkbook, productionRowsFromWorkbook } from '../src/utils/productionInventoryExcel.js'
import { parseProductionRows, applyProductionAction, emptyProductionState, productionReport } from '../src/utils/productionInventory.js'

const inventory = [
  { id: 1, style: '0055', color: 'Black', size: 'S', quantity: 0 },
  { id: 2, style: '0055', color: 'Black', size: 'M', quantity: 5 },
  { id: 3, style: '0055', color: 'Blue / Azul', size: 'L', quantity: 0 },
  { id: 4, style: 'Other', color: 'White', size: '1X', quantity: 2 },
]
test('downloaded workbook roundtrips dependent dropdowns and the complete live inventory catalog', async () => {
  const workbook = buildProductionWorkbook(ExcelJS, inventory, 10)
  const buffer = await workbook.xlsx.writeBuffer()
  const reloaded = new ExcelJS.Workbook()
  await reloaded.xlsx.load(buffer)
  const sheet = reloaded.getWorksheet('生产明细')
  assert.equal(sheet.getCell('B2').dataValidation.type, 'list')
  assert.equal(sheet.getCell('B2').dataValidation.errorStyle, 'stop')
  assert.equal(sheet.getCell('B2').dataValidation.formulae[0], 'P_STYLES')
  assert.match(sheet.getCell('C2').dataValidation.formulae[0], /VLOOKUP\(SUBSTITUTE.*\$B2.*P_STYLE_LOOKUP/)
  assert.match(sheet.getCell('D2').dataValidation.formulae[0], /LEN\(\$B2\).*LEN\(\$C2\).*P_SIZE_LOOKUP/)
  assert.match(sheet.getCell('F2').formula, /P_SKU_LOOKUP/)
  assert.equal(reloaded.getWorksheet('选项数据').state, 'veryHidden')
  assert.equal(reloaded.getWorksheet('库存目录').rowCount, inventory.length + 1)
  assert.equal(reloaded.getWorksheet('库存目录').getCell('A2').value, '0055')
  const names = new Map(reloaded.definedNames.model.map(name => [name.name, name.ranges]))
  assert.ok(names.has('P_COLORS_1'))
  assert.ok(names.has('P_SIZES_1'))
  const options = reloaded.getWorksheet('选项数据')
  const valuesFor = name => {
    const range = names.get(name)[0], matches = range.match(/\$A\$(\d+):\$A\$(\d+)/)
    const from = Number(matches?.[1] || range.match(/\$A\$(\d+)/)[1]), to = Number(matches?.[2] || from)
    return Array.from({ length: to - from + 1 }, (_, i) => options.getCell(from + i, 1).value)
  }
  assert.deepEqual(valuesFor('P_COLORS_1'), ['Black', 'Blue / Azul'])
  assert.deepEqual(valuesFor('P_SIZES_1'), ['S', 'M'])
  const book = XLSX.read(buffer, { type: 'buffer' })
  const blankRows = XLSX.utils.sheet_to_json(book.Sheets['生产明细'], { defval: '' })
  assert.ok(blankRows.every(row => Object.values(row).every(value => value === '')))
  assert.throws(() => parseProductionRows(blankRows, inventory), /至少一行生产数量/)
})
test('filled mixed-carton workbook uploads using the exact current inventory identities', async () => {
  const workbook = buildProductionWorkbook(ExcelJS, inventory, 10), sheet = workbook.getWorksheet('生产明细')
  for (const [r, size, qty] of [[2, 'S', 20], [3, 'M', 30]]) {
    sheet.getCell(`A${r}`).value = 'MIX1'; sheet.getCell(`B${r}`).value = '0055'
    sheet.getCell(`C${r}`).value = 'Black'; sheet.getCell(`D${r}`).value = size; sheet.getCell(`E${r}`).value = qty
  }
  const buffer = await workbook.xlsx.writeBuffer(), book = XLSX.read(buffer, { type: 'buffer' })
  const source = XLSX.utils.sheet_to_json(book.Sheets['生产明细'], { defval: '' })
  const rows = parseProductionRows(source, inventory)
  assert.deepEqual(rows.map(r => [r.style, r.color, r.size, r.quantity, r.inventoryId]), [['0055', 'Black', 'S', 20, 1], ['0055', 'Black', 'M', 30, 2]])
  const state = applyProductionAction(emptyProductionState(), { action: 'import', reference: 'P', rows: source }, 'admin', 'batch', undefined, { inventory })
  assert.ok(productionReport(state, inventory).every(r => r.target))
})
test('case differences normalize, invalid or stale combinations cannot create production colors', () => {
  const row = { style: '0055', color: ' black ', size: 's', quantity: 20 }
  const normalized = parseProductionRows([row], inventory)[0]
  assert.equal(normalized.color, 'Black')
  assert.equal(normalized.size, 'S')
  const plus = parseProductionRows([{ style: 'Other', color: 'White', size: '1XL', quantity: 1 }], inventory)[0]
  assert.equal(plus.size, '1X')
  for (const extra of [{ color: '黑色' }, { color: 'White' }, { size: 'L' }, { inventoryId: 999 }, { inventoryId: 2 }]) {
    assert.throws(() => parseProductionRows([{ ...row, ...extra }], inventory), /第2行/)
  }
  assert.throws(() => parseProductionRows([{ ...row, __rowNum__: 20, color: 'Unknown' }], inventory), /第21行/)
  const duplicated = parseProductionRows([row], [...inventory, { ...inventory[0], id: 9 }])
  assert.equal(duplicated[0].color, 'Black')
  assert.equal(duplicated[0].inventoryId, undefined)
  assert.throws(() => buildProductionWorkbook(ExcelJS, []), /没有可选SKU/)
})

test('reported 80405W plus-size duplicate no longer blocks download or production import', async () => {
  const duplicated = [
    { id: 10, style: '80405W', color: 'Yellow/Pink', size: '1XL', quantity: 20 },
    { id: 11, style: '80405W', color: 'Yellow/Pink', size: '1X', quantity: 30 },
  ]
  const before = structuredClone(duplicated)
  const workbook = buildProductionWorkbook(ExcelJS, [...inventory, ...duplicated], 10)
  const buffer = await workbook.xlsx.writeBuffer(), reloaded = new ExcelJS.Workbook()
  await reloaded.xlsx.load(buffer)
  const catalog = reloaded.getWorksheet('库存目录')
  assert.equal(catalog.rowCount, inventory.length + 2, 'two aliases produce one dropdown/catalog option')
  assert.equal(catalog.getCell('C6').value, '1X')
  assert.equal(catalog.getCell('D6').value, '')
  assert.match(reloaded.getWorksheet('生产明细').getCell('F2').formula, />0,/, 'blank duplicate IDs must not recalculate as zero')
  assert.equal(catalog.getCell('E6').value, 50)
  assert.equal(reloaded.getWorksheet('重复组合核对').rowCount, 3)
  const rows = parseProductionRows([{ style: '80405W', color: 'Yellow/Pink', size: '1XL', quantity: 10 }], duplicated)
  assert.equal(rows[0].size, '1X')
  assert.equal(rows[0].inventoryId, undefined, 'never guess a receiving row for duplicate inventory')
  assert.deepEqual(duplicated, before, 'template and parsing cannot merge or mutate inventory')
})

test('case variations across sizes produce a single coherent dropdown hierarchy', () => {
  const source = [{ id: 1, style: 'A*?', color: 'Blue', size: 'S', quantity: 1 }, { id: 2, style: 'a*?', color: 'blue', size: 'm', quantity: 2 }]
  const workbook = buildProductionWorkbook(ExcelJS, source, 2)
  const catalog = workbook.getWorksheet('库存目录')
  assert.equal(catalog.getCell('A2').value, catalog.getCell('A3').value)
  assert.equal(catalog.getCell('B2').value, catalog.getCell('B3').value)
  const options = workbook.getWorksheet('选项数据')
  assert.equal(options.getCell('C2').value, 'A*?')
  assert.equal(options.getCell('C3').value, null)
  assert.match(workbook.getWorksheet('生产明细').getCell('C2').dataValidation.formulae[0], /"\*","~\*"/)
})

test('production template registers total units without box-count fields', async () => {
  const workbook = buildProductionWorkbook(ExcelJS, inventory, 3), sheet = workbook.getWorksheet('生产明细')
  sheet.getCell('B2').value = '0055'; sheet.getCell('C2').value = 'Black'; sheet.getCell('D2').value = 'M'
  sheet.getCell('E2').value = 750
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['箱号', '款式', '颜色', '尺码', '条数', '库存编号', '备注'])
  const book = XLSX.read(await workbook.xlsx.writeBuffer())
  const parsed = parseProductionRows(XLSX.utils.sheet_to_json(book.Sheets['生产明细'], { defval: '' }), inventory)
  assert.equal(parsed.length, 1); assert.equal(parsed[0].quantity, 750)
  assert.equal(parsed[0].packing, 'units'); assert.equal(parsed[0].boxes, undefined)
})

test('horizontal production workbook roundtrips the paper example and checks totals', async () => {
  const inventory = ['1X', '2X', '3X'].map((size, i) => ({ id: i + 1, style: '5010015', color: 'Black', size, quantity: 0 }))
  const workbook = buildProductionSizeWorkbook(ExcelJS, inventory, 3), sheet = workbook.getWorksheet('生产明细')
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['箱号', '款式', '颜色', '1X', '2X', '3X', '总条数', '备注'])
  assert.equal(sheet.getCell('B2').dataValidation.formulae[0], 'P_STYLES')
  assert.equal(sheet.getCell('C2').dataValidation.type, 'list')
  sheet.getCell('B2').value = '5010015'; sheet.getCell('C2').value = 'Black'
  for (const col of ['D', 'E', 'F']) sheet.getCell(col + '2').value = 214
  sheet.getCell('G2').value = 642
  const book = XLSX.read(await workbook.xlsx.writeBuffer())
  book.SheetNames.reverse() // The user may put the instructions before the data.
  const source = productionRowsFromWorkbook(XLSX, book)
  assert.deepEqual(parseProductionRows(source, inventory).map(r => [r.size, r.quantity, r.inventoryId]), [['1X', 214, 1], ['2X', 214, 2], ['3X', 214, 3]])
  assert.throws(() => parseProductionRows([{ ...source[0], 总条数: 641 }], inventory), /不一致/)
  book.Sheets['生产明细'] = XLSX.utils.aoa_to_sheet([['款式', '颜色', 'S', 'S'], ['A', 'Black', 10, 20]])
  assert.throws(() => productionRowsFromWorkbook(XLSX, book), /重复列/)
})

test('dropdown template excludes brand text from sizes and preserves rejected records for review', async () => {
  const source = [...inventory, { id: 99, style: '0055', color: 'Black', size: 'Lauren & Riley', quantity: 17 }]
  const before = structuredClone(source), workbook = buildProductionWorkbook(ExcelJS, source, 3)
  const loaded = new ExcelJS.Workbook(); await loaded.xlsx.load(await workbook.xlsx.writeBuffer())
  const sheet = loaded.getWorksheet('生产明细')
  assert.equal(sheet.columnCount, 7)
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['箱号', '款式', '颜色', '尺码', '条数', '库存编号', '备注'])
  assert.equal(sheet.getCell('D2').dataValidation.type, 'list')
  assert.equal(loaded.getWorksheet('库存目录').rowCount, inventory.length + 1)
  const options = loaded.getWorksheet('选项数据')
  assert.equal(options.getSheetValues().flat(2).includes('Lauren & Riley'), false)
  assert.equal(loaded.getWorksheet('尺码待核对').getCell('D2').value, 'Lauren & Riley')
  assert.deepEqual(source, before)
  assert.throws(() => parseProductionRows([{ style: '0055', color: 'Black', size: 'Lauren & Riley', quantity: 1 }], source), /不是有效尺码/)
  assert.throws(() => parseProductionRows([{ 款式: '0055', 颜色: 'Black', S: 10, 'Lauren & Riley': 20 }], source), /无法识别/)
  const wide = buildProductionSizeWorkbook(ExcelJS, source, 2)
  assert.equal(wide.getWorksheet('生产明细').getRow(1).values.includes('Lauren & Riley'), false)
})

test('last-column notes roundtrip without changing the standard color or losing quantity provenance', async () => {
  const workbook = buildProductionWorkbook(ExcelJS, inventory, 3), sheet = workbook.getWorksheet('生产明细')
  sheet.getCell('B2').value = '0055'; sheet.getCell('C2').value = 'Black'; sheet.getCell('D2').value = 'M'; sheet.getCell('E2').value = 10
  sheet.getCell('G2').value = '工厂颜色写Negro；对应迈阿密Black\n纸单A-12'
  const book = XLSX.read(await workbook.xlsx.writeBuffer()), source = productionRowsFromWorkbook(XLSX, book)
  const rows = parseProductionRows(source, inventory)
  assert.equal(rows[0].notes, sheet.getCell('G2').value); assert.equal(rows[0].color, 'Black')
  const separate = parseProductionRows([{ style: '0055', color: 'Black', size: 'M', quantity: 10, 备注: '纸单A' }, { style: '0055', color: 'Black', size: 'M', quantity: 20, 备注: '纸单B' }], inventory)
  assert.deepEqual(separate.map(r => [r.quantity, r.notes]), [[10, '纸单A'], [20, '纸单B']])
  const wide = parseProductionRows([{ 款式: '0055', 颜色: 'Black', S: 5, M: 8, 总条数: 13, 备注: '原色名不同' }], inventory)
  assert.deepEqual(wide.map(r => r.notes), ['原色名不同', '原色名不同'])
  assert.throws(() => parseProductionRows([{ style: '0055', color: 'Black', size: 'M', quantity: 1, notes: 'a'.repeat(501) }], inventory), /备注最多500/)
})
