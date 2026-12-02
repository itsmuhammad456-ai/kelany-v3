import React, { useEffect, useMemo, useState } from 'react';
import { Boxes, Plus, X, Pencil, Link2, Unlink, Trash2, Share2, Banknote, Landmark, CreditCard, Smartphone } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';

// ===== Containers Management — إدارة الحاويات =====
// One row per container (ALL containers, active + stopped), showing
// its TOTAL (sum of per-box portions, counted once) and the per-box
// breakdown: how much of this container's money physically sits in
// each linked box. CB-MAIN is the general box — opening it shows
// every container at its full total (see the Cash page box popup).
// All management goes through popups: create / edit / link /
// unlink / delete / share-all. Money itself never moves here —
// linking starts a portion at 0, and unlinking a nonzero portion
// is refused by the server until the money is moved out first.

type ContainerPortion = { box_id: number; box_code: string; box_name_ar: string; balance: number };
type ContainerBoxLink = { box_id: number; box_code: string; box_name_ar: string; is_primary: number };

type CashContainer = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  currency: string;
  account_code: string;
  account_name_ar: string;
  opening_balance: number;
  current_balance: number;
  balance: number;
  total: number;
  balance_base: number;
  fx_unconverted: number;
  primary_box_id: number | null;
  provider: string;
  account_ref: string;
  is_shared: number;
  is_mirror: number;
  is_active: number;
  boxes: ContainerBoxLink[];
  portions: ContainerPortion[];
};

type CashBoxLite = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  currency: string;
  is_active: number;
};

type ContainerTotals = {
  grand_total_base: number;
  totals_currency: string;
  fx_unconverted_container_ids: number[];
  by_currency: Array<{ currency: string; total: number }>;
};

