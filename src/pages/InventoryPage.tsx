import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { AlertTriangle, Boxes, Check, Plus, Search, Truck, X } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { statusLabel } from '../lib/statusAr';

interface Item { id: number; sku: string; name_ar: string; uom: string; total_qty: number; reorder_level: number; avg_cost: number }
interface LowItem { id: number; sku: string; name_ar: string; uom: string; total_qty: number; reorder_level: number; avg_cost: number; suggested_qty: number }
interface PurchaseRequest {
  id: number; po_number: string; supplier_name: string; warehouse_name_ar: string;
  total_amount: number; status: string; created_by: number | null;
  requested_by_name: string | null; approved_by_name: string | null;
  rejection_reason: string | null; lines_count: number; received_value: number;
  last_invoice_number: string | null; last_expense_voucher: string | null; last_expense_status: string | null;
  created_at: string; notes: string;
}
interface Overview {
  warehouses: Array<{ id: number; name_ar: string }>;
  items: Item[];
  balances: Array<{ id: number; warehouse_name_ar: string; item_name_ar: string; quantity: number; uom: string; avg_cost: number }>;
  suppliers: Array<{ id: number; code: string; name: string; balance: number }>;
  lowStock: LowItem[]; lowStockCount: number; pendingPurchaseCount: number;
  containers: Array<{ id: number; name_ar: string; currency: string }>;
}
interface DetailLine {
  id: number; item_id: number; item_name_ar: string; uom: string;
  quantity: number; received_qty: number; unit_cost: number; line_total: number;
}
interface Detail {
  request: PurchaseRequest; lines: DetailLine[];
  invoices: Array<{ id: number; invoice_number: string; total_amount: number; expense_voucher: string | null; expense_status: string | null }>;
}
interface DraftLine { itemId: number; quantity: string; unitCost: string }

const STATUS_TONE: Record<string, string> = {
  REQUESTED: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  APPROVED: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
  REJECTED: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
  CANCELLED: 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  PARTIAL_RECEIVED: 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200',
  RECEIVED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
};

