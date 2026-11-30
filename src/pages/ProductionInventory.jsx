import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Boxes, Download, Upload, Truck, RefreshCw, X, Search, PackageCheck, Plus, MapPin } from 'lucide-react'
import { buildProductionWorkbook } from '../utils/productionInventoryExcel.js'
import { fetchProductionInventory, saveProductionInventory } from '../utils/api.js'
import { applyProductionAction, emptyProductionState, parseProductionRows, pendingShipment, productionLots, productionReport, productionSku, productionDay, productionFingerprint } from '../utils/productionInventory.js'

const fmt = value => value == null ? '待对应' : Number(value).toLocaleString()
const input = 'w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-600'
const cell = 'px-4 py-3 text-left text-sm whitespace-nowrap'
const today = productionDay
const blankRow = () => ({ 箱号: '', 款式: '', 颜色: '', 尺码: '', 箱数: '', 每箱条数: '', 条数: '' })
function demoData() {
  let state = emptyProductionState()
  state = applyProductionAction(state, { action: 'import', reference: 'DEMO-P001', rows: ['S', 'M', 'L', 'XL'].map(size => ({ carton: `GT-${size}`, style: 'A', color: 'Black', size, quantity: 250 })) }, '演示', 'batch-demo')
  const lots = productionLots(state)
  state = applyProductionAction(state, { action: 'ship', reference: 'DEMO-S001', lines: lots.map(l => ({ lotId: l.id, quantity: 100 })) }, '演示', 'shipment-demo')
  state = applyProductionAction(state, { action: 'receive', reference: 'DEMO-R001', shipmentId: 'shipment-demo', lines: lots.map(l => ({ lotId: l.id, quantity: 100 })) }, '演示', 'receipt-demo')
  const inventory = ['S', 'M', 'L', 'XL'].map((size, i) => ({ id: i + 1, style: 'A', color: 'Black', size, quantity: size === 'M' ? 85 : 100 }))
  return { state, inventory, revision: 3, report: productionReport(state, inventory), warnings: [] }
}
function Table({ headers, children, empty }) {
  return <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white"><table className="w-full"><thead className="bg-slate-50 text-slate-500"><tr>{headers.map(h => <th key={h} className={`${cell} font-medium`}>{h}</th>)}</tr></thead><tbody className="divide-y divide-slate-100">{children}</tbody></table>{empty && <p className="p-10 text-center text-sm text-slate-500">暂无记录</p>}</div>
}
export default function ProductionInventory() {
  const demo = import.meta.env.DEV && new URLSearchParams(window.location.search).get('mock') === '1'
  const [data, setData] = useState(() => demo ? demoData() : null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [query, setQuery] = useState(''), [tab, setTab] = useState('overview'), [modal, setModal] = useState(null)
  const [reference, setReference] = useState(''), [date, setDate] = useState(today), [quantities, setQuantities] = useState({}), [reason, setReason] = useState(''), [targetId, setTargetId] = useState('')
  const [confirmDuplicate, setConfirmDuplicate] = useState(false)
  const [source, setSource] = useState([blankRow()]), [preview, setPreview] = useState([]), [formError, setFormError] = useState('')
  const load = async () => { setError(''); try { setData(await fetchProductionInventory()) } catch (e) { setError(e.message) } }
  useEffect(() => { if (!demo) load() }, [])
  const lots = useMemo(() => data ? productionLots(data.state) : [], [data])
  const rows = (data?.report || []).filter(row => `${row.style} ${row.color} ${row.size}`.toLowerCase().includes(query.trim().toLowerCase()))
  const totals = (data?.report || []).reduce((s, row) => { for (const key of ['produced', 'guatemala', 'transit', 'received', 'sent']) s[key] = (s[key] || 0) + row[key]; if (row.miami != null) { s.miami = (s.miami || 0) + row.miami; s.total = (s.total || 0) + row.total } else s.unmapped++; return s }, { miami: 0, total: 0, unmapped: 0 })
  const open = (type, extra = {}) => { setFormError(''); setReference(''); setDate(today()); setQuantities({}); setReason(''); setTargetId(extra.row?.target?.id || ''); setSource([blankRow()]); setPreview([]); setConfirmDuplicate(false); setModal({ type, ...extra }) }
  const save = async body => {
    setBusy(true); setFormError(''); setNotice('')
    try {
      if (demo) {
        const payload = { ...body }
        if (body.action === 'map') payload.target = data.inventory.find(row => row.id === Number(body.targetId))
        const next = applyProductionAction(data.state, payload, '本地演示', undefined, undefined, { inventory: data.inventory })
        let inventory = data.inventory.map(row => ({ ...row }))
        if (body.action === 'map' && productionReport(next, inventory).some(r => r.mappingConflict)) throw new Error('多个生产SKU不能对应同一个现有库存SKU')
        if (body.action === 'receive') for (const line of next.receipts.at(-1).lines) {
          const lot = lots.find(l => l.id === line.lotId), row = data.report.find(r => r.key === productionSku(lot))
          if (!row?.target) throw new Error('请先对应现有库存SKU')
          inventory.find(stock => stock.id === row.target.id).quantity += line.quantity
        }
        setData({ ...data, state: next, inventory, revision: data.revision + 1, report: productionReport(next, inventory) })
      } else {
        await saveProductionInventory({ ...body, expectedRevision: data.revision })
        setNotice('已保存。')
        await load()
      }
      setModal(null); setNotice(demo ? '已保存演示操作，未写入正式库存。' : '已保存。')
    } catch (e) { setFormError(e.message) }
    finally { setBusy(false) }
  }
  const download = async () => {
    setBusy(true); setError('')
    try {
      const { default: ExcelJS } = await import('exceljs')
      const inventory = demo ? data?.inventory : (await fetchProductionInventory()).inventory
      const workbook = buildProductionWorkbook(ExcelJS, inventory)
      const blob = new Blob([await workbook.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      const url = URL.createObjectURL(blob), link = document.createElement('a')
      link.href = url; link.download = '生产库存导入模板.xlsx'
      document.body.appendChild(link); link.click(); link.remove()
      setNotice(`已生成带下拉选项的模板，包含 ${inventory.length} 个库存组合。请查看下载文件。`)
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) { setError(e.message); if (modal) setFormError(e.message) }
    finally { setBusy(false) }
  }
  const upload = async file => {
    if (!file) return
    setBusy(true); setFormError(''); setPreview([]); setConfirmDuplicate(false)
    try {
      const XLSX = await import('xlsx'), book = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const source = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { defval: '' })
      setPreview(parseProductionRows(source, data.inventory)); setSource(source.filter(row => Object.values(row).some(value => String(value ?? '').trim())))
    } catch (e) { setFormError(e.message) }
    finally { setBusy(false) }
  }
  const movementLines = modal?.type === 'ship' ? lots.filter(l => l.guatemala > 0).map(l => ({ ...l, available: l.guatemala })) : modal?.type === 'receive' ? pendingShipment(data.state, modal.shipment).filter(l => l.pending > 0).map(l => ({ ...lots.find(lot => lot.id === l.lotId), available: l.pending })) : []
  const submitMovement = () => save({ action: modal.type, reference, date, shipmentId: modal.shipment?.id, lines: movementLines.filter(l => Number(quantities[l.id]) > 0).map(l => ({ lotId: l.id, quantity: quantities[l.id] })) })
  const audit = data ? [
    ...data.state.batches.map(e => ({ ...e, kind: '生产登记', qty: e.rows.reduce((s, r) => s + r.quantity, 0) })),
    ...data.state.shipments.map(e => ({ ...e, kind: '危地马拉发货', qty: e.lines.reduce((s, r) => s + r.quantity, 0) })),
    ...data.state.receipts.map(e => ({ ...e, kind: '迈阿密收货入库', qty: e.lines.reduce((s, r) => s + r.quantity, 0) })),
    ...(data.state.mappingHistory || []).map(e => ({ ...e, kind: '库存对应', reference: `${JSON.parse(e.sku).join(' / ')} → ${e.target.style} / ${e.target.color} / ${e.target.size}`, qty: null })),
    ...data.state.adjustments.map(e => ({ ...e, kind: e.shipmentId ? '在途报损' : '危地马拉调整', qty: e.quantity })),
  ].sort((a, b) => b.at.localeCompare(a.at)) : []
  return <div className="space-y-6 pb-8">
    {demo && <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">本地演示 · 数据只在当前页面中操作，刷新后重置，不连接或修改正式库存。示例 M 码：收到100、售出20、退货入库5，当前85条。</div>}
    <div className="flex flex-wrap items-end justify-between gap-4"><div><div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-emerald-700"><Boxes className="h-4 w-4" /> Production & Locations</div><h2 className="text-2xl font-semibold text-slate-900">生产与全球库存</h2><p className="mt-2 text-sm text-slate-500">从确定生产数量，到每一批货的去向。迈阿密当前数量与现有库存同步。</p></div><div className="flex flex-wrap gap-2"><button className="btn-secondary" disabled={busy || !data?.inventory.length} onClick={download}><Download className="h-4 w-4" />Excel 模板</button><button className="btn-secondary" disabled={!data || busy} onClick={() => open('ship')}><Truck className="h-4 w-4" />危地马拉发货</button><button className="btn-primary" disabled={!data || busy} onClick={() => open('import')}><Plus className="h-4 w-4" />登记生产</button></div></div>
    {error && <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">{error}<button className="ml-4 underline" onClick={load}>重新加载</button></div>}
    {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    {data?.warnings?.map(warning => <p role="alert" key={warning} className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">{warning}</p>)}
    {!data ? <div className="rounded-2xl border bg-white p-12 text-center text-slate-500">{error ? '请确认本地 API 与数据库配置后重试。' : '正在读取库存…'}</div> : <>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-6">{[
        ['累计生产', totals.produced || 0, '确定好的生产条数'], ['危地马拉剩余', totals.guatemala || 0, '扣除发货，计入调整'], ['运输途中', totals.transit || 0, '已发出，尚未收货'], ['迈阿密累计收到', totals.received || 0, '确认收货的历史数量'], ['迈阿密当前库存', totals.miami, '含销售、退货等变动'], ['当前总库存', totals.total, '危地马拉＋在途＋迈阿密'],
      ].map(([label, value, note], i) => <div key={label} className={`rounded-2xl border p-4 ${i === 5 ? 'border-emerald-800 bg-emerald-900 text-white' : 'border-slate-200 bg-white text-slate-900'}`}><p className={`text-xs ${i === 5 ? 'text-emerald-100' : 'text-slate-500'}`}>{label}</p><p className="my-3 text-3xl font-semibold tabular-nums">{fmt(value)}{totals.unmapped > 0 && i >= 4 && <span className="ml-1 text-xs">已对应部分</span>}</p><p className={`text-[11px] ${i === 5 ? 'text-emerald-100' : 'text-slate-400'}`}>{note}</p></div>)}</div>
      <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs leading-6 text-slate-500">迈阿密数量读取 Stock Management 的对应 SKU，包含历史库存及已入账的退货。总览只汇总本系统已登记生产的款式。{totals.unmapped > 0 && <span className="ml-1 font-semibold text-amber-700">有 {totals.unmapped} 个 SKU 待对应，总库存尚不完整。</span>}<Link className="ml-2 text-emerald-700 underline" to="/stock">查看现有库存</Link></div>
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex gap-1 rounded-xl bg-slate-100 p-1">{[['overview', '款式总览'], ['shipments', '发货与收货'], ['batches', '生产批次'], ['audit', '操作记录']].map(([id, label]) => <button key={id} className={`rounded-lg px-3 py-2 text-sm ${tab === id ? 'bg-white font-semibold text-slate-900 shadow-sm' : 'text-slate-500'}`} onClick={() => setTab(id)}>{label}</button>)}</div><button className="btn-secondary" disabled={busy} onClick={() => demo ? setNotice('演示模式：刷新页面可恢复示例数据。') : load()}><RefreshCw className="h-4 w-4" />刷新</button></div>
      {tab === 'overview' && <><label className="relative block max-w-md"><Search className="absolute left-3 top-3 h-4 w-4 text-slate-400" /><input aria-label="搜索生产库存" className={`${input} pl-9`} placeholder="搜索款式、颜色、尺码" value={query} onChange={e => setQuery(e.target.value)} /></label><Table headers={['款式 / 颜色 / 尺码', '累计生产', '危地马拉', '在途', '累计发往迈阿密', '迈阿密累计收到', '迈阿密当前', '当前总库存', '对应 / 明细']} empty={!rows.length}>{rows.map(row => <tr key={row.key} className="hover:bg-slate-50"><td className={`${cell} font-medium`}>{row.style} / {row.color} / {row.size}</td>{['produced', 'guatemala', 'transit', 'sent', 'received', 'miami', 'total'].map(key => <td key={key} className={`${cell} tabular-nums ${key === 'total' ? 'font-semibold text-emerald-800' : ''}`}>{fmt(row[key])}</td>)}<td className={cell}><button className={`${row.target ? 'text-slate-500' : 'text-amber-700'} underline`} onClick={() => open('map', { row })}>{row.target ? '已对应' : row.mappingConflict ? '对应冲突' : '设置对应'}</button><button className="ml-4 font-medium text-emerald-700" onClick={() => open('detail', { row })}>查看明细 →</button></td></tr>)}</Table></>}
      {tab === 'shipments' && <Table headers={['发货单 / 日期', '箱内明细数', '发出条数', '已收货', '在途报损', '待收货', '操作']} empty={!data.state.shipments.length}>{[...data.state.shipments].reverse().map(shipment => {
        const lines = pendingShipment(data.state, shipment), sum = key => lines.reduce((s, l) => s + l[key], 0)
        return <tr key={shipment.id}><td className={cell}><p className="font-medium">{shipment.reference}</p><p className="mt-1 text-xs text-slate-400">{shipment.date}</p></td><td className={cell}>{lines.length}</td>{['quantity', 'received', 'lost', 'pending'].map(key => <td key={key} className={cell}>{fmt(sum(key))}</td>)}<td className={cell}><button className="mr-4 text-slate-600 underline" onClick={() => open('shipment-detail', { shipment })}>查看明细</button><button disabled={!sum('pending')} onClick={() => open('receive', { shipment })} className="text-emerald-700 disabled:text-slate-400"><PackageCheck className="mr-1 inline h-4 w-4" />{sum('pending') ? '确认迈阿密收货' : '已完成'}</button></td></tr>
      })}</Table>}
      {tab === 'batches' && <Table headers={['生产批次', '日期', '条数', '箱数 / 未装箱明细', '登记人', '查看']} empty={!data.state.batches.length}>{[...data.state.batches].reverse().map(batch => <tr key={batch.id}><td className={`${cell} font-medium`}>{batch.reference}</td><td className={cell}>{batch.date}</td><td className={cell}>{fmt(batch.rows.reduce((s, r) => s + r.quantity, 0))}</td><td className={cell}>{new Set(batch.rows.filter(r => r.packed).map(r => r.carton)).size} 箱 / {batch.rows.filter(r => !r.packed).length} 条明细</td><td className={cell}>{batch.by}</td><td className={cell}><button className="text-emerald-700" onClick={() => open('batch', { batch })}>装箱与剩余 →</button></td></tr>)}</Table>}
      {tab === 'audit' && <Table headers={['操作时间', '业务日期', '操作', '单号 / 原因', '条数', '操作人']} empty={!audit.length}>{audit.map(event => <tr key={event.id}><td className={cell}>{new Date(event.at).toLocaleString()}</td><td className={cell}>{event.date}</td><td className={cell}>{event.kind}</td><td className={cell}><p>{event.reference || event.reason}</p>{event.inventoryReference && <p className="mt-1 text-xs text-slate-400">库存流水：{event.inventoryReference}</p>}</td><td className={cell}>{event.qty == null ? '—' : fmt(event.qty)}</td><td className={cell}>{event.by}</td></tr>)}</Table>}
    </>}
    {modal && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-3 sm:p-6"><div role="dialog" aria-modal="true" aria-label={{ import: '登记生产', ship: '危地马拉发货', receive: '确认迈阿密收货', detail: '库存地点与装箱明细', batch: '生产批次明细', 'shipment-detail': '发货收货明细', map: '对应现有库存', adjust: '宏观调整' }[modal.type]} className="max-h-[90vh] w-full max-w-5xl overflow-y-auto rounded-2xl bg-white p-5 sm:p-7"><div className="mb-5 flex items-center justify-between"><h3 className="text-xl font-semibold">{{ import: '登记生产', ship: '危地马拉 → 迈阿密', receive: `收货 · ${modal.shipment?.reference || ''}`, detail: `${modal.row?.style} / ${modal.row?.color} / ${modal.row?.size}`, batch: modal.batch?.reference, 'shipment-detail': modal.shipment?.reference, map: '对应现有库存', adjust: modal.shipmentId ? '在途报损' : '危地马拉数量调整' }[modal.type]}</h3><button disabled={busy} aria-label="关闭窗口" onClick={() => setModal(null)}><X className="h-5 w-5" /></button></div>
      {['import', 'ship', 'receive'].includes(modal.type) && <div className="mb-5 grid gap-3 sm:grid-cols-2"><label className="text-sm">{modal.type === 'import' ? '生产批次单号' : modal.type === 'ship' ? '发货单号' : '本次收货单号'}<input className={`${input} mt-1`} maxLength={100} value={reference} onChange={e => setReference(e.target.value)} /></label><label className="text-sm">业务日期<input className={`${input} mt-1`} type="date" value={date} onChange={e => setDate(e.target.value)} /></label></div>}
      {modal.type === 'import' && <div className="space-y-4"><p className="text-sm leading-6 text-slate-500">模板已包含现有库存目录：先下拉选择款式，再选对应颜色和尺码，上传后自动对应。整箱填箱数和每箱条数；混箱同箱号分尺码填条数。新款或新颜色请先在现有库存建立，再下载模板。</p><div className="flex gap-2"><button className="btn-secondary" disabled={busy} onClick={download}><Download className="h-4 w-4" />下载模板</button><label className="btn-secondary cursor-pointer"><Upload className="h-4 w-4" />上传 Excel<input aria-label="上传生产Excel" className="sr-only" type="file" accept=".xlsx,.xls,.csv" disabled={busy} onChange={e => { upload(e.target.files?.[0]); e.target.value = '' }} /></label></div>{!preview.length && <><p className="text-xs text-slate-500">也可以直接填写：</p><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{Object.keys(blankRow()).map(key => <th key={key} className="p-1 text-left font-medium">{key}</th>)}</tr></thead><tbody>{source.map((row, index) => <tr key={index}>{Object.keys(blankRow()).map(key => <td key={key} className="min-w-24 p-1"><input aria-label={`第${index + 1}行${key}`} className={input} value={row[key] ?? ''} onChange={e => setSource(source.map((r, i) => i === index ? { ...r, [key]: e.target.value } : r))} /></td>)}</tr>)}</tbody></table></div><div className="flex gap-2"><button className="btn-secondary" onClick={() => setSource([...source, blankRow()])}>添加一行</button><button className="btn-secondary" onClick={() => { try { setPreview(parseProductionRows(source, data.inventory)); setFormError('') } catch (e) { setFormError(e.message) } }}>预览数量</button></div></>}{!!preview.length && <><div className="rounded-xl bg-emerald-50 p-4 text-sm text-emerald-900">共 {fmt(preview.reduce((s, r) => s + r.quantity, 0))} 条 · {new Set(preview.filter(r => r.packed).map(r => r.carton)).size} 箱 · {preview.length} 条箱内明细</div><Table headers={['箱号', '款式', '颜色', '尺码', '条数']}>{preview.map((r, i) => <tr key={i}>{['carton', 'style', 'color', 'size', 'quantity'].map(k => <td key={k} className={cell}>{r[k]}</td>)}</tr>)}</Table>{data.state.batches.some(b => b.fingerprint === productionFingerprint(preview)) && <label className="flex items-center gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-900"><input type="checkbox" checked={confirmDuplicate} onChange={e => setConfirmDuplicate(e.target.checked)} />明细与已登记批次相同。我已核对，确认这是另外一批新生产的货。</label>}<div className="flex gap-2"><button disabled={busy} className="btn-secondary" onClick={() => setPreview([])}>重新填写</button><button className="btn-primary" disabled={busy || !reference.trim()} onClick={() => save({ action: 'import', reference, date, rows: source, confirmDuplicate })}>确认登记 {fmt(preview.reduce((s, r) => s + r.quantity, 0))} 条</button></div></>}</div>}
      {['ship', 'receive'].includes(modal.type) && <div className="space-y-4"><p className="text-sm text-slate-500">{modal.type === 'ship' ? '发货后从危地马拉转为在途，不增加迈阿密库存。支持整箱选择或按尺码拆分数量。' : '按实际收到数量填写，确认后同时减少在途并增加现有库存。未收到的数量继续保留在途。'}</p><Table headers={['批次 / 箱号', '款式 / 颜色 / 尺码', modal.type === 'ship' ? '可发条数' : '待收条数', '本次数量', '操作']} empty={!movementLines.length}>{movementLines.map(lot => <tr key={lot.id}><td className={cell}>{lot.batch} / {lot.carton}</td><td className={cell}>{lot.style} / {lot.color} / {lot.size}</td><td className={cell}>{lot.available}</td><td className={cell}><input aria-label={`${lot.carton} ${lot.size}本次数量`} className={`${input} max-w-28`} type="number" min="0" max={lot.available} step="1" value={quantities[lot.id] ?? ''} onChange={e => setQuantities({ ...quantities, [lot.id]: e.target.value })} /></td><td className={cell}><button className="text-emerald-700" onClick={() => setQuantities({ ...quantities, ...Object.fromEntries(movementLines.filter(l => l.batch === lot.batch && l.carton === lot.carton).map(l => [l.id, l.available])) })}>整箱{modal.type === 'ship' ? '发出' : '收货'}</button>{modal.type === 'receive' && <button className="ml-3 text-amber-700" onClick={() => open('adjust', { lot, shipmentId: modal.shipment.id })}>报损</button>}</td></tr>)}</Table><div className="flex flex-wrap items-center justify-between gap-3"><button className="btn-secondary" onClick={() => setQuantities(Object.fromEntries(movementLines.map(l => [l.id, l.available])))}>全部填满</button><span className="text-sm">本次共 {fmt(movementLines.reduce((s, l) => s + (Number(quantities[l.id]) || 0), 0))} 条</span><button className="btn-primary" disabled={busy || !reference.trim() || !movementLines.some(l => Number(quantities[l.id]) > 0)} onClick={submitMovement}>{busy ? '正在保存…' : modal.type === 'ship' ? '确认发货' : '确认收货并加入现有库存'}</button></div></div>}
      {modal.type === 'shipment-detail' && <div className="space-y-4"><Table headers={['批次 / 箱号', '款式 / 颜色 / 尺码', '发出', '收到', '报损', '在途']}>{pendingShipment(data.state, modal.shipment).map(line => {
        const lot = lots.find(l => l.id === line.lotId)
        return <tr key={line.lotId}><td className={cell}>{lot.batch} / {lot.carton}</td><td className={cell}>{lot.style} / {lot.color} / {lot.size}</td>{['quantity', 'received', 'lost', 'pending'].map(key => <td key={key} className={cell}>{fmt(line[key])}</td>)}</tr>
      })}</Table><h4 className="font-semibold">收货记录</h4><Table headers={['收货单 / 日期', '款式 / 颜色 / 尺码', '本次收到', '加入现有库存SKU', '收货人']} empty={!data.state.receipts.some(r => r.shipmentId === modal.shipment.id)}>{data.state.receipts.filter(r => r.shipmentId === modal.shipment.id).flatMap(receipt => receipt.lines.map(line => {
        const lot = lots.find(l => l.id === line.lotId)
        return <tr key={receipt.id + line.lotId}><td className={cell}>{receipt.reference} / {receipt.date}</td><td className={cell}>{lot.style} / {lot.color} / {lot.size}</td><td className={cell}>{line.quantity}</td><td className={cell}>{line.target ? [line.target.style, line.target.color, line.target.size].join(' / ') : '演示记录'}</td><td className={cell}>{receipt.by}</td></tr>
      }))}</Table></div>}
      {modal.type === 'map' && <div className="space-y-4"><p className="text-sm">生产款式：{modal.row.style} / {modal.row.color} / {modal.row.size}</p><p className="text-sm text-slate-500">选择现有库存中的对应SKU。收货会加到这一行；总览也读取这一行的当前库存。尚未建立的SKU请先到 Stock Management 添加。</p><label className="block text-sm">对应库存SKU<select aria-label="对应库存SKU" className={`${input} mt-2`} value={targetId} onChange={e => setTargetId(e.target.value)}><option value="">请选择款式 / 颜色 / 尺码</option>{data.inventory.map(stock => <option key={stock.id} value={stock.id}>{stock.style} / {stock.color} / {stock.size}（当前 {stock.quantity}）</option>)}</select></label><button disabled={busy || !targetId} className="btn-primary" onClick={() => save({ action: 'map', sku: modal.row.key, targetId })}>保存对应关系</button></div>}
      {['detail', 'batch'].includes(modal.type) && <div className="space-y-4">{modal.row && <div className="flex flex-wrap gap-6 rounded-xl bg-slate-50 p-4 text-sm"><span><MapPin className="mr-1 inline h-4 w-4" />危地马拉 {fmt(modal.row.guatemala)}</span><span>在途 {fmt(modal.row.transit)}</span><span>迈阿密当前 {fmt(modal.row.miami)}</span><span className="font-semibold text-emerald-800">总库存 {fmt(modal.row.total)}</span></div>}<p className="text-xs text-slate-500">箱号按生产批次区分。迈阿密销售、退货后的当前库存按SKU显示，不能据此推断原箱剩余。</p><Table headers={['批次', '箱号', '款式 / 颜色 / 尺码', '生产条数', '当地调整', '累计发出', '危地马拉剩余', '操作']}>{lots.filter(l => modal.row ? productionSku(l) === modal.row.key : l.batch === modal.batch.reference).map(lot => <tr key={lot.id}><td className={cell}>{lot.batch}</td><td className={cell}>{lot.carton}</td><td className={cell}>{lot.style} / {lot.color} / {lot.size}</td><td className={cell}>{lot.quantity}</td><td className={cell}>{lot.adjustment}</td><td className={cell}>{lot.sent}</td><td className={cell}>{lot.guatemala}</td><td className={cell}><button className="text-emerald-700" onClick={() => open('adjust', { lot })}>调整</button></td></tr>)}</Table></div>}
      {modal.type === 'adjust' && <div className="space-y-4"><p className="text-sm">{modal.lot.batch} / {modal.lot.carton} · {modal.lot.style} / {modal.lot.color} / {modal.lot.size}</p><p className="text-sm text-slate-500">{modal.shipmentId ? '填写负数登记运输损耗，不加入迈阿密库存。未确认的缺货请继续保留在途。' : `危地马拉当前 ${modal.lot.guatemala} 条。填正数增加、负数减少；不改变累计生产数量，保留调整记录。迈阿密调整请在现有库存中操作。`}</p><label className="block text-sm">调整条数<input aria-label="调整条数" type="number" step="1" className={`${input} mt-1`} value={quantities.adjust ?? ''} onChange={e => setQuantities({ adjust: e.target.value })} /></label><label className="block text-sm">调整原因<textarea aria-label="调整原因" maxLength={500} className={`${input} mt-1`} value={reason} onChange={e => setReason(e.target.value)} /></label><button className="btn-primary" disabled={busy || !reason.trim() || !Number(quantities.adjust)} onClick={() => save({ action: 'adjust', lotId: modal.lot.id, shipmentId: modal.shipmentId, quantity: quantities.adjust, reason })}>确认调整</button></div>}
      {formError && <p role="alert" className="mt-4 rounded-xl bg-red-50 p-3 text-sm text-red-700">{formError}</p>}
    </div></div>}
  </div>
}
