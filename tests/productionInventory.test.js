import test from 'node:test'
import assert from 'node:assert/strict'
import { applyProductionAction as apply, emptyProductionState, parseProductionRows, productionLots, pendingShipment, productionReport, productionCatalogGroups, productionCartons, productionBoxBalance } from '../src/utils/productionInventory.js'

const at = '2026-11-29T15:00:00Z'
const act = (state, body, id = crypto.randomUUID()) => apply(state, body, 'admin', id, at)
const imported = () => act(emptyProductionState(), { action: 'import', reference: 'P001', rows: [
  { carton: 'MIX1', style: 'A', color: 'Black', size: 'S', quantity: 250 },
  { carton: 'MIX1', style: 'A', color: 'Black', size: 'M', quantity: 250 },
] }, 'batch')
test('Excel supports bulk cartons, mixed sizes, and unboxed quantities', () => {
  const rows = parseProductionRows([
    { 箱号: 'S', 款式: 'A', 颜色: 'Black', 尺码: 'S', 箱数: 5, 每箱条数: 50, 条数: 250 },
    { 箱号: 'MIX', 款式: 'A', 颜色: 'Black', 尺码: 'M', 条数: 20 },
    { 箱号: 'MIX', 款式: 'A', 颜色: 'Black', 尺码: 'L', 条数: 10 },
    { 款式: 'A', 颜色: 'Black', 尺码: 'XL', 条数: 40 },
  ])
  assert.equal(rows.length, 8)
  assert.equal(new Set(rows.filter(r => r.packed).map(r => r.carton)).size, 6)
  assert.equal(rows.reduce((s, r) => s + r.quantity, 0), 320)
  assert.equal(rows.at(-1).packed, false)
  assert.throws(() => parseProductionRows([{ style: 'A', color: 'B', size: 'S', boxes: 2, 'units per box': 10, quantity: 15 }]), /不一致/)
  assert.throws(() => parseProductionRows([{ style: 'A', color: 'B', size: 'S', quantity: 1.1 }]), /整数/)
  assert.throws(() => parseProductionRows([{ style: 'A', color: 'B', size: 'S', quantity: true }]), /整数/)
})
test('partial shipments and receipts conserve quantities, with sales/returns read from live Miami stock', () => {
  const initial = imported(), lots = productionLots(initial)
  let state = act(initial, { action: 'ship', reference: 'S1', lines: lots.map(l => ({ lotId: l.id, quantity: 100 })) }, 'shipment')
  state = act(state, { action: 'receive', reference: 'R1', shipmentId: 'shipment', lines: [{ lotId: lots[1].id, quantity: 98 }] })
  state = act(state, { action: 'adjust', lotId: lots[1].id, shipmentId: 'shipment', quantity: -2, reason: '确认运输短少' })
  assert.equal(productionLots(state)[1].guatemala, 150, 'transit loss must not reduce Guatemala a second time')
  const pending = pendingShipment(state, state.shipments[0])
  assert.deepEqual(pending.map(l => [l.received, l.lost, l.pending]), [[0, 0, 100], [98, 2, 0]])
  const report = productionReport(state, [{ id: 1, style: 'A', color: 'Black', size: 'M', quantity: 83 }])
  const m = report.find(r => r.size === 'M'), s = report.find(r => r.size === 'S')
  assert.equal(m.produced, 250); assert.equal(m.sent, 100); assert.equal(m.received, 98); assert.equal(m.miami, 83); assert.equal(m.total, 233)
  assert.equal(s.miami, null); assert.equal(s.total, null); assert.equal(s.transit, 100)
  assert.equal(initial.shipments.length, 0, 'changes must not mutate previous state')
})
test('duplicate references, overshipping, overreceiving and unsupported adjustments are rejected', () => {
  let state = imported(), lotId = productionLots(state)[0].id
  assert.throws(() => act(state, { action: 'import', reference: 'p001', rows: [] }), /已导入/)
  assert.throws(() => act(state, { action: 'ship', reference: 'S', lines: [{ lotId, quantity: 251 }] }), /超过/)
  assert.throws(() => act(state, { action: 'ship', reference: 'S', lines: [{ lotId, quantity: 1 }, { lotId, quantity: 1 }] }), /重复/)
  state = act(state, { action: 'ship', reference: 'S', lines: [{ lotId, quantity: 100 }] }, 'shipment')
  assert.throws(() => act(state, { action: 'receive', reference: 'R', shipmentId: 'shipment', lines: [{ lotId, quantity: 101 }] }), /超过/)
  state = act(state, { action: 'receive', reference: 'R', shipmentId: 'shipment', lines: [{ lotId, quantity: 100 }] })
  assert.throws(() => act(state, { action: 'receive', reference: 'r', shipmentId: 'shipment', lines: [{ lotId, quantity: 1 }] }), /已使用/)
  assert.throws(() => act(state, { action: 'adjust', lotId, quantity: -151, reason: '盘点' }), /范围/)
  assert.throws(() => act(state, { action: 'adjust', lotId, quantity: -1 }), /原因/)
  state = act(state, { action: 'adjust', lotId, quantity: -5, reason: '盘点差异' })
  assert.equal(productionLots(state)[0].guatemala, 145)
  assert.equal(productionReport(state, [])[0].produced, 250)
})
test('ambiguous and shared inventory targets never double-count Miami quantities', () => {
  const state = imported()
  let report = productionReport(state, [{ id: 1, style: 'a', color: 'black', size: 's', quantity: -3 }, { id: 2, style: 'A', color: 'Black', size: 'S', quantity: 5 }])
  assert.equal(report.find(r => r.size === 'S').target, null)
  const source = productionReport(state, [])
  for (const row of source) state.mappings[row.key] = { style: 'Different', color: 'Blue', size: 'M' }
  report = productionReport(state, [{ id: 3, style: 'Different', color: 'Blue', size: 'M', quantity: 100 }])
  assert.ok(report.every(r => r.mappingConflict && r.miami === null))
})

