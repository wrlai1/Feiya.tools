import test from 'node:test'
import assert from 'node:assert/strict'
import { applyProductionAction as apply, emptyProductionState, parseProductionRows, productionLots, pendingShipment, productionReport } from '../src/utils/productionInventory.js'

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