export const InventoryPage: React.FC<{
  lang: Lang; property: HotelProperty | null; refreshSignal: number; user?: UserSession | null;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = new Set(user?.permissions || []);
  const canOperate = perms.has('inventory.operate');
  const canApprove = perms.has('inventory.approve_purchase');
  const [data, setData] = useState<Overview | null>(null);
  const [msg, setMsg] = useState('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [whId, setWhId] = useState(0);
  const [itemId, setItemId] = useState(0);
  const [movType, setMovType] = useState('RECEIPT');
  const [qty, setQty] = useState('5');
  const [cost, setCost] = useState('');
  const [movSupId, setMovSupId] = useState<number | ''>('');
  const [itemSearch, setItemSearch] = useState('');
  const [reorderItem, setReorderItem] = useState<Item | null>(null);
  const [reorderValue, setReorderValue] = useState('');
  const [requests, setRequests] = useState<PurchaseRequest[]>([]);
  const [reqTotal, setReqTotal] = useState(0);
  const [reqSearch, setReqSearch] = useState('');
  const [reqStatus, setReqStatus] = useState('');
  const [reqPage, setReqPage] = useState(1);
  const reqPerPage = 8;
  const [requestOpen, setRequestOpen] = useState(false);
  const [poSupId, setPoSupId] = useState<number | ''>('');
  const [poSupplierName, setPoSupplierName] = useState('');
  const [poWhId, setPoWhId] = useState(0);
  const [poNotes, setPoNotes] = useState('');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [receiveQty, setReceiveQty] = useState<Record<number, string>>({});
  const [receiveContainer, setReceiveContainer] = useState<number | ''>('');
  const [noReceiptReason, setNoReceiptReason] = useState('');

  const loadRequests = useCallback(async (page = reqPage) => {
    const qs = new URLSearchParams({ page: String(page), pageSize: String(reqPerPage) });
    if (reqSearch.trim()) qs.set('search', reqSearch.trim());
    if (reqStatus) qs.set('status', reqStatus);
    const res = await apiFetch<{ requests: PurchaseRequest[]; total: number }>(`/api/inventory/purchase-requests?${qs.toString()}`);
    setRequests(res.requests);
    setReqTotal(res.total);
  }, [reqPage, reqSearch, reqStatus]);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const res = await apiFetch<Overview>('/api/inventory/overview');
      setData(res);
      if (res.warehouses[0]) { setWhId((v) => v || res.warehouses[0].id); setPoWhId((v) => v || res.warehouses[0].id); }
      if (res.items[0]) setItemId((v) => v || res.items[0].id);
      if (res.suppliers[0]) setPoSupId((v) => (v === '' ? res.suppliers[0].id : v));
      await loadRequests();
    } catch (e) { setLoadError(errMessage(e)); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const t = setTimeout(() => { void loadRequests().catch((e) => setMsg(errMessage(e))); }, 250);
    return () => clearTimeout(t);
  }, [loadRequests]);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg('');
    try { setMsg(await fn()); await load(); }
    catch (err) { setMsg(errMessage(err)); }
    finally { setBusy(false); }
  };

  const submitMovement = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await apiFetch('/api/inventory/movements', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          warehouseId: whId, itemId, movementType: movType, quantity: Number(qty),
          unitCost: cost ? Number(cost) : undefined,
          supplierId: movSupId === '' ? undefined : movSupId
        })
      });
      return ar ? 'تم تسجيل الحركة المخزنية وتحديث الرصيد' : 'Movement recorded';
    });
  };

  const openRequest = (prefill?: LowItem[]) => {
    setDraftLines(prefill && prefill.length > 0
      ? prefill.map((l) => ({ itemId: l.id, quantity: String(l.suggested_qty || 1), unitCost: String(l.avg_cost || '') }))
      : [{ itemId: data?.items[0]?.id || 0, quantity: '10', unitCost: '' }]);
    setRequestOpen(true);
  };
  const draftTotal = draftLines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unitCost) || 0), 0);

  const submitRequest = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await apiFetch<{ poNumber: string }>('/api/inventory/purchase-requests', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          supplierId: poSupId === '' ? undefined : poSupId,
          supplierName: poSupId === '' ? poSupplierName : undefined,
          warehouseId: poWhId, notes: poNotes,
          lines: draftLines.map((l) => ({ itemId: l.itemId, quantity: Number(l.quantity), unitCost: Number(l.unitCost || 0) }))
        })
      });
      setRequestOpen(false);
      return ar ? `تم إنشاء طلب الشراء ${r.poNumber} — بانتظار اعتماد شخص آخر` : `Purchase request ${r.poNumber} created`;
    });
  };

  const openDetail = async (id: number) => {
    setMsg(''); setRejectReason(''); setNoReceiptReason(''); setReceiveContainer('');
    try {
      const d = await apiFetch<Detail>(`/api/inventory/purchase-requests/${id}`);
      setDetail(d);
      const init: Record<number, string> = {};
      for (const l of d.lines) init[l.id] = String(Math.max(0, Number(l.quantity) - Number(l.received_qty || 0)));
      setReceiveQty(init);
    } catch (err) { setMsg(errMessage(err)); }
  };

  const decide = (decision: 'APPROVE' | 'REJECT') => {
    if (!detail) return;
    void run(async () => {
      const r = await apiFetch<{ status: string }>(`/api/inventory/purchase-requests/${detail.request.id}/decide`, {
        method: 'POST', idempotent: true, body: JSON.stringify({ decision, reason: rejectReason })
      });
      setDetail(null);
      return ar
        ? (r.status === 'APPROVED' ? 'تم اعتماد طلب الشراء — يمكن الاستلام الآن' : 'تم رفض طلب الشراء وإبلاغ الطالب بالسبب')
        : `Request ${r.status}`;
    });
  };

  const cancelRequest = () => {
    if (!detail) return;
    void run(async () => {
      await apiFetch(`/api/inventory/purchase-requests/${detail.request.id}/cancel`, {
        method: 'POST', idempotent: true, body: JSON.stringify({ reason: rejectReason })
      });
      setDetail(null);
      return ar ? 'تم إلغاء طلب الشراء' : 'Request cancelled';
    });
  };

  const receive = () => {
    if (!detail) return;
    const lines = detail.lines
      .map((l) => ({ lineId: l.id, quantity: Number(receiveQty[l.id] || 0) }))
      .filter((l) => l.quantity > 0);
    void run(async () => {
      const r = await apiFetch<{ status: string; invoiceNumber: string; expenseVoucher: string | null; totalReceived: number }>(
        `/api/inventory/purchase-requests/${detail.request.id}/receive`,
        {
          method: 'POST', idempotent: true,
          body: JSON.stringify({
            lines,
            containerId: receiveContainer === '' ? undefined : receiveContainer,
            noReceiptReason: receiveContainer === '' ? undefined : noReceiptReason
          })
        }
      );
      setDetail(null);
      return ar
        ? `تم الاستلام (${statusLabel(r.status, true)}) — فاتورة ${r.invoiceNumber} بقيمة ${fmtMoney(r.totalReceived, cur)}${r.expenseVoucher ? ` — سند صرف مرتبط ${r.expenseVoucher} بانتظار الاعتماد` : ' — المبلغ مستحق للمورد'}`
        : `Received — invoice ${r.invoiceNumber}`;
    });
  };

  const saveReorder = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reorderItem) return;
    void run(async () => {
      const r = await apiFetch<{ low: boolean; totalQty: number }>(`/api/inventory/items/${reorderItem.id}/reorder`, {
        method: 'PATCH', idempotent: true, body: JSON.stringify({ reorderLevel: Number(reorderValue) })
      });
      setReorderItem(null);
      return ar
        ? `تم حفظ حد إعادة الطلب${r.low ? ` — الصنف ناقص الآن (الرصيد ${r.totalQty}) وتم إرسال تنبيه` : ''}`
        : 'Reorder level saved';
    });
  };

  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    const all = data?.items || [];
    return q ? all.filter((it) => it.name_ar.toLowerCase().includes(q) || it.sku.toLowerCase().includes(q)) : all;
  }, [data, itemSearch]);

  const perPage = useViewportPerPage(8, 8, 6);
  const itemsPager = usePagination(filteredItems.length, perPage, itemSearch);
  const balPager = usePagination(data?.balances.length || 0, perPage, data?.balances.length || 0);
  const lowPager = usePagination(data?.lowStock.length || 0, perPage, data?.lowStock.length || 0);
  const reqTotalPages = Math.max(1, Math.ceil(reqTotal / reqPerPage));

  if (!data && loadError) return (
    <div className="p-4 text-xs space-y-2">
      <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold">
        {ar ? 'تعذّر تحميل المخازن — ' : 'Could not load inventory — '}{loadError}
      </div>
      <button onClick={() => void load()} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold">{ar ? 'إعادة المحاولة' : 'Retry'}</button>
    </div>
  );
  if (!data) return <div className="p-4 text-xs text-slate-500">{ar ? 'جارٍ تحميل المخازن…' : 'Loading inventory…'}</div>;

  const inputCls = 'px-2 py-1.5 rounded border bg-white dark:bg-slate-800 w-full';
  const modalCls = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3';
  const cardCls = 'w-full max-w-2xl max-h-[92vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-2xl border shadow-2xl p-4 space-y-3 text-xs';
  const canReceive = detail && (detail.request.status === 'APPROVED' || detail.request.status === 'PARTIAL_RECEIVED') && canOperate;

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center gap-2">
        <Boxes className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{ar ? 'المخازن والمشتريات والموردون' : 'Inventory & Procurement'}</h2>
        <HelpTip text={HELP.inventory} />
        {data.lowStockCount > 0 && (
          <span className="px-2 py-0.5 rounded-full bg-rose-600 text-white text-[11px] font-extrabold flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5" />{ar ? `${data.lowStockCount} صنف ناقص` : `${data.lowStockCount} low`}
          </span>
        )}
        {data.pendingPurchaseCount > 0 && (
          <span className="px-2 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[11px] font-extrabold">
            {ar ? `${data.pendingPurchaseCount} طلب شراء بانتظار الاعتماد` : `${data.pendingPurchaseCount} pending`}
          </span>
        )}
        {canOperate && (
          <button onClick={() => openRequest()} className="ms-auto px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold flex items-center gap-1">
            <Truck className="w-4 h-4" /> {ar ? 'طلب شراء جديد' : 'New purchase request'}
          </button>
        )}
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-100 text-xs font-semibold">{msg}</div>}

      <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto shrink-0">
        <div className="p-3 border-b font-bold text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-500" />
          {ar ? 'أصناف وصلت لحد إعادة الطلب أو أقل' : 'Low-stock items'}
          {canOperate && data.lowStock.length > 0 && (
            <button onClick={() => openRequest(data.lowStock)} className="ms-auto px-2.5 py-1 rounded bg-rose-600 text-white text-[11px] font-extrabold">
              {ar ? 'طلب شراء لكل الناقص' : 'Request all low items'}
            </button>
          )}
        </div>
        {data.lowStock.length === 0 ? (
          <div className="p-3 text-xs text-emerald-600 font-bold">{ar ? 'لا يوجد نقص — كل الأصناف فوق حد إعادة الطلب ✓' : 'No low stock ✓'}</div>
        ) : (
          <>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800"><tr>
                <th className="p-2 text-start">{ar ? 'الصنف' : 'Item'}</th>
                <th className="p-2 text-end">{ar ? 'الرصيد' : 'Qty'}</th>
                <th className="p-2 text-end">{ar ? 'حد الطلب' : 'Reorder level'}</th>
                <th className="p-2 text-end">{ar ? 'المقترح شراؤه' : 'Suggested'}</th>
                <th className="p-2 text-start">{ar ? 'إجراء' : 'Action'}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {paginate(data.lowStock, lowPager.page, perPage).map((l) => (
                  <tr key={l.id} className="bg-rose-50/60 dark:bg-rose-950/20">
                    <td className="p-2 font-semibold">{l.name_ar} <span className="text-slate-400 font-mono">{l.sku}</span></td>
                    <td className="p-2 text-end font-extrabold text-rose-600">{l.total_qty} {l.uom}</td>
                    <td className="p-2 text-end">{l.reorder_level}</td>
                    <td className="p-2 text-end font-bold">{l.suggested_qty} {l.uom}</td>
                    <td className="p-2">{canOperate && (
                      <button onClick={() => openRequest([l])} className="px-2 py-1 rounded bg-amber-500 text-slate-950 text-[11px] font-extrabold">
                        {ar ? 'طلب شراء' : 'Request'}
                      </button>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="p-2 border-t border-slate-200 dark:border-slate-800">
              <Pagination page={lowPager.page} totalPages={lowPager.totalPages} onPage={lowPager.setPage} total={data.lowStock.length} perPage={perPage} lang={lang} />
            </div>
          </>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-h-0">
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto flex flex-col">
          <div className="p-3 border-b font-bold text-xs flex items-center gap-2">
            {ar ? 'الأصناف وحد إعادة الطلب' : 'Items & reorder level'}
            <span className="ms-auto relative">
              <Search className="w-3.5 h-3.5 absolute top-2 start-2 text-slate-400" />
              <input value={itemSearch} onChange={(e) => setItemSearch(e.target.value)}
                placeholder={ar ? 'ابحث بالاسم أو الكود…' : 'Search…'}
                className="ps-7 pe-2 py-1.5 rounded border bg-white dark:bg-slate-800 text-xs w-44" />
            </span>
          </div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800"><tr>
              <th className="p-2 text-start">{ar ? 'الصنف' : 'Item'}</th>
              <th className="p-2 text-end">{ar ? 'الرصيد' : 'Qty'}</th>
              <th className="p-2 text-end">{ar ? 'حد الطلب' : 'Level'}</th>
              <th className="p-2 text-end">{ar ? 'متوسط التكلفة' : 'Avg cost'}</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {paginate(filteredItems, itemsPager.page, perPage).map((it) => {
                const low = Number(it.reorder_level) > 0 && Number(it.total_qty) <= Number(it.reorder_level);
                return (
                  <tr key={it.id}>
                    <td className="p-2 font-semibold">{it.name_ar} {low && <span className="text-rose-600 font-extrabold">⚠</span>}</td>
                    <td className={`p-2 text-end font-bold ${low ? 'text-rose-600' : ''}`}>{it.total_qty} {it.uom}</td>
                    <td className="p-2 text-end">
                      {canOperate ? (
                        <button onClick={() => { setReorderItem(it); setReorderValue(String(it.reorder_level)); }}
                          className="px-2 py-0.5 rounded border font-bold hover:border-amber-400"
                          title={ar ? 'تعديل حد إعادة الطلب' : 'Edit reorder level'}>{it.reorder_level} ✎</button>
                      ) : it.reorder_level}
                    </td>
                    <td className="p-2 text-end font-mono">{fmtMoney(it.avg_cost, cur)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800 mt-auto">
            <Pagination page={itemsPager.page} totalPages={itemsPager.totalPages} onPage={itemsPager.setPage} total={filteredItems.length} perPage={perPage} lang={lang} />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto flex flex-col">
          <div className="p-3 border-b font-bold text-xs flex flex-wrap items-center gap-2">
            {ar ? 'طلبات الشراء وسجلها' : 'Purchase requests'}
            <span className="ms-auto flex gap-1.5">
              <input value={reqSearch} onChange={(e) => { setReqSearch(e.target.value); setReqPage(1); }}
                placeholder={ar ? 'ابحث برقم الطلب أو المورد…' : 'Search…'}
                className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800 text-xs w-40" />
              <select value={reqStatus} onChange={(e) => { setReqStatus(e.target.value); setReqPage(1); }}
                className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800 text-xs">
                <option value="">{ar ? 'كل الحالات' : 'All'}</option>
                {['REQUESTED', 'APPROVED', 'REJECTED', 'PARTIAL_RECEIVED', 'RECEIVED', 'CANCELLED'].map((s) => (
                  <option key={s} value={s}>{statusLabel(s, ar)}</option>
                ))}
              </select>
            </span>
          </div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800"><tr>
              <th className="p-2 text-start">{ar ? 'الطلب / المورد' : 'Request / supplier'}</th>
              <th className="p-2 text-end">{ar ? 'التقديري' : 'Estimated'}</th>
              <th className="p-2 text-start">{ar ? 'الحالة' : 'Status'}</th>
              <th className="p-2 text-start">{ar ? 'الطالب' : 'Requester'}</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {requests.map((po) => (
                <tr key={po.id} onClick={() => void openDetail(po.id)} className="cursor-pointer hover:bg-amber-50 dark:hover:bg-slate-800">
                  <td className="p-2">
                    <span className="font-mono font-bold">{po.po_number}</span>
                    <span className="block text-slate-500">{po.supplier_name} • {po.lines_count} {ar ? 'صنف' : 'items'}</span>
                  </td>
                  <td className="p-2 text-end font-bold">{fmtMoney(po.total_amount, cur)}</td>
                  <td className="p-2">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${STATUS_TONE[po.status] || 'bg-slate-100'}`}>
                      {statusLabel(po.status, ar)}
                    </span>
                  </td>
                  <td className="p-2">{po.requested_by_name || '—'}</td>
                </tr>
              ))}
              {requests.length === 0 && (
                <tr><td colSpan={4} className="p-3 text-slate-500">{ar ? 'لا توجد طلبات شراء مطابقة' : 'No requests'}</td></tr>
              )}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800 mt-auto">
            <Pagination page={reqPage} totalPages={reqTotalPages} onPage={setReqPage} total={reqTotal} perPage={reqPerPage} lang={lang} />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={submitMovement} className="bg-white dark:bg-slate-900 rounded-xl border p-3.5 space-y-2.5 text-xs">
          <div className="font-bold">{ar ? 'حركة مخزنية (استلام / صرف / هالك / تسوية)' : 'Stock movement'}</div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <select value={whId} onChange={(e) => setWhId(Number(e.target.value))} className={inputCls}>
              {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar}</option>)}
            </select>
            <select value={itemId} onChange={(e) => setItemId(Number(e.target.value))} className={inputCls}>
              {data.items.map((it) => <option key={it.id} value={it.id}>{it.name_ar}</option>)}
            </select>
            <select value={movType} onChange={(e) => setMovType(e.target.value)} className={inputCls}>
              {['RECEIPT', 'ISSUE', 'WASTE', 'ADJUSTMENT', 'RETURN_SUPPLIER'].map((t) => (
                <option key={t} value={t}>{statusLabel(t, ar)}</option>
              ))}
            </select>
            {(movType === 'RECEIPT' || movType === 'RETURN_SUPPLIER') && (
              <select value={movSupId} onChange={(e) => setMovSupId(e.target.value === '' ? '' : Number(e.target.value))} className={inputCls}>
                <option value="">{ar ? 'بدون مورد (آجل عام)' : 'No supplier'}</option>
                {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            <input type="number" step="0.01" value={qty} onChange={(e) => setQty(e.target.value)}
              placeholder={ar ? 'الكمية' : 'Qty'} className={inputCls} required />
            <input type="number" step="0.01" value={cost} onChange={(e) => setCost(e.target.value)}
              placeholder={ar ? 'التكلفة' : 'Cost'} className={inputCls} />
          </div>
          <button disabled={busy || !canOperate} className="px-3.5 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1 disabled:opacity-50">
            <Plus className="w-3.5 h-3.5" /> {ar ? 'تنفيذ الحركة' : 'Post movement'}
          </button>
          <div className="text-slate-500">{ar ? 'الصرف لا ينزّل الرصيد تحت الصفر أبدًا.' : 'Stock never goes below zero.'}</div>
        </form>

        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{ar ? 'أرصدة المخازن الحالية' : 'Stock balances'}</div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800"><tr>
              <th className="p-2 text-start">{ar ? 'المخزن' : 'Warehouse'}</th>
              <th className="p-2 text-start">{ar ? 'الصنف' : 'Item'}</th>
              <th className="p-2 text-end">{ar ? 'الرصيد' : 'Qty'}</th>
              <th className="p-2 text-end">{ar ? 'متوسط التكلفة' : 'Avg cost'}</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {paginate(data.balances, balPager.page, perPage).map((b) => (
                <tr key={b.id}>
                  <td className="p-2">{b.warehouse_name_ar}</td>
                  <td className="p-2 font-semibold">{b.item_name_ar}</td>
                  <td className="p-2 text-end font-bold">{b.quantity} {b.uom}</td>
                  <td className="p-2 text-end font-mono">{fmtMoney(b.avg_cost, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800">
            <Pagination page={balPager.page} totalPages={balPager.totalPages} onPage={balPager.setPage} total={data.balances.length} perPage={perPage} lang={lang} />
          </div>
        </div>
      </div>

      {reorderItem && (
        <div className={modalCls} onClick={() => setReorderItem(null)}>
          <form className={cardCls} onClick={(e) => e.stopPropagation()} onSubmit={saveReorder}>
            <div className="flex items-center justify-between">
              <div className="font-extrabold text-sm">{ar ? `حد إعادة طلب «${reorderItem.name_ar}»` : 'Reorder level'}</div>
              <button type="button" onClick={() => setReorderItem(null)} className="w-7 h-7 rounded-full border flex items-center justify-center"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-slate-600 dark:text-slate-300">
              {ar
                ? `الرصيد الحالي ${reorderItem.total_qty} ${reorderItem.uom}. عند وصوله للحد أو أقل يصل تنبيه واحد فقط حتى يرجع فوق الحد. صفر = إيقاف التنبيه.`
                : `Current stock ${reorderItem.total_qty}. One alert per low episode. 0 disables.`}
            </div>
            <input type="number" step="0.01" min="0" value={reorderValue} onChange={(e) => setReorderValue(e.target.value)} className={inputCls} required autoFocus />
            <button disabled={busy} className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-extrabold disabled:opacity-50">{ar ? 'حفظ الحد' : 'Save'}</button>
          </form>
        </div>
      )}

      {requestOpen && (
        <div className={modalCls} onClick={() => setRequestOpen(false)}>
          <form className={cardCls} onClick={(e) => e.stopPropagation()} onSubmit={submitRequest}>
            <div className="flex items-center justify-between">
              <div className="font-extrabold text-sm flex items-center gap-1.5">
                <Truck className="w-4 h-4 text-amber-500" /> {ar ? 'طلب شراء جديد' : 'New purchase request'}
              </div>
              <button type="button" onClick={() => setRequestOpen(false)} className="w-7 h-7 rounded-full border flex items-center justify-center"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-slate-600 dark:text-slate-300">
              {ar ? 'الطلب يروح لشخص آخر للاعتماد — لا يمكنك اعتماد طلبك بنفسك.' : 'Another person must approve your request.'}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <select value={poSupId} onChange={(e) => setPoSupId(e.target.value === '' ? '' : Number(e.target.value))} className={inputCls}>
                {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                <option value="">{ar ? '— مورد جديد (اكتب اسمه) —' : '— New supplier —'}</option>
              </select>
              <select value={poWhId} onChange={(e) => setPoWhId(Number(e.target.value))} className={inputCls}>
                {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar}</option>)}
              </select>
              {poSupId === '' && (
                <input value={poSupplierName} onChange={(e) => setPoSupplierName(e.target.value)}
                  placeholder={ar ? 'اسم المورد الجديد' : 'New supplier name'} className={inputCls} required />
              )}
              <input value={poNotes} onChange={(e) => setPoNotes(e.target.value)}
                placeholder={ar ? 'ملاحظات (اختياري)' : 'Notes'} className={inputCls} />
            </div>
            <div className="space-y-2">
              {draftLines.map((l, i) => (
                <div key={i} className="grid grid-cols-[1fr_90px_110px_32px] gap-2 items-center">
                  <select value={l.itemId} className={inputCls}
                    onChange={(e) => setDraftLines(draftLines.map((d, j) => j === i ? { ...d, itemId: Number(e.target.value) } : d))}>
                    {data.items.map((it) => <option key={it.id} value={it.id}>{it.name_ar}</option>)}
                  </select>
                  <input type="number" step="0.01" min="0" value={l.quantity} placeholder={ar ? 'الكمية' : 'Qty'} className={inputCls} required
                    onChange={(e) => setDraftLines(draftLines.map((d, j) => j === i ? { ...d, quantity: e.target.value } : d))} />
                  <input type="number" step="0.01" min="0" value={l.unitCost} placeholder={ar ? 'سعر تقديري' : 'Est. price'} className={inputCls}
                    onChange={(e) => setDraftLines(draftLines.map((d, j) => j === i ? { ...d, unitCost: e.target.value } : d))} />
                  <button type="button" disabled={draftLines.length === 1}
                    onClick={() => setDraftLines(draftLines.filter((_, j) => j !== i))}
                    className="w-8 h-8 rounded border flex items-center justify-center disabled:opacity-30"><X className="w-4 h-4" /></button>
                </div>
              ))}
              <button type="button"
                onClick={() => setDraftLines([...draftLines, { itemId: data.items[0]?.id || 0, quantity: '1', unitCost: '' }])}
                className="px-2.5 py-1 rounded border font-bold flex items-center gap-1">
                <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة صنف' : 'Add item'}
              </button>
            </div>
            <div className="flex items-center justify-between font-extrabold">
              <span>{ar ? 'الإجمالي التقديري' : 'Estimated total'}</span><span>{fmtMoney(draftTotal, cur)}</span>
            </div>
            <button disabled={busy} className="w-full px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-extrabold disabled:opacity-50">
              {ar ? 'إرسال طلب الشراء للاعتماد' : 'Submit for approval'}
            </button>
          </form>
        </div>
      )}

      {detail && (
        <div className={modalCls} onClick={() => setDetail(null)}>
          <div className={cardCls} onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="font-extrabold text-sm">
                {ar ? 'طلب شراء' : 'Purchase request'} <span className="font-mono">{detail.request.po_number}</span>
                <span className={`ms-2 px-2 py-0.5 rounded-full text-[11px] font-extrabold ${STATUS_TONE[detail.request.status] || 'bg-slate-100'}`}>
                  {statusLabel(detail.request.status, ar)}
                </span>
              </div>
              <button onClick={() => setDetail(null)} className="w-7 h-7 rounded-full border flex items-center justify-center"><X className="w-4 h-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2 text-slate-600 dark:text-slate-300">
              <div>{ar ? 'المورد' : 'Supplier'}: <b className="text-slate-900 dark:text-white">{detail.request.supplier_name}</b></div>
              <div>{ar ? 'المخزن' : 'Warehouse'}: <b className="text-slate-900 dark:text-white">{detail.request.warehouse_name_ar}</b></div>
              <div>{ar ? 'الطالب' : 'Requester'}: <b className="text-slate-900 dark:text-white">{detail.request.requested_by_name || '—'}</b></div>
              <div>{ar ? 'المعتمد' : 'Approver'}: <b className="text-slate-900 dark:text-white">{detail.request.approved_by_name || '—'}</b></div>
              <div>{ar ? 'الإجمالي التقديري' : 'Estimated'}: <b className="text-slate-900 dark:text-white">{fmtMoney(detail.request.total_amount, cur)}</b></div>
              <div>{ar ? 'قيمة المستلم' : 'Received value'}: <b className="text-slate-900 dark:text-white">{fmtMoney(detail.request.received_value, cur)}</b></div>
            </div>
            {detail.request.rejection_reason && (
              <div className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold">
                {ar ? 'سبب الرفض/الإلغاء: ' : 'Reason: '}{detail.request.rejection_reason}
              </div>
            )}
            <table className="w-full">
              <thead className="bg-slate-50 dark:bg-slate-800"><tr>
                <th className="p-2 text-start">{ar ? 'الصنف' : 'Item'}</th>
                <th className="p-2 text-end">{ar ? 'المطلوب' : 'Ordered'}</th>
                <th className="p-2 text-end">{ar ? 'المستلم' : 'Received'}</th>
                <th className="p-2 text-end">{ar ? 'السعر' : 'Price'}</th>
                {canReceive && <th className="p-2 text-end">{ar ? 'استلام الآن' : 'Receive now'}</th>}
              </tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {detail.lines.map((l) => (
                  <tr key={l.id}>
                    <td className="p-2 font-semibold">{l.item_name_ar}</td>
                    <td className="p-2 text-end">{l.quantity} {l.uom}</td>
                    <td className="p-2 text-end font-bold">{l.received_qty} {l.uom}</td>
                    <td className="p-2 text-end">{fmtMoney(l.unit_cost, cur)}</td>
                    {canReceive && (
                      <td className="p-2 text-end">
                        <input type="number" step="0.01" min="0" value={receiveQty[l.id] ?? ''}
                          onChange={(e) => setReceiveQty({ ...receiveQty, [l.id]: e.target.value })}
                          className="w-24 px-2 py-1 rounded border bg-white dark:bg-slate-800 text-end" />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {detail.invoices.length > 0 && (
              <div className="space-y-1">
                <div className="font-bold">{ar ? 'فواتير الاستلام والمصروف المرتبط' : 'Receipt invoices & linked expense'}</div>
                {detail.invoices.map((inv) => (
                  <div key={inv.id} className="flex flex-wrap gap-2 text-slate-600 dark:text-slate-300">
                    <span className="font-mono font-bold">{inv.invoice_number}</span>
                    <span>{fmtMoney(inv.total_amount, cur)}</span>
                    {inv.expense_voucher
                      ? <span>{ar ? 'سند صرف' : 'Voucher'} {inv.expense_voucher} — {statusLabel(inv.expense_status || '', ar)}</span>
                      : <span>{ar ? 'مستحق للمورد (لم يُسدّد بعد)' : 'Payable to supplier'}</span>}
                  </div>
                ))}
              </div>
            )}
            {detail.request.status === 'REQUESTED' && (
              <div className="space-y-2 border-t pt-3">
                <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)}
                  placeholder={ar ? 'سبب الرفض (إجباري عند الرفض)' : 'Rejection reason'} className={inputCls} />
                <div className="flex flex-wrap gap-2">
                  {canApprove && (
                    <>
                      <button disabled={busy} onClick={() => decide('APPROVE')}
                        className="px-4 py-2 rounded-lg bg-emerald-600 text-white font-extrabold flex items-center gap-1 disabled:opacity-50">
                        <Check className="w-4 h-4" /> {ar ? 'اعتماد' : 'Approve'}
                      </button>
                      <button disabled={busy} onClick={() => decide('REJECT')}
                        className="px-4 py-2 rounded-lg bg-rose-600 text-white font-extrabold disabled:opacity-50">
                        {ar ? 'رفض' : 'Reject'}
                      </button>
                    </>
                  )}
                  {canOperate && (
                    <button disabled={busy} onClick={cancelRequest}
                      className="px-4 py-2 rounded-lg border font-extrabold disabled:opacity-50">
                      {ar ? 'إلغاء الطلب' : 'Cancel'}
                    </button>
                  )}
                </div>
                {canApprove && user && Number(detail.request.created_by) === user.id && user.roleCode !== 'SYSTEM_ADMIN' && (
                  <div className="text-rose-600 font-bold">{ar ? 'هذا طلبك — الاعتماد لشخص آخر (فصل مهام).' : 'Your own request — someone else must approve.'}</div>
                )}
              </div>
            )}
            {canReceive && (
              <div className="space-y-2 border-t pt-3">
                <div className="font-bold">{ar ? 'استلام البضاعة (ممكن جزئي — عدّل الكميات فوق)' : 'Receive goods (partial allowed)'}</div>
                <select value={receiveContainer} onChange={(e) => setReceiveContainer(e.target.value === '' ? '' : Number(e.target.value))} className={inputCls}>
                  <option value="">{ar ? 'بدون سداد الآن — المبلغ يبقى مستحقًا للمورد' : 'No payment now — stays payable'}</option>
                  {data.containers.filter((c) => c.currency === cur).map((c) => (
                    <option key={c.id} value={c.id}>{ar ? `سداد المورد من حاوية: ${c.name_ar}` : `Pay supplier from ${c.name_ar}`}</option>
                  ))}
                </select>
                {receiveContainer !== '' && (
                  <>
                    <input value={noReceiptReason} onChange={(e) => setNoReceiptReason(e.target.value)}
                      placeholder={ar ? 'سبب عدم وجود إيصال مورد (10 أحرف على الأقل)' : 'No-receipt reason (10+ chars)'}
                      className={inputCls} />
                    <div className="text-slate-500">
                      {ar ? 'سيُنشأ سند صرف مرتبط بانتظار اعتماد شخص آخر — لا يخرج مال قبل الاعتماد.' : 'A linked voucher awaits another approver.'}
                    </div>
                  </>
                )}
                <button disabled={busy} onClick={receive}
                  className="w-full px-4 py-2 rounded-lg bg-emerald-600 text-white font-extrabold disabled:opacity-50">
                  {ar ? 'تأكيد الاستلام' : 'Confirm receipt'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