test('duplicate content needs explicit new-batch confirmation and dates follow New York', () => {
  const state = imported(), rows = [{ carton: 'MIX1', style: 'A', color: 'Black', size: 'S', quantity: 250 }, { carton: 'MIX1', style: 'A', color: 'Black', size: 'M', quantity: 250 }]
  assert.throws(() => act(state, { action: 'import', reference: 'P002', rows }), /相同生产明细/)
  const next = apply(state, { action: 'import', reference: 'P002', rows, confirmDuplicate: true }, 'admin', 'new-batch', '2026-11-30T01:00:00Z')
  assert.equal(next.batches.at(-1).date, '2026-11-29')
  assert.equal(next.batches.at(-1).confirmedDuplicate, true)
  assert.throws(() => act(state, { action: 'import', reference: 'P003', date: '2026-02-30', rows, confirmDuplicate: true }), /日期无效/)
})

test('production, shipping and receiving business dates must follow the physical sequence', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'P', date: '2026-11-27', rows: [{ style: 'A', color: 'B', size: 'S', quantity: 100 }] })
  const lotId = productionLots(state)[0].id
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD', date: '2026-11-26', lines: [{ lotId, quantity: 1 }] }), /早于生产/)
  assert.throws(() => act(state, { action: 'ship', reference: 'FUTURE', date: '2026-11-30', lines: [{ lotId, quantity: 1 }] }), /晚于今天/)
  state = act(state, { action: 'ship', reference: 'S', date: '2026-11-28', lines: [{ lotId, quantity: 10 }] }, 'shipment')
  assert.throws(() => act(state, { action: 'receive', reference: 'R', shipmentId: 'shipment', date: '2026-11-27', lines: [{ lotId, quantity: 1 }] }), /早于发货/)
  assert.throws(() => act(state, { action: 'adjust', lotId, quantity: -1, date: '2026-11-26', reason: 'test' }), /早于生产/)
})

