import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import XLSX from 'xlsx'
import { buildShippingWorkbook, parseShippingRows, shippingRowsFromWorkbook } from '../src/utils/productionShippingExcel.js'
import { applyProductionAction as apply, emptyProductionState, productionLots } from '../src/utils/productionInventory.js'

const imported = () => apply(emptyProductionState(), { action: 'import', reference: '0001', rows: ['S', 'M'].map(size => ({ carton: '0002', style: '0055', color: 'Black', size, quantity: 100 })) }, 'admin', 'batch')
const sourceRows = state => productionLots(state).map(lot => ({ 生产批次: lot.batch, 箱号: lot.carton, 款式: lot.style, 颜色: lot.color, 尺码: lot.size, '可发条数（下载时）': lot.guatemala, 本次发货条数: '', 发货明细编号: lot.id }))
test('shipping template roundtrips mixed cartons, text identities, editable quantities and blank selection', async () => {
  const state = imported(), before = structuredClone(state), workbook = buildShippingWorkbook(ExcelJS, state)
  const sheet = workbook.getWorksheet('发货明细')
  assert.equal(sheet.getCell('C2').value, '0055')
  assert.equal(sheet.getCell('G2').dataValidation.type, 'whole')
  assert.deepEqual(sheet.getCell('G2').dataValidation.formulae, [0, 100])
  assert.equal(sheet.getCell('G2').value, null)
  const buffer = await workbook.xlsx.writeBuffer(), blank = shippingRowsFromWorkbook(XLSX, XLSX.read(buffer))
  assert.throws(() => parseShippingRows(blank, state), /至少一行/)
  sheet.getCell('G2').value = 40; sheet.getCell('G3').value = 60
  const filled = shippingRowsFromWorkbook(XLSX, XLSX.read(await workbook.xlsx.writeBuffer()))
  assert.equal(filled[0]['生产批次'], '0001'); assert.equal(filled[0]['箱号'], '0002'); assert.equal(filled[0]['款式'], '0055')
  assert.deepEqual(parseShippingRows(filled.reverse(), state), [{ lotId: 'batch:1', quantity: 60 }, { lotId: 'batch:0', quantity: 40 }])
  assert.deepEqual(state, before)
})
test('selection skips blanks and zero, rejects invalid, duplicated or mismatched lot rows', () => {
  const state = imported(), rows = sourceRows(state)
  rows[0]['本次发货条数'] = 10
  assert.equal(parseShippingRows(rows, state).length, 1)
  rows[1]['本次发货条数'] = 0
  assert.equal(parseShippingRows(rows, state).length, 1)
  for (const value of [-1, 1.5, true, 'hello', 101]) assert.throws(() => parseShippingRows([{ ...rows[0], 本次发货条数: value }], state))
  assert.throws(() => parseShippingRows([rows[0], rows[0]], state), /重复/)
  for (const extra of [{ 发货明细编号: 'unknown' }, { 生产批次: 'other' }, { 箱号: 'wrong' }, { 尺码: 'M' }, { 颜色: 'Blue' }]) assert.throws(() => parseShippingRows([{ ...rows[0], ...extra }], state), /不存在|不符/)
  const otherBatch = apply(state, { action: 'import', reference: '0003', rows: state.batches[0].rows, confirmDuplicate: true }, 'admin', 'other')
  assert.throws(() => parseShippingRows([{ ...rows[0], 发货明细编号: 'other:0' }], otherBatch), /不符/)
})
test('stale exports recheck current stock and cannot refer to deleted or edited lots', () => {
  let state = imported(), rows = sourceRows(state)
  rows[0]['本次发货条数'] = 50
  state = apply(state, { action: 'ship', reference: 'S1', lines: [{ lotId: 'batch:0', quantity: 60 }] }, 'admin')
  assert.throws(() => parseShippingRows(rows, state), /最新可发40条/)
  const workbook = buildShippingWorkbook(ExcelJS, state)
  assert.equal(workbook.getWorksheet('发货明细').getCell('F2').value, 40)
  state = apply(imported(), { action: 'void', targetType: 'batches', targetId: 'batch', reason: '误登记' }, 'admin')
  assert.throws(() => parseShippingRows(rows, state), /已修改、删除/)
  assert.throws(() => buildShippingWorkbook(ExcelJS, state), /暂无可发/)
  state = apply(imported(), { action: 'edit-batch', targetId: 'batch', reference: '0001', reason: '更正', rows: [{ style: '0055', color: 'Black', size: 'S', quantity: 90 }] }, 'admin')
  assert.throws(() => parseShippingRows(rows, state), /已修改、删除/)
})
test('wrong template and missing or duplicated column headers cannot silently select stock', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['款式']]), '生产明细')
  assert.throws(() => shippingRowsFromWorkbook(XLSX, workbook), /没有“发货明细”/)
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['本次发货条数', '本次发货条数']]), '发货明细')
  assert.throws(() => shippingRowsFromWorkbook(XLSX, workbook), /缺失或重复/)
})

test('bulk-carton workbook accepts boxes or units using server packing size, retaining old templates', async () => {
  const state = apply(emptyProductionState(), { action: 'import', reference: 'P', rows: [{ style: 'A', color: 'Black', size: 'M', boxes: 15, 'units per box': 50 }] }, 'admin', 'bulk')
  const workbook = buildShippingWorkbook(ExcelJS, state), sheet = workbook.getWorksheet('发货明细')
  assert.equal(sheet.getCell('F2').value, 750)
  assert.equal(sheet.columnCount, 8, 'new exports only request quantities in units')
  sheet.getCell('G2').value = 250
  let rows = shippingRowsFromWorkbook(XLSX, XLSX.read(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parseShippingRows(rows, state), [{ lotId: 'bulk:0', quantity: 250 }])
  rows = [{ ...rows[0], 本次发货条数: '', 本次发货箱数: 5 }] // Older files remain readable.
  assert.throws(() => parseShippingRows([{ ...rows[0], 本次发货条数: 100 }], state), /不一致/)
  assert.throws(() => parseShippingRows([{ ...rows[0], 本次发货箱数: 16 }], state), /最新可发/)
  // Per-box values in an editable workbook are descriptive, never authoritative.
  assert.deepEqual(parseShippingRows([{ ...rows[0], 每箱条数: 1 }], state), [{ lotId: 'bulk:0', quantity: 250 }])
  rows = [{ ...rows[0], 本次发货箱数: '', 本次发货条数: 75 }]
  assert.deepEqual(parseShippingRows(rows, state), [{ lotId: 'bulk:0', quantity: 75 }])
})