const KIND_AR: Record<string, string> = {
  CASH: 'نقدي', INSTAPAY: 'إنستا باي', WALLET: 'محفظة إلكترونية', FAWRY: 'ماكينة فوري', BANK: 'حساب بنكي', OTHER: 'أخرى'
};
const CONTAINER_KINDS = ['CASH', 'INSTAPAY', 'WALLET', 'FAWRY', 'BANK', 'OTHER'] as const;
const PROVIDERS = ['', 'INSTAPAY', 'VODAFONE_CASH', 'ORANGE_CASH', 'BANK'] as const;
const PROVIDER_AR: Record<string, string> = {
  INSTAPAY: 'إنستا باي', VODAFONE_CASH: 'فودافون كاش', ORANGE_CASH: 'أورنج كاش', BANK: 'بنك'
};

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90vh] flex flex-col shadow-2xl`}>
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-3 text-xs flex-1">{children}</div>
      </div>
    </div>
  );
}

const kindIcon = (kind: string) => {
  if (kind === 'INSTAPAY' || kind === 'WALLET') return <Smartphone className="w-4 h-4 text-violet-500" />;
  if (kind === 'BANK') return <Landmark className="w-4 h-4 text-sky-500" />;
  if (kind === 'FAWRY') return <CreditCard className="w-4 h-4 text-amber-500" />;
  return <Banknote className="w-4 h-4 text-emerald-500" />;
};

type FormState = { nameAr: string; nameEn: string; kind: string; provider: string; accountRef: string; currency: string; openingBalance: string; boxIds: number[] };

export const ContainersPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [containers, setContainers] = useState<CashContainer[]>([]);
  const [boxes, setBoxes] = useState<CashBoxLite[]>([]);
  const [totals, setTotals] = useState<ContainerTotals | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState('ALL');
  const [showInactive, setShowInactive] = useState(true);

  const [createForm, setCreateForm] = useState<FormState | null>(null);
  const [editForm, setEditForm] = useState<{ id: number; code: string; nameAr: string; nameEn: string; accountRef: string; isActive: boolean; kind: string; currency: string; openingBalance: number } | null>(null);
  const [linkTarget, setLinkTarget] = useState<{ container: CashContainer; boxId: string } | null>(null);
  const [unlinkTarget, setUnlinkTarget] = useState<{ container: CashContainer; portion: ContainerPortion } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CashContainer | null>(null);
  const [shareConfirm, setShareConfirm] = useState(false);
  const [modalErr, setModalErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [contRes, boxRes] = await Promise.all([
        apiFetch<{ containers: CashContainer[]; totals: ContainerTotals }>('/api/cash/containers'),
        apiFetch<{ boxes: CashBoxLite[] }>('/api/cash/boxes')
      ]);
      setContainers(contRes.containers);
      setTotals(contRes.totals);
      setBoxes(boxRes.boxes);
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : String(e));
      setMsgKind('err');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [refreshSignal]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return containers.filter((c) => {
      if (!showInactive && c.is_active !== 1) return false;
      if (kindFilter !== 'ALL' && c.kind !== kindFilter) return false;
      if (q && !(c.name_ar.toLowerCase().includes(q) || c.name_en.toLowerCase().includes(q) || c.code.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [containers, search, kindFilter, showInactive]);

  const perPage = useViewportPerPage(8, 6, 5);
  const pager = usePagination(filtered.length, perPage, `${search}|${kindFilter}|${showInactive}`);
  const pageItems = paginate(filtered, pager.page, perPage);

  const activeBoxes = boxes.filter((b) => b.is_active === 1);
  const grandBase = totals?.grand_total_base ?? 0;

  const say = (text: string, kind: 'ok' | 'err') => { setMsg(text); setMsgKind(kind); };

  const doCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createForm) return;
    if (createForm.boxIds.length === 0) { setModalErr(ar ? 'اختر خزنة واحدة على الأقل' : 'Pick at least one box'); return; }
    if (createForm.kind === 'WALLET' && !createForm.provider) { setModalErr(ar ? 'المحفظة تتطلب تحديد مزود الخدمة' : 'A wallet needs a provider'); return; }
    setBusy(true);
    setModalErr('');
    try {
      await apiFetch('/api/cash/containers', {
        method: 'POST',
        body: JSON.stringify({
          nameAr: createForm.nameAr, nameEn: createForm.nameEn, kind: createForm.kind,
          provider: createForm.provider, accountRef: createForm.accountRef,
          currency: createForm.currency, openingBalance: Number(createForm.openingBalance || 0),
          boxIds: createForm.boxIds, isShared: createForm.boxIds.length > 1
        })
      });
      setCreateForm(null);
      say(ar ? `تم إنشاء حاوية ${createForm.nameAr}` : `Container ${createForm.nameAr} created`, 'ok');
      await load();
    } catch (err) {
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editForm) return;
    setBusy(true);
    setModalErr('');
    try {
      await apiFetch<{ container: CashContainer }>(`/api/cash/containers/${editForm.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ nameAr: editForm.nameAr, nameEn: editForm.nameEn, accountRef: editForm.accountRef, isActive: editForm.isActive })
      });
      setEditForm(null);
      say(ar ? `تم تعديل حاوية ${editForm.nameAr}` : `Container ${editForm.nameAr} updated`, 'ok');
      await load();
    } catch (err) {
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkTarget || !linkTarget.boxId) return;
    setBusy(true);
    setModalErr('');
    try {
      await apiFetch(`/api/cash/containers/${linkTarget.container.id}/link`, {
        method: 'POST',
        body: JSON.stringify({ boxId: Number(linkTarget.boxId) })
      });
      const boxName = boxes.find((b) => b.id === Number(linkTarget.boxId))?.name_ar || '';
      setLinkTarget(null);
      say(ar ? `تم ربط حاوية ${linkTarget.container.name_ar} بخزنة ${boxName} — الحصة الجديدة تبدأ من صفر` : `Linked ${linkTarget.container.name_ar} to ${boxName} — new portion starts at 0`, 'ok');
      await load();
    } catch (err) {
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doUnlink = async () => {
    if (!unlinkTarget) return;
    setBusy(true);
    setModalErr('');
    try {
      await apiFetch(`/api/cash/containers/${unlinkTarget.container.id}/unlink`, {
        method: 'POST',
        body: JSON.stringify({ boxId: unlinkTarget.portion.box_id })
      });
      setUnlinkTarget(null);
      say(ar ? `تم فك ربط حاوية ${unlinkTarget.container.name_ar} عن خزنة ${unlinkTarget.portion.box_name_ar}` : `Unlinked ${unlinkTarget.container.name_ar} from ${unlinkTarget.portion.box_name_ar}`, 'ok');
      await load();
    } catch (err) {
      // 409: nonzero portion / primary box / last link — the server
      // message already says to move the portion out first.
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    setModalErr('');
    try {
      await apiFetch(`/api/cash/containers/${deleteTarget.id}/delete`, { method: 'POST', body: '{}' });
      setDeleteTarget(null);
      say(ar ? `تم حذف حاوية ${deleteTarget.name_ar} (${deleteTarget.code})` : `Container ${deleteTarget.name_ar} (${deleteTarget.code}) deleted`, 'ok');
      await load();
    } catch (err) {
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doShareAll = async () => {
    setBusy(true);
    setModalErr('');
    try {
      const out = await apiFetch<{ linked: number; alreadyLinked: number; containers: number; boxes: number }>('/api/cash/containers/share-all', {
        method: 'POST',
        body: '{}'
      });
      setShareConfirm(false);
      say(
        ar
          ? `تم تعميم المشاركة: ${out.linked} رابطًا جديدًا (حصصها صفر) • ${out.alreadyLinked} رابطًا كان موجودًا من قبل • ${out.containers} حاوية × ${out.boxes} خزنة — الإجمالي العام لم يتغير (${fmtMoney(grandBase, totals?.totals_currency || cur)})`
          : `Share-all done: ${out.linked} new links (portions 0) • ${out.alreadyLinked} already linked • ${out.containers} containers × ${out.boxes} boxes — grand total unchanged (${fmtMoney(grandBase, totals?.totals_currency || cur)})`,
        'ok'
      );
      await load();
    } catch (err) {
      setModalErr(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const linkedBoxIds = (c: CashContainer) => new Set(c.portions.map((p) => p.box_id));
  const unlinkedBoxes = (c: CashContainer) => activeBoxes.filter((b) => !linkedBoxIds(c).has(b.id));

  return (
    <div className="h-full flex flex-col gap-2.5 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Boxes className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'إدارة الحاويات' : 'Containers Management'}</h2>
        </div>
        <div className="flex gap-2 text-xs flex-wrap">
          <button
            onClick={() => { setModalErr(''); setCreateForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: cur, openingBalance: '0', boxIds: [] }); }}
            className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'حاوية جديدة' : 'New Container'}
          </button>
          <button
            onClick={() => { setModalErr(''); setShareConfirm(true); }}
            className="px-3 py-1.5 rounded font-bold flex items-center gap-1 text-white"
            style={{ background: '#0d2a45', border: '1px solid #c9a227' }}
          >
            <Share2 className="w-3.5 h-3.5" style={{ color: '#c9a227' }} /> {ar ? 'اجعل كل الحاويات مشتركة في كل الخزن' : 'Share all containers in all boxes'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {/* Grand total strip — shared counted once */}
      <div className="shrink-0 rounded-2xl text-white px-4 py-3 flex flex-wrap items-center gap-4 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
        <div>
          <div className="text-[11px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'الإجمالي العام — كل الحاويات (المشترك مرة واحدة)' : 'Grand Total — all containers (shared counted once)'}</div>
          <div className="text-3xl font-black leading-tight">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
        </div>
        <div className="text-[11px] text-slate-300 max-w-[260px] leading-relaxed hidden xl:block">
          {ar ? 'إجمالي الحاوية = مجموع حصصها في الخزن المرتبطة بها. الخزنة الرئيسية (CB-MAIN) تعرض كل حاوية بإجماليها الكامل.' : 'A container total = the sum of its portions in its linked boxes. The main treasury (CB-MAIN) shows every container at its full total.'}
        </div>
        <div className="flex gap-2 ms-auto flex-wrap">
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{containers.filter((c) => c.is_active === 1).length}</b> {ar ? 'حاوية نشطة' : 'active containers'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20 text-center"><b>{activeBoxes.length}</b> {ar ? 'خزنة نشطة' : 'active boxes'}</span>
          {(totals?.by_currency || []).map((t) => (
            <span key={t.currency} className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20 text-center"><b>{fmtMoney(t.total, '')}</b> {t.currency}</span>
          ))}
        </div>
      </div>

      {/* Filters */}
      <div className="shrink-0 flex flex-wrap items-center gap-2 text-xs">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={ar ? 'بحث بالاسم أو الكود…' : 'Search by name or code…'}
          className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 min-w-52"
        />
        <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)} className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800">
          <option value="ALL">{ar ? 'كل الأنواع' : 'All kinds'}</option>
          {CONTAINER_KINDS.map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
        </select>
        <label className="flex items-center gap-1 font-bold cursor-pointer">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          {ar ? 'إظهار الموقوفة أيضًا' : 'Show stopped too'}
        </label>
      </div>

      {/* Table */}
      <div className="flex-1 min-h-0 overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
        {loading ? (
          <p className="p-4 text-sm font-bold text-slate-500">{ar ? 'جارٍ التحميل…' : 'Loading…'}</p>
        ) : pageItems.length === 0 ? (
          <p className="p-4 text-sm font-bold text-slate-500">{ar ? 'لا توجد حاويات مطابقة' : 'No matching containers'}</p>
        ) : (
          <table className="w-full text-xs min-w-[760px]">
            <thead>
              <tr className="text-start border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60">
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الحاوية' : 'Container'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'النوع' : 'Kind'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'العملة' : 'Currency'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الإجمالي' : 'Total'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الحصص في الخزن' : 'Portions per box'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الحالة' : 'Status'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'إجراءات' : 'Actions'}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((c) => (
                <tr key={c.id} className="border-b border-slate-100 dark:border-slate-800 align-top">
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1.5 font-extrabold">{kindIcon(c.kind)}<span>{ar ? c.name_ar : c.name_en}</span></div>
                    <div className="text-[11px] text-slate-500 font-bold">{c.code}{c.provider ? ` • ${PROVIDER_AR[c.provider] || c.provider}` : ''}{c.account_ref ? ` • ${c.account_ref}` : ''}</div>
                  </td>
                  <td className="px-3 py-2 font-bold">{KIND_AR[c.kind] || c.kind}{c.is_shared === 1 && <span className="block text-[10px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'مشتركة' : 'Shared'}</span>}</td>
                  <td className="px-3 py-2 font-bold">{c.currency}</td>
                  <td className="px-3 py-2 font-black text-sm">{fmtMoney(c.total, c.currency)}</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {c.portions.map((p) => (
                        <span key={p.box_id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-bold">
                          {p.box_code}: {fmtMoney(p.balance, '')}
                          <button
                            title={ar ? `فك الربط عن ${p.box_name_ar}` : `Unlink from ${p.box_name_ar}`}
                            onClick={() => { setModalErr(''); setUnlinkTarget({ container: c, portion: p }); }}
                            className="text-rose-600 hover:text-rose-800 font-black leading-none"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      {c.portions.length === 0 && <span className="text-slate-400 font-bold">{ar ? 'غير مرتبطة بأي خزنة' : 'Not linked to any box'}</span>}
                    </div>
                    <div className="text-[11px] text-slate-500 font-bold mt-0.5">{c.portions.length} {ar ? (c.portions.length === 1 ? 'خزنة' : 'خزن') : (c.portions.length === 1 ? 'box' : 'boxes')}</div>
                  </td>
                  <td className="px-3 py-2">
                    {c.is_active === 1
                      ? <span className="px-2 py-0.5 rounded-lg bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 font-bold">{ar ? 'نشطة' : 'Active'}</span>
                      : <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700 font-bold">{ar ? 'موقوفة' : 'Stopped'}</span>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex gap-1">
                      <button
                        title={ar ? 'تعديل' : 'Edit'}
                        onClick={() => { setModalErr(''); setEditForm({ id: c.id, code: c.code, nameAr: c.name_ar, nameEn: c.name_en, accountRef: c.account_ref, isActive: c.is_active === 1, kind: c.kind, currency: c.currency, openingBalance: c.opening_balance }); }}
                        className="p-1.5 rounded-lg border hover:border-amber-400 font-bold"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        title={ar ? 'ربط بخزنة' : 'Link to a box'}
                        disabled={unlinkedBoxes(c).length === 0}
                        onClick={() => { setModalErr(''); setLinkTarget({ container: c, boxId: '' }); }}
                        className="p-1.5 rounded-lg border hover:border-amber-400 font-bold disabled:opacity-40"
                      >
                        <Link2 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        title={ar ? 'حذف' : 'Delete'}
                        onClick={() => { setModalErr(''); setDeleteTarget(c); }}
                        className="p-1.5 rounded-lg border hover:border-rose-400 text-rose-600 font-bold"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <Pagination page={pager.page} totalPages={pager.totalPages} onPage={pager.setPage} total={filtered.length} perPage={perPage} lang={lang} />

      {/* --- Create popup (mirrors the Cash page container form) --- */}
      {createForm && (
        <ModalShell title={ar ? 'إضافة حاوية جديدة' : 'Add New Container'} onClose={() => setCreateForm(null)} wide>
          <form onSubmit={doCreate} className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالعربية *' : 'Arabic name *'}</label>
                <input value={createForm.nameAr} onChange={(e) => setCreateForm({ ...createForm, nameAr: e.target.value })} className={inputCls} required placeholder={ar ? 'مثال: ماكينة فوري البوفيه' : 'e.g. Buffet Fawry Machine'} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
                <input value={createForm.nameEn} onChange={(e) => setCreateForm({ ...createForm, nameEn: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'نوع الحاوية *' : 'Container kind *'}</label>
                <select value={createForm.kind} onChange={(e) => setCreateForm({ ...createForm, kind: e.target.value, provider: e.target.value === 'INSTAPAY' ? 'INSTAPAY' : e.target.value === 'WALLET' ? createForm.provider : '' })} className={inputCls}>
                  {CONTAINER_KINDS.map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'العملة' : 'Currency'}</label>
                <input value={createForm.currency} onChange={(e) => setCreateForm({ ...createForm, currency: e.target.value.toUpperCase() })} className={inputCls} />
              </div>
              {(createForm.kind === 'WALLET' || createForm.kind === 'INSTAPAY') && (
                <div>
                  <label className={labelCls}>{ar ? 'مزود المحفظة *' : 'Wallet provider *'}</label>
                  <select value={createForm.provider} onChange={(e) => setCreateForm({ ...createForm, provider: e.target.value })} className={inputCls}>
                    {PROVIDERS.map((p) => <option key={p} value={p}>{p === '' ? (ar ? '— اختر المزود' : '— Select provider') : (PROVIDER_AR[p] || p)}</option>)}
                  </select>
                </div>
              )}
              <div>
                <label className={labelCls}>{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number'}</label>
                <input value={createForm.accountRef} onChange={(e) => setCreateForm({ ...createForm, accountRef: e.target.value })} className={inputCls} placeholder="0100xxxxxxx" />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                <input type="number" step="0.01" min="0" value={createForm.openingBalance} onChange={(e) => setCreateForm({ ...createForm, openingBalance: e.target.value })} className={inputCls} />
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'إذا كان أكبر من صفر يُرحَّل قيد افتتاحي متوازن (مدين حساب الحاوية / دائن رأس المال)، ويجلس المبلغ في أول خزنة مختارة.' : 'If above zero, a balanced opening journal is posted and the money sits in the first selected box.'}</p>
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الخزنة / الخزن التي تنتمي إليها *' : 'Box(es) it belongs to *'}</label>
              <div className="flex flex-wrap gap-2">
                {activeBoxes.map((b) => {
                  const has = createForm.boxIds.includes(b.id);
                  return (
                    <label key={b.id} className={`px-2.5 py-1.5 rounded-lg border cursor-pointer font-bold ${has ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-800'}`}>
                      <input
                        type="checkbox"
                        checked={has}
                        onChange={() => setCreateForm({ ...createForm, boxIds: has ? createForm.boxIds.filter((x) => x !== b.id) : [...createForm.boxIds, b.id] })}
                        className="hidden"
                      />
                      {ar ? b.name_ar : b.name_en}
                    </label>
                  );
                })}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                {ar
                  ? 'اختر خزنة واحدة لحاوية عادية، أو أكثر لحاوية مشتركة — الحاوية المشتركة تظهر تحت كل خزنة مرتبطة بها لكنها تُحسب مرة واحدة فقط في الإجمالي.'
                  : 'One box for a normal container, several for a shared one — a shared container is listed under every linked box but counted once in totals.'}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCreateForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={busy} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'إنشاء الحاوية' : 'Create Container'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Edit popup --- */}
      {editForm && (
        <ModalShell title={`${ar ? 'تعديل حاوية' : 'Edit Container'} — ${editForm.code}`} onClose={() => setEditForm(null)}>
          <form onSubmit={doEdit} className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالعربية *' : 'Arabic name *'}</label>
                <input value={editForm.nameAr} onChange={(e) => setEditForm({ ...editForm, nameAr: e.target.value })} className={inputCls} required />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
                <input value={editForm.nameEn} onChange={(e) => setEditForm({ ...editForm, nameEn: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number'}</label>
                <input value={editForm.accountRef} onChange={(e) => setEditForm({ ...editForm, accountRef: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الحالة' : 'Status'}</label>
                <label className="flex items-center gap-2 px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-bold cursor-pointer">
                  <input type="checkbox" checked={editForm.isActive} onChange={(e) => setEditForm({ ...editForm, isActive: e.target.checked })} />
                  {ar ? 'نشطة' : 'Active'}
                </label>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              {ar
                ? `النوع (${KIND_AR[editForm.kind] || editForm.kind}) والعملة (${editForm.currency}) والرصيد الافتتاحي (${fmtMoney(editForm.openingBalance, editForm.currency)}) لا تتغير بعد الإنشاء — لأن الحركات المالية مرتبطة بها. إيقاف حاوية برصيد غير صفر مرفوض من النظام.`
                : `Kind (${editForm.kind}), currency (${editForm.currency}) and opening balance (${fmtMoney(editForm.openingBalance, editForm.currency)}) cannot change after creation — money movements are tied to them. Stopping a container with a nonzero balance is refused.`}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={busy} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'حفظ التعديل' : 'Save Changes'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Link popup --- */}
      {linkTarget && (
        <ModalShell title={`${ar ? 'ربط حاوية بخزنة' : 'Link Container to a Box'} — ${linkTarget.container.code}`} onClose={() => setLinkTarget(null)}>
          <form onSubmit={doLink} className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <div>
              <label className={labelCls}>{ar ? 'الحاوية' : 'Container'}</label>
              <p className="font-extrabold">{ar ? linkTarget.container.name_ar : linkTarget.container.name_en} — {fmtMoney(linkTarget.container.total, linkTarget.container.currency)}</p>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الخزنة *' : 'Box *'}</label>
              <select value={linkTarget.boxId} onChange={(e) => setLinkTarget({ ...linkTarget, boxId: e.target.value })} className={inputCls} required>
                <option value="">{ar ? '— اختر الخزنة' : '— Select a box'}</option>
                {unlinkedBoxes(linkTarget.container).map((b) => <option key={b.id} value={b.id}>{ar ? b.name_ar : b.name_en} ({b.code}) — {b.currency}</option>)}
              </select>
            </div>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'الربط الجديد يبدأ بحصة صفر في هذه الخزنة — لا يظهر مال ولا يتحرك مال بالربط وحده. إذا رُبطت الحاوية بأكثر من خزنة تصبح مشتركة وتُحسب مرة واحدة في الإجمالي.'
                : 'A new link starts with a portion of 0 in this box — linking alone never creates or moves money. Linked to more than one box, the container becomes shared and is counted once in totals.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setLinkTarget(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={busy || !linkTarget.boxId} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'ربط الحاوية' : 'Link Container'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Unlink confirm --- */}
      {unlinkTarget && (
        <ModalShell title={ar ? 'فك ربط حاوية عن خزنة' : 'Unlink Container from Box'} onClose={() => setUnlinkTarget(null)}>
          <div className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <p className="font-bold">
              {ar
                ? `فك ربط حاوية «${unlinkTarget.container.name_ar}» عن خزنة «${unlinkTarget.portion.box_name_ar}» (${unlinkTarget.portion.box_code})؟`
                : `Unlink container “${unlinkTarget.container.name_ar}” from box “${unlinkTarget.portion.box_name_ar}” (${unlinkTarget.portion.box_code})?`}
            </p>
            <p className="text-[11px] text-slate-500">
              {ar
                ? `الحصة الحالية في هذه الخزنة: ${fmtMoney(unlinkTarget.portion.balance, unlinkTarget.container.currency)}. إذا كانت الحصة غير صفر سيرفض النظام فك الربط — انقل الرصيد من هذه الخزنة أولًا (تحويل أو سحب من حصة هذه الخزنة)، ثم جرّب مرة أخرى.`
                : `Current portion in this box: ${fmtMoney(unlinkTarget.portion.balance, unlinkTarget.container.currency)}. If the portion is not zero the system will refuse — move the money out of this box's portion first (transfer or withdraw from this box's portion), then try again.`}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setUnlinkTarget(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={doUnlink} disabled={busy} className="px-4 py-2 rounded bg-rose-600 text-white font-bold disabled:opacity-40 flex items-center gap-1"><Unlink className="w-3.5 h-3.5" /> {ar ? 'تأكيد فك الربط' : 'Confirm Unlink'}</button>
            </div>
          </div>
        </ModalShell>
      )}

      {/* --- Delete confirm --- */}
      {deleteTarget && (
        <ModalShell title={ar ? 'حذف حاوية' : 'Delete Container'} onClose={() => setDeleteTarget(null)}>
          <div className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <p className="font-bold">
              {ar
                ? `حذف حاوية «${deleteTarget.name_ar}» (${deleteTarget.code}) نهائيًا؟`
                : `Permanently delete container “${deleteTarget.name_ar}” (${deleteTarget.code})?`}
            </p>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'الحذف مسموح فقط إذا كان إجمالي الحاوية صفرًا ولا توجد لها أي حركات مسجلة ولا دفعات مرتبطة بها — وإلا سيرفض النظام الحذف. إذا كانت لها حركات، أوقفها من التعديل بدل الحذف.'
                : 'Delete is allowed only when the container total is 0 with no recorded movements and no linked payments — otherwise the system refuses. If it has movements, stop it from Edit instead of deleting.'}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setDeleteTarget(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={doDelete} disabled={busy} className="px-4 py-2 rounded bg-rose-600 text-white font-bold disabled:opacity-40 flex items-center gap-1"><Trash2 className="w-3.5 h-3.5" /> {ar ? 'تأكيد الحذف' : 'Confirm Delete'}</button>
            </div>
          </div>
        </ModalShell>
      )}

      {/* --- Share-all confirm --- */}
      {shareConfirm && (
        <ModalShell title={ar ? 'اجعل كل الحاويات مشتركة في كل الخزن' : 'Share all containers in all boxes'} onClose={() => setShareConfirm(false)}>
          <div className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <p className="font-bold">
              {ar
                ? `سيتم ربط كل حاوية نشطة (${containers.filter((c) => c.is_active === 1).length}) بكل خزنة نشطة (${activeBoxes.length}) — أي ${containers.filter((c) => c.is_active === 1).length * activeBoxes.length} رابطًا في المجمل.`
                : `Every active container (${containers.filter((c) => c.is_active === 1).length}) will be linked to every active box (${activeBoxes.length}) — ${containers.filter((c) => c.is_active === 1).length * activeBoxes.length} links in total.`}
            </p>
            <ul className="list-disc ps-5 space-y-1 text-slate-600 dark:text-slate-300 font-semibold">
              <li>{ar ? 'الروابط الجديدة تبدأ بحصة صفر — لا يظهر مال ولا يتحرك مال.' : 'New links start with a portion of 0 — no money appears or moves.'}</li>
              <li>{ar ? 'الروابط الموجودة من قبل لا تتغير، وحصصها كما هي.' : 'Existing links are untouched, portions unchanged.'}</li>
              <li>{ar ? 'الإجمالي العام لا يتغير — الحاوية المشتركة تُحسب مرة واحدة مهما ارتبطت بعدة خزن.' : 'The grand total does not change — a shared container is counted once however many boxes link to it.'}</li>
              <li>{ar ? 'العملية آمنة للتكرار: الضغط مرة أخرى لا يضيف شيئًا.' : 'Safe to repeat: clicking again adds nothing.'}</li>
            </ul>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShareConfirm(false)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={doShareAll} disabled={busy} className="px-4 py-2 rounded font-bold text-white disabled:opacity-40" style={{ background: '#0d2a45', border: '1px solid #c9a227' }}>{ar ? 'تأكيد — اجعل الكل مشتركًا' : 'Confirm — Share All'}</button>
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  );
};