test('quantities remain conserved across a sequence of partial dispatches, receipts and losses', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'P', rows: [{ style: 'A', color: 'B', size: 'S', quantity: 1000 }] })
  const lotId = productionLots(state)[0].id
  for (let n = 0; n < 60; n++) {
    state = act(state, { action: 'ship', reference: `S${n}`, lines: [{ lotId, quantity: 10 }] }, `shipment${n}`)
    state = act(state, { action: 'receive', reference: `R${n}`, shipmentId: `shipment${n}`, lines: [{ lotId, quantity: 6 }] })
    if (n % 2) state = act(state, { action: 'adjust', lotId, shipmentId: `shipment${n}`, quantity: -1, reason: 'confirmed loss' })
    const report = productionReport(state, [])[0]
    const losses = state.adjustments.reduce((sum, entry) => sum - entry.quantity, 0)
    assert.equal(report.produced - losses, report.guatemala + report.transit + report.received)
    assert.ok(report.guatemala >= 0 && report.transit >= 0)
  }
})

test('a reviewed group becoming a singleton stays pending until explicitly checked again', () => {
  const inventory = [{ id: 1, style: 'A', color: 'Black', size: 'S', quantity: 10 }, { id: 2, style: 'a', color: 'black', size: 's', quantity: 20 }]
  let state = imported(), group = productionCatalogGroups(inventory)[0]
  state = apply(state, { action: 'catalog-review', sku: group.key, signature: group.signature, targetId: 1, confirmSameSku: true }, 'admin', 'review1', at, { inventory })
  assert.equal(productionReport(state, inventory).find(row => row.size === 'S').total, 280)
  const singleton = [inventory[0]]
  group = productionCatalogGroups(singleton, state.catalogResolutions)[0]
  assert.equal(group.needsReview, true); assert.equal(group.target, null)
  let report = productionReport(state, singleton).find(row => row.size === 'S')
  assert.equal(report.miami, 10); assert.equal(report.total, null)
  state = apply(state, { action: 'catalog-review', sku: group.key, signature: group.signature, targetId: 1, confirmSameSku: true }, 'admin', 'review2', at, { inventory: singleton })
  report = productionReport(state, singleton).find(row => row.size === 'S')
  assert.equal(report.target.id, 1); assert.equal(report.total, 260)
})

test('unverified duplicates and negative stock cannot masquerade as a complete physical total', () => {
  const state = imported()
  const duplicate = productionReport(state, [{ id: 1, style: 'A', color: 'Black', size: 'S', quantity: 10 }, { id: 2, style: 'a', color: 'black', size: 's', quantity: 20 }]).find(r => r.size === 'S')
  assert.equal(duplicate.miami, 30)
  assert.equal(duplicate.quantityUnverified, true)
  assert.equal(duplicate.total, null)
  const negative = productionReport(state, [{ id: 1, style: 'A', color: 'Black', size: 'S', quantity: -1 }]).find(r => r.size === 'S')
  assert.equal(negative.miami, -1)
  assert.equal(negative.hasNegativeBalance, true)
  assert.equal(negative.total, null)
  assert.throws(() => act(state, { action: 'map', sku: duplicate.key, target: { id: 1, style: 'A', color: 'Black', size: 'S' } }), /调整原因/)
})

test('renamed production identities combine history and count current Miami stock once', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'OLD', rows: [{ carton: 'C1', style: 'OLD', color: 'Black', size: 'S', quantity: 100 }] })
  state = act(state, { action: 'import', reference: 'NEW', rows: [{ carton: 'C2', style: 'NEW', color: 'Black', size: 'S', quantity: 200 }] })
  const canonical = row => ({ ...row, style: row.style === 'OLD' ? 'NEW' : row.style })
  const report = productionReport(state, [{ id: 1, style: 'NEW', color: 'Black', size: 'S', quantity: 50 }], canonical)
  assert.equal(report.length, 1)
  assert.equal(report[0].produced, 300)
  assert.equal(report[0].miami, 50)
  assert.equal(report[0].total, 350)
  assert.equal(report[0].sourceKeys.length, 2)
  assert.equal(state.batches[0].rows[0].style, 'OLD', 'historical production identifiers are preserved')
})

