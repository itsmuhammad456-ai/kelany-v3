import React, { useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Boxes, Plus, Truck } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { statusLabel } from '../lib/statusAr';

export const InventoryPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [data, setData] = useState<{
    warehouses: Array<{ id: number; name_ar: string }>;
    items: Array<{ id: number; sku: string; name_ar: string; uom: string; total_qty: number; reorder_level: number; avg_cost: number }>;
    balances: Array<{ id: number; warehouse_name_ar: string; sku: string; item_name_ar: string; quantity: number; uom: string; avg_cost: number }>;
    movements: Array<{ id: number; movement_number: string; warehouse_name_ar: string; item_name_ar: string; movement_type: string; quantity: number; total_cost: number }>;
    suppliers: Array<{ id: number; code: string; name: string; balance: number }>;
    purchaseOrders: Array<{ id: number; po_number: string; supplier_name: string; warehouse_name_ar: string; total_amount: number; status: string }>;
  } | null>(null);

  const [whId, setWhId] = useState<number>(1);
  const [itemId, setItemId] = useState<number>(1);
  const [movType, setMovType] = useState('RECEIPT');
  const [qty, setQty] = useState('5');
  const [cost, setCost] = useState('');
  const [movSupId, setMovSupId] = useState<number | ''>('');

  const [poSupId, setPoSupId] = useState<number>(1);
  const [poWhId, setPoWhId] = useState<number>(1);
  const [poItemId, setPoItemId] = useState<number>(1);
  const [poQty, setPoQty] = useState('10');
  const [poCost, setPoCost] = useState('100');
  const [msg, setMsg] = useState('');
  const [loadError, setLoadError] = useState('');

  const load = async () => {
    setLoadError('');
    try {
    const res = await apiFetch<NonNullable<typeof data>>('/api/inventory/overview');
    setData(res);
    if (res.warehouses[0]) {
      setWhId(res.warehouses[0].id);
      setPoWhId(res.warehouses[0].id);
    }
    if (res.items[0]) {
      setItemId(res.items[0].id);
      setPoItemId(res.items[0].id);
    }
    if (res.suppliers[0]) setPoSupId(res.suppliers[0].id);
    } catch (e) {
      // Never a stuck «Loading...»: Arabic error + retry.
      setLoadError(errMessage(e));
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const submitMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      await apiFetch('/api/inventory/movements', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          warehouseId: whId,
          itemId,
          movementType: movType,
          quantity: Number(qty),
          unitCost: cost ? Number(cost) : undefined,
          supplierId: movSupId === '' ? undefined : movSupId
        })
      });
      setMsg(lang === 'ar' ? 'تم تسجيل الحركة المخزنية وتحديث التكلفة' : 'Movement recorded');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const createPO = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await apiFetch<{ poNumber: string }>('/api/inventory/pos', {
        method: 'POST',
        body: JSON.stringify({
          supplierId: poSupId,
          warehouseId: poWhId,
          lines: [{ itemId: poItemId, quantity: Number(poQty), unitCost: Number(poCost) }]
        })
      });
      setMsg(`${lang === 'ar' ? 'تم إنشاء أمر الشراء' : 'Created PO'}: ${r.poNumber}`);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const receivePO = async (id: number) => {
    setMsg('');
    try {
      const r = await apiFetch<{ invoiceNumber: string }>(`/api/inventory/pos/${id}/receive`, {
        method: 'POST',
        idempotent: true,
        body: '{}'
      });
      setMsg(`${lang === 'ar' ? 'تم الاستلام وإصدار فاتورة مشتريات' : 'Received & Invoiced'}: ${r.invoiceNumber}`);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  // No scrolling: each table 8 rows per page, numbered pages.
  const invPerPage = useViewportPerPage(8, 8, 6);
  const balPager = usePagination(data?.balances.length || 0, invPerPage, data?.balances.length || 0);
  const poPager = usePagination(data?.purchaseOrders.length || 0, invPerPage, data?.purchaseOrders.length || 0);

  if (!data && loadError) return (
    <div className="p-4 text-xs space-y-2">
      <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold">{lang === 'ar' ? 'تعذّر تحميل المخازن — ' : 'Could not load inventory — '}{loadError}</div>
      <button onClick={() => void load()} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold">{lang === 'ar' ? 'إعادة المحاولة' : 'Retry'}</button>
    </div>
  );
  if (!data) return <div className="p-4 text-xs text-slate-500">{lang === 'ar' ? 'جارٍ تحميل المخازن…' : 'Loading inventory…'}</div>;

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex items-center gap-2">
        <Boxes className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'المخازن والمشتريات والموردون' : 'Inventory & Procurement'}</h2>
          <HelpTip text={HELP.inventory} />
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-amber-50 text-amber-900 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={submitMovement} className="bg-white dark:bg-slate-900 rounded-xl border p-3.5 space-y-2.5 text-xs">
          <div className="font-bold">{lang === 'ar' ? 'حركة مخزنية (استلام / صرف / هالك / تسوية)' : 'Stock Movement'}</div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <select value={whId} onChange={(e) => setWhId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar}</option>)}
            </select>
            <select value={itemId} onChange={(e) => setItemId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {data.items.map((it) => <option key={it.id} value={it.id}>{it.name_ar}</option>)}
            </select>
            <select value={movType} onChange={(e) => setMovType(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              <option value="RECEIPT">{statusLabel('RECEIPT', lang === 'ar')}</option>
              <option value="ISSUE">{statusLabel('ISSUE', lang === 'ar')}</option>
              <option value="WASTE">{statusLabel('WASTE', lang === 'ar')}</option>
              <option value="ADJUSTMENT">{statusLabel('ADJUSTMENT', lang === 'ar')}</option>
              <option value="RETURN_SUPPLIER">{statusLabel('RETURN_SUPPLIER', lang === 'ar')}</option>
            </select>
            {(movType === 'RECEIPT' || movType === 'RETURN_SUPPLIER') && (
              <select value={movSupId} onChange={(e) => setMovSupId(e.target.value === '' ? '' : Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
                <option value="">{lang === 'ar' ? 'بدون مورد (آجل عام)' : 'No supplier'}</option>
                {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            <input type="number" step="0.01" value={qty} onChange={(e) => setQty(e.target.value)} placeholder={lang === 'ar' ? 'الكمية' : 'Qty'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            <input type="number" step="0.01" value={cost} onChange={(e) => setCost(e.target.value)} placeholder={lang === 'ar' ? 'التكلفة' : 'Cost'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
          </div>
          <button className="px-3.5 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1">
            <Plus className="w-3.5 h-3.5" /> {lang === 'ar' ? 'تنفيذ الحركة' : 'Post Movement'}
          </button>
        </form>

        <form onSubmit={createPO} className="bg-white dark:bg-slate-900 rounded-xl border p-3.5 space-y-2.5 text-xs">
          <div className="font-bold flex items-center gap-1.5"><Truck className="w-4 h-4 text-amber-500" /> {lang === 'ar' ? 'أمر شراء جديد' : 'New Purchase Order'}</div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <select value={poSupId} onChange={(e) => setPoSupId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select value={poWhId} onChange={(e) => setPoWhId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar}</option>)}
            </select>
            <select value={poItemId} onChange={(e) => setPoItemId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {data.items.map((it) => <option key={it.id} value={it.id}>{it.name_ar}</option>)}
            </select>
            <input type="number" step="0.01" value={poQty} onChange={(e) => setPoQty(e.target.value)} placeholder={lang === 'ar' ? 'الكمية' : 'Qty'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            <input type="number" step="0.01" value={poCost} onChange={(e) => setPoCost(e.target.value)} placeholder={lang === 'ar' ? 'تكلفة الوحدة' : 'Unit Cost'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
          </div>
          <button className="px-3.5 py-1.5 rounded bg-amber-500 text-slate-950 font-bold">{lang === 'ar' ? 'إنشاء أمر الشراء' : 'Create PO'}</button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'أرصدة المخازن الحالية' : 'Stock Balances'}</div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2 text-start">{lang === 'ar' ? 'المخزن' : 'Warehouse'}</th>
                <th className="p-2 text-start">{lang === 'ar' ? 'الصنف' : 'Item'}</th>
                <th className="p-2 text-end">{lang === 'ar' ? 'الرصيد' : 'Qty'}</th>
                <th className="p-2 text-end">{lang === 'ar' ? 'متوسط التكلفة' : 'Avg Cost'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {paginate(data.balances, balPager.page, invPerPage).map((b) => (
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
            <Pagination page={balPager.page} totalPages={balPager.totalPages} onPage={balPager.setPage} total={data.balances.length} perPage={invPerPage} lang={lang} />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'أوامر الشراء والاستلام' : 'Purchase Orders'}</div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2 text-start">{lang === 'ar' ? 'رقم أمر الشراء' : 'PO #'}</th>
                <th className="p-2 text-start">{lang === 'ar' ? 'المورد' : 'Supplier'}</th>
                <th className="p-2 text-end">{lang === 'ar' ? 'الإجمالي' : 'Total'}</th>
                <th className="p-2 text-start">{lang === 'ar' ? 'الإجراء' : 'Action'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {paginate(data.purchaseOrders, poPager.page, invPerPage).map((po) => (
                <tr key={po.id}>
                  <td className="p-2 font-mono font-bold">{po.po_number}</td>
                  <td className="p-2">{po.supplier_name}</td>
                  <td className="p-2 text-end font-bold">{fmtMoney(po.total_amount, cur)}</td>
                  <td className="p-2">
                    {po.status !== 'RECEIVED' ? (
                      <button onClick={() => receivePO(po.id)} className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] font-bold">
                        {lang === 'ar' ? 'استلام وفوترة' : 'Receive'}
                      </button>
                    ) : (
                      <span className="text-emerald-600 font-bold">{statusLabel(po.status, lang === 'ar')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800">
            <Pagination page={poPager.page} totalPages={poPager.totalPages} onPage={poPager.setPage} total={data.purchaseOrders.length} perPage={invPerPage} lang={lang} />
          </div>
        </div>
      </div>
    </div>
  );
};