test('corrections require downstream undo, preserve history, and allow delete/restore', () => {
  let state = imported(), lotId = state.batches[0].rows[0].id
  const undo = (targetType, targetId) => ({ action: 'void', targetType, targetId, reason: '测试更正' })
  state = act(state, { action: 'ship', reference: 'S', lines: [{ lotId, quantity: 100 }] }, 's')
  state = act(state, { action: 'receive', reference: 'R', shipmentId: 's', lines: [{ lotId, quantity: 50 }] }, 'r')
  assert.throws(() => act(state, undo('batches', 'batch')), /已有发货/)
  assert.throws(() => act(state, undo('shipments', 's')), /先撤销.*收货/)
  state = act(state, undo('receipts', 'r'))
  assert.equal(pendingShipment(state, state.shipments[0])[0].pending, 100)
  state = act(state, undo('shipments', 's'))
  assert.equal(productionLots(state)[0].guatemala, 250)
  state = act(state, undo('batches', 'batch'))
  assert.equal(productionLots(state).length, 0)
  assert.deepEqual(productionReport(state, []), [])
  assert.equal(state.receipts[0].lines[0].quantity, 50)
  assert.equal(state.corrections.length, 3)
  assert.equal(state.corrections[2].before.rows[0].quantity, 250)
  state = act(state, { action: 'restore-batch', targetId: 'batch', reason: '误删恢复' })
  assert.equal(productionLots(state)[0].guatemala, 250)
  assert.throws(() => act(state, undo('receipts', 'r')), /已撤销/)
  assert.throws(() => act(state, { action: 'receive', reference: 'R2', shipmentId: 's', lines: [{ lotId, quantity: 1 }] }), /不存在/)
})

test('editing a batch retains before/after versions and validates dependencies and catalog', () => {
  const initial = imported()
  const edit = { action: 'edit-batch', targetId: 'batch', reference: 'P002', date: '2026-11-28', reason: '箱内数量写错', rows: [{ carton: 'X', style: 'A', color: 'Black', size: 'S', quantity: 200 }] }
  assert.throws(() => act(initial, { ...edit, reason: '' }), /原因/)
  const state = act(initial, edit, 'edit1')
  assert.equal(productionLots(state)[0].quantity, 200)
  assert.equal(state.corrections[0].before.rows.length, 2)
  assert.equal(state.corrections[0].after.rows[0].quantity, 200)
  assert.equal(initial.batches[0].rows[0].quantity, 250)
  assert.equal(state.batches[0].rows[0].id, 'edit1:0')
  const withAdjustment = act(state, { action: 'adjust', lotId: 'edit1:0', quantity: 1, reason: '盘点' })
  assert.throws(() => act(withAdjustment, edit), /先撤销.*调整/)
})

test('undoing adjustments cannot invalidate consumed stock or overflow a returned shipment', () => {
  let state = imported(), lotId = state.batches[0].rows[0].id
  state = act(state, { action: 'adjust', lotId, quantity: 50, reason: '补记' }, 'a')
  state = act(state, { action: 'ship', reference: 'S', lines: [{ lotId, quantity: 300 }] }, 's')
  assert.throws(() => act(state, { action: 'void', targetType: 'adjustments', targetId: 'a', reason: '更正' }), /超出范围/)
  state = act(state, { action: 'adjust', shipmentId: 's', lotId, quantity: -1, reason: '报损' }, 'loss')
  assert.throws(() => act(state, { action: 'void', targetType: 'shipments', targetId: 's', reason: '更正' }), /先撤销.*报损/)
  state = act(state, { action: 'void', targetType: 'adjustments', targetId: 'loss', reason: '找回' })
  assert.equal(pendingShipment(state, state.shipments[0])[0].pending, 300)
})

test('mapping and catalog review undo follow reverse order without changing receipts', () => {
  const sku = JSON.stringify(['A', 'BLACK', 'S'])
  let state = imported()
  const map = targetId => ({ action: 'map', sku, target: { id: targetId, style: 'A', color: targetId === 1 ? 'Black' : 'Blue', size: 'S' }, reason: '核对', confirmRemap: true })
  state = act(state, map(1), 'map1'); state = act(state, map(2), 'map2')
  const undo = (targetType, targetId) => ({ action: 'void', targetType, targetId, reason: '恢复对应' })
  assert.throws(() => act(state, undo('mappingHistory', 'map1')), /先撤销/)
  state = act(state, undo('mappingHistory', 'map2'))
  assert.equal(state.mappings[sku].id, 1)
  state = act(state, undo('mappingHistory', 'map1'))
  assert.equal(state.mappings[sku], undefined)
  const inventory = [{ id: 1, style: 'A', color: 'Black', size: '1X', quantity: 10 }, { id: 2, style: 'A', color: 'Black', size: '1XL', quantity: 20 }]
  const group = productionCatalogGroups(inventory)[0]
  const review = targetId => ({ action: 'catalog-review', sku: group.key, signature: group.signature, targetId, confirmSameSku: true })
  state = apply(state, review(1), 'admin', 'review1', at, { inventory })
  state = apply(state, review(2), 'admin', 'review2', at, { inventory })
  assert.throws(() => act(state, undo('catalogReviews', 'review1')), /先撤销/)
  state = act(state, undo('catalogReviews', 'review2'))
  assert.equal(state.catalogResolutions[group.key].targetId, 1)
  state = act(state, undo('catalogReviews', 'review1'))
  assert.equal(productionCatalogGroups(inventory, state.catalogResolutions)[0].reviewed, false)
})

test('restoring a deleted batch cannot silently duplicate an active replacement', () => {
  let state = imported()
  state = act(state, { action: 'void', targetType: 'batches', targetId: 'batch', reason: '删除' })
  state = act(state, { action: 'import', reference: 'REPLACEMENT', rows: state.batches[0].rows })
  assert.throws(() => act(state, { action: 'restore-batch', targetId: 'batch', reason: '恢复' }), /相同明细/)
})

test('unnumbered cartons aggregate by SKU and packing size and support box dispatch with undo', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'BULK', rows: [
    { style: '5010015', color: 'Black', size: 'M', boxes: 10, 'units per box': 50 },
    { style: '5010015', color: 'Black', size: 'M', boxes: 5, 'units per box': 50 },
    { style: '5010015', color: 'Black', size: 'M', boxes: 2, 'units per box': 40 },
    { carton: 'MIX', style: '5010015', color: 'Black', size: 'S', quantity: 20 },
    { carton: 'MIX', style: '5010015', color: 'Black', size: 'M', quantity: 30 },
  ] }, 'bulk')
  assert.equal(state.batches[0].rows.length, 4)
  assert.equal(productionCartons(state.batches[0].rows), 18)
  const row = productionLots(state)[0]
  assert.equal(row.packing, 'bulk'); assert.equal(row.boxes, 15); assert.equal(row.quantity, 750); assert.equal(row.unitsPerBox, 50)
  state = act(state, { action: 'ship', reference: 'BOX-SHIP', lines: [{ lotId: row.id, boxes: 5 }] }, 'box-ship')
  assert.equal(state.shipments[0].lines[0].quantity, 250)
  assert.equal(productionLots(state)[0].guatemala, 500)
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD', lines: [{ lotId: row.id, boxes: 2, quantity: 50 }] }), /不一致/)
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD', lines: [{ lotId: row.id, boxes: 11 }] }), /超过/)
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD', lines: [{ lotId: row.id, boxes: 1.5 }] }), /整数/)
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD', lines: [{ lotId: state.batches[0].rows[2].id, boxes: 1 }] }), /混箱或旧箱号/)
  state = act(state, { action: 'ship', reference: 'LOOSE-SHIP', lines: [{ lotId: row.id, quantity: 30 }] }, 'loose-ship')
  assert.equal(productionLots(state)[0].guatemala, 470)
  assert.equal(productionBoxBalance(productionLots(state)[0]), '9箱＋20条（折合）')
  state = act(state, { action: 'void', targetType: 'shipments', targetId: 'box-ship', reason: '撤销' })
  assert.equal(productionLots(state)[0].guatemala, 720)
})

test('quantity-only rows combine within a batch while preserving SKU, mixed carton and batch identities', () => {
  assert.throws(() => parseProductionRows([{ carton: 'OLD', style: 'A', color: 'Black', size: 'S', boxes: 10000, 'units per box': 1 }, { style: 'A', color: 'Black', size: 'M', quantity: 1 }]), /最多导入10000/)
  let state = act(emptyProductionState(), { action: 'import', reference: 'UNITS', rows: [
    { style: '5010015', color: 'Black', size: 'M', quantity: 500 },
    { style: '5010015', color: 'Black', size: 'M', quantity: 250 },
    { carton: 'MIX', style: '5010015', color: 'Black', size: 'M', quantity: 20 },
    { carton: 'MIX', style: '5010015', color: 'Black', size: 'S', quantity: 30 },
  ] }, 'units')
  assert.equal(state.batches[0].rows.length, 3)
  assert.equal(state.batches[0].rows[0].quantity, 750)
  assert.equal(state.batches[0].rows[0].boxes, undefined)
  state = act(state, { action: 'ship', reference: 'U-SHIP', lines: [{ lotId: 'units:0', quantity: 250 }] })
  assert.equal(productionLots(state)[0].guatemala, 500)
  assert.throws(() => act(state, { action: 'ship', reference: 'BAD-BOX', lines: [{ lotId: 'units:0', boxes: 5 }] }), /按条数发货/)
  state = act(state, { action: 'import', reference: 'UNITS-OTHER', rows: [{ style: '5010015', color: 'Black', size: 'M', quantity: 100 }] }, 'other-units')
  assert.equal(state.batches[1].rows[0].quantity, 100)
  assert.equal(state.batches[0].rows[0].quantity, 750)
})

test('duplicate detection compares SKU totals across legacy packing and quantity-only formats', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'OLD-BOXES', rows: [{ carton: 'BOX', style: 'A', color: 'Black', size: 'M', boxes: 15, 'units per box': 50 }] })
  const body = { action: 'import', reference: 'NEW-UNITS', rows: [{ style: 'A', color: 'Black', size: 'M', quantity: 750 }] }
  assert.throws(() => act(state, body), /相同生产明细/)
  state.batches[0].fingerprint = 'legacy-format-stored-fingerprint'
  assert.throws(() => act(state, body), /相同生产明细/)
  state = act(state, { ...body, confirmDuplicate: true })
  assert.equal(state.batches.length, 2)
})

test('backdated movements and undo cannot borrow quantities from later days', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'DATE', date: '2026-11-20', rows: [{ style: 'A', color: 'Black', size: 'S', quantity: 100 }] }, 'date-batch')
  state = act(state, { action: 'ship', reference: 'LATER', date: '2026-11-22', lines: [{ lotId: 'date-batch:0', quantity: 50 }] }, 'later-ship')
  state = act(state, { action: 'adjust', date: '2026-11-23', lotId: 'date-batch:0', quantity: 50, reason: '盘点补记' }, 'later-adjust')
  assert.throws(() => act(state, { action: 'ship', reference: 'EARLY', date: '2026-11-21', lines: [{ lotId: 'date-batch:0', quantity: 80 }] }), /业务日期/)
  state = act(state, { action: 'adjust', date: '2026-11-21', lotId: 'date-batch:0', quantity: 50, reason: '早期补记' }, 'early-adjust')
  state = act(state, { action: 'ship', reference: 'EARLY', date: '2026-11-21', lines: [{ lotId: 'date-batch:0', quantity: 80 }] })
  assert.throws(() => act(state, { action: 'void', targetType: 'adjustments', targetId: 'early-adjust', reason: '撤销' }), /业务日期/)
})

test('paper-style size rows reconcile totals, keep mixed-carton identity and reject ambiguous columns', () => {
  const rows = parseProductionRows([{ 款式: '5010015', 颜色: 'Black', '1X': 214, '2X': 214, '3X': 214, 总条数: 642 }])
  assert.deepEqual(rows.map(r => [r.size, r.quantity]), [['1X', 214], ['2X', 214], ['3X', 214]])
  assert.throws(() => parseProductionRows([{ 款式: 'A', 颜色: 'Black', S: 10, M: 20, 总条数: 29 }]), /合计30条/)
  assert.throws(() => parseProductionRows([{ 款式: 'A', 颜色: 'Black', '1X': 10, '1XL': 10 }]), /尺码列重复/)
  assert.throws(() => parseProductionRows([{ 款式: 'A', 颜色: 'Black', S: -1 }]), /正整数/)
  assert.throws(() => parseProductionRows([{ 款式: 'A', 颜色: 'Black', S: 1.5 }]), /正整数/)
  assert.throws(() => parseProductionRows([{ 款式: 'A', 颜色: 'Black', S: 10, XLL: 10 }]), /无法识别/)
  const mixed = parseProductionRows([{ 箱号: 'MIX', 款式: 'A', 颜色: 'Black', S: 10, M: 20, L: 0 }])
  assert.equal(productionCartons(mixed), 1)
  assert.deepEqual(mixed.map(r => r.quantity), [10, 20])
})

test('legitimate equal production batches can be restored only after explicit duplicate confirmation', () => {
  let state = imported()
  state = act(state, { action: 'void', targetType: 'batches', targetId: 'batch', reason: '误删' })
  state = act(state, { action: 'import', reference: 'OTHER', rows: state.batches[0].rows })
  assert.throws(() => act(state, { action: 'restore-batch', targetId: 'batch', reason: '恢复' }), /确认/)
  state = act(state, { action: 'restore-batch', targetId: 'batch', reason: '核实独立生产', confirmDuplicate: true })
  assert.equal(productionLots(state).reduce((sum, r) => sum + r.quantity, 0), 1000)
  assert.equal(state.corrections.at(-1).confirmedDuplicate, true)
})

test('cascade undo from a production batch closes mixed shipments while preserving other batches', () => {
  let state = act(emptyProductionState(), { action: 'import', reference: 'ROOT', rows: [{ style: 'A', color: 'Black', size: 'S', quantity: 500 }] }, 'root')
  state = act(state, { action: 'import', reference: 'OTHER', rows: [{ style: 'A', color: 'Black', size: 'S', quantity: 50 }] }, 'other')
  state = act(state, { action: 'ship', reference: 'MIX-S', lines: [{ lotId: 'root:0', quantity: 240 }, { lotId: 'other:0', quantity: 10 }] }, 'mixed')
  state = act(state, { action: 'receive', reference: 'PARTIAL', shipmentId: 'mixed', lines: [{ lotId: 'root:0', quantity: 120 }, { lotId: 'other:0', quantity: 10 }] }, 'received')
  state = act(state, { action: 'adjust', lotId: 'root:0', shipmentId: 'mixed', quantity: -5, reason: '短少' }, 'loss')
  const next = act(state, { action: 'cascade-void', targetType: 'batches', targetId: 'root', reason: '整批录入错误', requestId: 'cascade-root-request', commandHash: 'hash' }, 'cascade')
  assert.equal(next.batches[0].voided.cascadeId, 'cascade')
  assert.equal(next.batches[1].voided, undefined)
  assert.equal(productionLots(next)[0].guatemala, 50)
  assert.equal(next.shipments[0].voided.cascadeId, 'cascade')
  assert.equal(next.receipts[0].voided.cascadeId, 'cascade')
  assert.equal(next.adjustments[0].voided.cascadeId, 'cascade')
  assert.equal(next.corrections.filter(c => c.requestId).length, 1)
  assert.equal(state.batches[0].voided, undefined)
})
