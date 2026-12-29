import React, { useEffect, useMemo, useState } from 'react';
import { Boxes, Plus, X, Pencil, Link2, Unlink, Trash2, Banknote, Landmark, CreditCard, Smartphone, Power } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';

// ===== Containers Management — إدارة الحاويات =====
// Treasury hierarchy (Muhammad 2026-12-29): the main treasury
// (CB-MAIN) is a MOTHER — aggregate + display only, never a
// container's home. Inside her sit the department safes; each
// container lives in its department safe(s), is identified by
// payment method + currency, and a bank container carries its
// account number / a wallet its wallet number. One row per
// container (active + stopped) with its TOTAL (sum of portions,
// counted once in the mother) and the portion in each safe. A
// manager creates/stops containers and links method+currency to a
// department here; an extra choice at payment appears ONLY when
// several containers share method+currency in that department.
// Money itself never moves here — linking starts a portion at 0,
// and unlinking a nonzero portion is refused until money moves out.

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
  department?: string;
  parent_box_id?: number | null;
  account_ref?: string;
};

type PaymentMethodLite = {
  code: string;
  name_ar?: string;
  is_default?: boolean;
  currencies?: string[];
  containers?: Array<{ id?: number; container_id?: number; code?: string; name_ar?: string; kind?: string; currency?: string; account_ref?: string }>;
  choices?: unknown[];
};
const METHOD_CODE_AR: Record<string, string> = {
  CASH: 'سداد نقدي', FOLIO: 'على الفوليو', BANK_INSTAPAY: 'تحويل بنكي / إنستاباي',
  BANK_TRANSFER: 'تحويل بنكي / إنستاباي', INSTAPAY: 'تحويل بنكي / إنستاباي',
  FAWRY: 'فوري', WALLET: 'محفظة إلكترونية', CARD: 'بطاقة', CORPORATE: 'آجل شركات'
};
const LINK_DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL'] as const;
const LINK_DEPT_AR: Record<string, string> = { FRONT_DESK: 'الاستقبال', FB: 'البوفيه والمطعم', LAUNDRY: 'اللاندري', TOURS: 'الرحلات', GENERAL: 'عام' };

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
// Container kind -> payment method (bank+InstaPay ONE method, Fawry
// its own, e-wallet one method chosen inside only when several).
const METHOD_AR: Record<string, string> = {
  CASH: 'سداد نقدي', BANK: 'تحويل بنكي / إنستاباي', INSTAPAY: 'تحويل بنكي / إنستاباي',
  WALLET: 'محفظة إلكترونية', FAWRY: 'فوري', OTHER: 'أخرى'
};
const methodLabel = (kind: string, provider?: string) =>
  kind === 'WALLET' && provider ? `${METHOD_AR.WALLET} (${PROVIDER_AR[provider] || provider})` : (METHOD_AR[kind] || KIND_AR[kind] || kind);
const needsAccountRef = (kind: string) => kind === 'BANK' || kind === 'WALLET' || kind === 'INSTAPAY';
const accountRefLabel = (kind: string, ar: boolean) =>
  kind === 'BANK' ? (ar ? 'رقم الحساب البنكي *' : 'Bank account number *')
    : kind === 'WALLET' || kind === 'INSTAPAY' ? (ar ? 'رقم المحفظة *' : 'Wallet number *')
      : (ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number');

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90dvh] flex flex-col shadow-2xl`}>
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
  const [methodLink, setMethodLink] = useState<{ container: CashContainer; methodCode: string; department: string } | null>(null);
  const [methods, setMethods] = useState<PaymentMethodLite[]>([]);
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
      setMsg(errMessage(e));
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

  const mainBox = boxes.find((b) => b.code === 'CB-MAIN');
  const departmentBoxes = boxes.filter((b) => b.code !== 'CB-MAIN');
  const activeBoxes = departmentBoxes.filter((b) => b.is_active === 1);
  const currencyOptions = [...new Set([cur, ...containers.map((c) => c.currency)].filter(Boolean))];
  const sameMethodCurrencyCount = (kind: string, currency: string, boxIds: number[], exceptId?: number) =>
    containers.filter((c) => c.is_active === 1 && c.id !== exceptId && METHOD_AR[c.kind] === METHOD_AR[kind] && c.currency === currency && c.portions.some((pt) => boxIds.includes(pt.box_id))).length;
  const safePortionTotals = (boxId: number) => {
    const byCur = new Map<string, number>();
    containers.filter((c) => c.is_active === 1).forEach((c) => {
      const pt = c.portions.find((x) => x.box_id === boxId);
      if (pt) byCur.set(c.currency, (byCur.get(c.currency) || 0) + pt.balance);
    });
    return [...byCur.entries()].filter(([, v]) => Math.abs(v) > 0.005).map(([cc, v]) => fmtMoney(v, cc)).join(' + ') || fmtMoney(0, cur);
  };
  const grandBase = totals?.grand_total_base ?? 0;

  const say = (text: string, kind: 'ok' | 'err') => { setMsg(text); setMsgKind(kind); };

  const doCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createForm) return;
    if (createForm.boxIds.length === 0 || createForm.boxIds.some((id) => boxes.find((b) => b.id === id)?.code === 'CB-MAIN')) { setModalErr(ar ? 'اختر خزنة قسم واحدة على الأقل — الخزنة الرئيسية أم تجميع وعرض فقط، الحاوية ما تسكنش فيها' : 'Pick at least one department safe — the mother is aggregate/display only'); return; }
    if (createForm.kind === 'WALLET' && !createForm.provider) { setModalErr(ar ? 'المحفظة تتطلب تحديد مزود الخدمة' : 'A wallet needs a provider'); return; }
    if (needsAccountRef(createForm.kind) && !createForm.accountRef.trim()) { setModalErr(ar ? (createForm.kind === 'BANK' ? 'حساب البنك لازم برقمه — اكتب رقم الحساب البنكي' : 'المحفظة لازم برقمها — اكتب رقم المحفظة') : 'A bank account / wallet must carry its number'); return; }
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
      say(ar ? `تم إنشاء حاوية ${createForm.nameAr} وربطها بطريقة «${methodLabel(createForm.kind, createForm.provider)}» بعملة ${createForm.currency} في خزنة قسمها — وتنعكس في الأم` : `Container ${createForm.nameAr} created and linked to its method+currency`, 'ok');
      await load();
    } catch (err) {
      setModalErr(errMessage(err));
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
      setModalErr(errMessage(err));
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
      setModalErr(errMessage(err));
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
      setModalErr(errMessage(err));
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
      setModalErr(errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Manager stops/reactivates a container from its row (server
  // refuses stopping a nonzero container — reason shown on the page).
  const doToggleActive = async (c: CashContainer) => {
    setBusy(true);
    try {
      await apiFetch(`/api/cash/containers/${c.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: c.is_active !== 1 })
      });
      say(ar ? (c.is_active === 1 ? `تم إيقاف حاوية ${c.name_ar} — ما تظهرش في التحصيل وتاريخها محفوظ` : `تم تفعيل حاوية ${c.name_ar}`) : `Container ${c.code} updated`, 'ok');
      await load();
    } catch (err) {
      say(errMessage(err), 'err');
    } finally {
      setBusy(false);
    }
  };

  // Manager links method+currency: the container (its currency is
  // fixed) joins a payment method for one department. Creating a
  // container already links it by kind; this adds/removes a
  // department link explicitly. Server requires admin.settings —
  // a refusal is shown inside the popup beside the button.
  const loadMethods = async (department: string) => {
    const out = await apiFetch<{ methods: PaymentMethodLite[] }>(`/api/payment-methods?department=${encodeURIComponent(department)}`);
    setMethods(out.methods || []);
    return out.methods || [];
  };
  const openMethodLink = async (c: CashContainer) => {
    setModalErr('');
    const safeDept = boxes.find((b) => c.portions.some((pt) => pt.box_id === b.id))?.department || '';
    const department = (LINK_DEPARTMENTS as readonly string[]).includes(safeDept) ? safeDept : 'FRONT_DESK';
    setMethodLink({ container: c, methodCode: '', department });
    try {
      const list = await loadMethods(department);
      const linked = list.find((m) => (m.containers || []).some((x) => (x.container_id ?? x.id) === c.id));
      setMethodLink({ container: c, methodCode: linked?.code || '', department });
    } catch (err) {
      setModalErr(errMessage(err));
    }
  };
  const doMethodLink = async (linked: boolean) => {
    if (!methodLink || !methodLink.methodCode) { setModalErr(ar ? 'اختر طريقة الدفع الأول' : 'Pick the payment method first'); return; }
    setBusy(true);
    setModalErr('');
    try {
      const out = await apiFetch<{ methods: PaymentMethodLite[] }>('/api/payment-methods/links', {
        method: 'POST',
        body: JSON.stringify({ methodCode: methodLink.methodCode, department: methodLink.department, containerId: methodLink.container.id, linked })
      });
      setMethods(out.methods || []);
      say(ar
        ? (linked
          ? `تم ربط حاوية ${methodLink.container.name_ar} بطريقة «${METHOD_CODE_AR[methodLink.methodCode] || methodLink.methodCode}» بعملة ${methodLink.container.currency} لقسم ${LINK_DEPT_AR[methodLink.department]}`
          : `تم فك ربط حاوية ${methodLink.container.name_ar} عن طريقة «${METHOD_CODE_AR[methodLink.methodCode] || methodLink.methodCode}» لقسم ${LINK_DEPT_AR[methodLink.department]}`)
        : `Method link ${linked ? 'added' : 'removed'} for ${methodLink.container.code}`, 'ok');
      setMethodLink(null);
      await load();
    } catch (err) {
      setModalErr(errMessage(err));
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
        </div>
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {/* Grand total strip — shared counted once */}
      <div className="shrink-0 rounded-2xl text-white px-4 py-3 flex flex-wrap items-center gap-4 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
        <div>
          <div className="text-[11px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'الخزنة الرئيسية الأم — تجميع وعرض فقط (المشترك مرة واحدة)' : 'Main treasury (mother) — aggregate & display only (shared counted once)'}</div>
          <div className="text-3xl font-black leading-tight">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
        </div>
        <div className="text-[11px] text-slate-300 max-w-[260px] leading-relaxed hidden xl:block">
          {ar ? 'الأم ما بتستقبلش فلوس: جوّاها خزن الأقسام، وكل حاوية ساكنة في خزنة قسمها بطريقة+عملة، وإجماليها مجموع حصصها وينعكس في الأم مرة واحدة.' : 'The mother receives no money: department safes sit inside her, each container lives in its safe by method+currency, its total is the sum of portions, reflected once in the mother.'}
        </div>
        <div className="flex gap-2 ms-auto flex-wrap">
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{containers.filter((c) => c.is_active === 1).length}</b> {ar ? 'حاوية نشطة' : 'active containers'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20 text-center"><b>{activeBoxes.length}</b> {ar ? 'خزنة قسم نشطة' : 'active department safes'}</span>
          {(totals?.by_currency || []).map((t) => (
            <span key={t.currency} className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20 text-center"><b>{fmtMoney(t.total, '')}</b> {t.currency}</span>
          ))}
        </div>
      </div>

      {/* جوّه الأم: خزن الأقسام بإجمالي حصص حاويات كل واحدة */}
      <div className="shrink-0 flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
        <span className="text-slate-500">{ar ? 'الأم ← خزن الأقسام:' : 'Mother → department safes:'}</span>
        {departmentBoxes.map((b) => (
          <span key={b.id} className={`px-2 py-1 rounded-lg border bg-white dark:bg-slate-900 ${b.is_active === 0 ? 'opacity-55' : ''}`}>
            {ar ? b.name_ar : b.name_en}{b.department ? ` (${LINK_DEPT_AR[b.department] || b.department})` : ''}: <span className="font-mono">{safePortionTotals(b.id)}</span>
            {b.account_ref ? <span className="text-sky-700 dark:text-sky-300" dir="ltr"> • {b.account_ref}</span> : null}
            {b.is_active === 0 ? (ar ? ' • موقوفة' : ' • stopped') : ''}
          </span>
        ))}
        {departmentBoxes.length === 0 && <span className="text-rose-600">{ar ? 'لا توجد خزن أقسام — المدير يضيفها من صفحة الخزينة أولًا' : 'No department safes yet'}</span>}
        {mainBox && <span className="ms-auto text-slate-400">{ar ? 'الحاوية ما تسكنش في الأم — تسكن في خزنة قسمها' : 'A container never lives in the mother'}</span>}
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
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الطريقة + العملة' : 'Method + currency'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet no.'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الإجمالي' : 'Total'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الحصص في خزن الأقسام' : 'Portions per department safe'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'الحالة' : 'Status'}</th>
                <th className="text-start px-3 py-2 font-extrabold">{ar ? 'إجراءات' : 'Actions'}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((c) => (
                <tr key={c.id} className="border-b border-slate-100 dark:border-slate-800 align-top">
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1.5 font-extrabold">{kindIcon(c.kind)}<span>{ar ? c.name_ar : c.name_en}</span></div>
                    <div className="text-[11px] text-slate-500 font-bold">{c.code}</div>
                  </td>
                  <td className="px-3 py-2 font-bold">{methodLabel(c.kind, c.provider)} • {c.currency}
                    {c.is_shared === 1 && <span className="block text-[10px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'مشتركة بين خزن أقسام' : 'Shared across safes'}</span>}
                    {sameMethodCurrencyCount(c.kind, c.currency, c.portions.map((pt) => pt.box_id), c.id) > 0 && c.is_active === 1 && <span className="block text-[10px] font-bold text-amber-700">{ar ? 'فيه غيرها بنفس الطريقة+العملة — اختيار إضافي عند التحصيل' : 'Another shares method+currency — extra choice at payment'}</span>}
                  </td>
                  <td className="px-3 py-2 font-bold">{c.account_ref ? <span dir="ltr" className="text-sky-700 dark:text-sky-300">{c.account_ref}</span> : <span className="text-slate-400">—</span>}</td>
                  <td className="px-3 py-2 font-black text-sm">{fmtMoney(c.total, c.currency)}</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {c.portions.map((p) => (
                        <span key={p.box_id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-bold">
                          {p.box_code === 'CB-MAIN' ? (ar ? 'حصة عامة عند الأم' : 'General portion at mother') : p.box_code}: {fmtMoney(p.balance, '')}
                          {p.box_code !== 'CB-MAIN' && (
                          <button
                            title={ar ? `فك الربط عن ${p.box_name_ar}` : `Unlink from ${p.box_name_ar}`}
                            onClick={() => { setModalErr(''); setUnlinkTarget({ container: c, portion: p }); }}
                            className="text-rose-600 hover:text-rose-800 font-black leading-none"
                          >
                            ×
                          </button>
                          )}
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
                        title={ar ? 'ربط طريقة+عملة بقسم (مدير)' : 'Link method+currency to a department (manager)'}
                        onClick={() => openMethodLink(c)}
                        className="px-2 py-1.5 rounded-lg border hover:border-amber-400 font-bold text-[11px]"
                      >
                        {ar ? 'ربط طريقة' : 'Link method'}
                      </button>
                      <button
                        title={c.is_active === 1 ? (ar ? 'إيقاف الحاوية (مدير)' : 'Stop container (manager)') : (ar ? 'تفعيل الحاوية (مدير)' : 'Reactivate container (manager)')}
                        disabled={busy}
                        onClick={() => doToggleActive(c)}
                        className="p-1.5 rounded-lg border hover:border-rose-400 text-rose-600 font-bold disabled:opacity-40"
                      >
                        <Power className="w-3.5 h-3.5" />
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
                <label className={labelCls}>{ar ? 'طريقة الدفع (نوع الحاوية) *' : 'Payment method (container kind) *'}</label>
                <select value={createForm.kind} onChange={(e) => setCreateForm({ ...createForm, kind: e.target.value, provider: e.target.value === 'INSTAPAY' ? 'INSTAPAY' : e.target.value === 'WALLET' ? createForm.provider : '' })} className={inputCls}>
                  {CONTAINER_KINDS.map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'العملة *' : 'Currency *'}</label>
                <select value={createForm.currency} onChange={(e) => setCreateForm({ ...createForm, currency: e.target.value })} className={inputCls}>
                  {currencyOptions.map((cc) => <option key={cc} value={cc}>{cc}</option>)}
                </select>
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
                <label className={labelCls}>{accountRefLabel(createForm.kind, ar)}</label>
                <input value={createForm.accountRef} onChange={(e) => setCreateForm({ ...createForm, accountRef: e.target.value })} className={inputCls} placeholder="0100xxxxxxx" dir="ltr" />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                <input type="number" step="0.01" min="0" value={createForm.openingBalance} onChange={(e) => setCreateForm({ ...createForm, openingBalance: e.target.value })} className={inputCls} />
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'إذا كان أكبر من صفر يُرحَّل قيد افتتاحي متوازن، ويجلس المبلغ حصةً في أول خزنة قسم مختارة وينعكس في الأم.' : 'If above zero, a balanced opening journal is posted and the money sits as a portion in the first selected department safe.'}</p>
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'خزنة القسم التي تسكن فيها * (الأم عرض فقط)' : 'Department safe it lives in * (mother is display only)'}</label>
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
                  ? 'اختر خزنة قسم واحدة لحاوية عادية، أو أكثر لحاوية مشتركة — لكل خزنة حصتها، والإجمالي مجموع الحصص ويُحسب مرة واحدة في الأم.'
                  : 'One department safe for a normal container, several for a shared one — each safe holds its portion; counted once in the mother.'}
              </p>
              {activeBoxes.length === 0 && <p className="text-[11px] font-bold text-rose-600 mt-1">{ar ? 'لا توجد خزنة قسم نشطة — المدير يضيف خزنة قسم من صفحة الخزينة أولًا.' : 'No active department safe — add one from the Cash page first.'}</p>}
              <div className="mt-2 rounded-lg border border-[#c9a227]/60 bg-amber-50/60 dark:bg-amber-950/30 px-3 py-2 font-bold">
                {ar
                  ? `الربط: «${methodLabel(createForm.kind, createForm.provider)} • ${createForm.currency}» — ${sameMethodCurrencyCount(createForm.kind, createForm.currency, createForm.boxIds) > 0 ? 'فيه حاوية تانية بنفس الطريقة+العملة، فعند التحصيل هيظهر اختيار إضافي بينهم برقم الحساب/المحفظة' : 'دي الحاوية الوحيدة للطريقة+العملة دي، فهتتاخد تلقائيًا عند التحصيل من غير اختيار إضافي'}.`
                  : `Link: “${methodLabel(createForm.kind, createForm.provider)} • ${createForm.currency}” — ${sameMethodCurrencyCount(createForm.kind, createForm.currency, createForm.boxIds) > 0 ? 'another container shares method+currency, so payment shows an extra choice' : 'the only one for this method+currency, taken automatically'}.`}
              </div>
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
                <label className={labelCls}>{accountRefLabel(editForm.kind, ar)}</label>
                <input value={editForm.accountRef} onChange={(e) => setEditForm({ ...editForm, accountRef: e.target.value })} className={inputCls} dir="ltr" />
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
                ? `الطريقة (${methodLabel(editForm.kind)}) والعملة (${editForm.currency}) والرصيد الافتتاحي (${fmtMoney(editForm.openingBalance, editForm.currency)}) لا تتغير بعد الإنشاء — لأن الحركات المالية مرتبطة بها. إيقاف حاوية برصيد غير صفر مرفوض من النظام.`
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
        <ModalShell title={`${ar ? 'ربط حاوية بخزنة قسم' : 'Link Container to a Department Safe'} — ${linkTarget.container.code}`} onClose={() => setLinkTarget(null)}>
          <form onSubmit={doLink} className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <div>
              <label className={labelCls}>{ar ? 'الحاوية' : 'Container'}</label>
              <p className="font-extrabold">{ar ? linkTarget.container.name_ar : linkTarget.container.name_en} — {fmtMoney(linkTarget.container.total, linkTarget.container.currency)}</p>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'خزنة القسم *' : 'Department safe *'}</label>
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

      {/* --- Manager: link method+currency to a department --- */}
      {methodLink && (
        <ModalShell title={`${ar ? 'ربط طريقة+عملة بقسم (مدير)' : 'Link method+currency to a department (manager)'} — ${methodLink.container.code}`} onClose={() => setMethodLink(null)}>
          <div className="space-y-3">
            {modalErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{modalErr}</div>}
            <p className="font-extrabold">
              {ar ? methodLink.container.name_ar : methodLink.container.name_en} — {methodLabel(methodLink.container.kind, methodLink.container.provider)} • {methodLink.container.currency}
              {methodLink.container.account_ref ? <span className="text-sky-700 dark:text-sky-300"> • <span dir="ltr">{methodLink.container.account_ref}</span></span> : null}
              {' — '}{fmtMoney(methodLink.container.total, methodLink.container.currency)}
            </p>
            <div>
              <label className={labelCls}>{ar ? 'القسم *' : 'Department *'}</label>
              <select
                value={methodLink.department}
                onChange={async (e) => {
                  const department = e.target.value;
                  setMethodLink({ ...methodLink, department, methodCode: '' });
                  setModalErr('');
                  try {
                    const list = await loadMethods(department);
                    const linked = list.find((m) => (m.containers || []).some((x) => (x.container_id ?? x.id) === methodLink.container.id));
                    setMethodLink({ container: methodLink.container, department, methodCode: linked?.code || '' });
                  } catch (err) { setModalErr(errMessage(err)); }
                }}
                className={inputCls}
              >
                {LINK_DEPARTMENTS.map((d) => <option key={d} value={d}>{LINK_DEPT_AR[d]}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'طريقة الدفع *' : 'Payment method *'}</label>
              <select value={methodLink.methodCode} onChange={(e) => setMethodLink({ ...methodLink, methodCode: e.target.value })} className={inputCls}>
                <option value="">{ar ? '— اختر الطريقة' : '— Select method'}</option>
                {methods.map((m) => {
                  const linkedHere = (m.containers || []).some((x) => (x.container_id ?? x.id) === methodLink.container.id);
                  const others = (m.containers || []).filter((x) => (x.container_id ?? x.id) !== methodLink.container.id && x.currency === methodLink.container.currency).length;
                  return (
                    <option key={m.code} value={m.code}>
                      {METHOD_CODE_AR[m.code] || m.name_ar || m.code}{linkedHere ? (ar ? ' ✓ مرتبطة' : ' ✓ linked') : ''}{others > 0 ? (ar ? ` • فيه ${others} حاوية تانية بنفس العملة` : ` • ${others} other container(s) same currency`) : ''}
                    </option>
                  );
                })}
              </select>
            </div>
            <ul className="list-disc ps-5 space-y-1 text-slate-600 dark:text-slate-300 font-semibold">
              <li>{ar ? 'عملة الحاوية ثابتة — الربط بيخلي الطريقة+العملة دي تظهر في تحصيل القسم ده بس، والعملة اللي ما لهاش حاوية مرتبطة ما تظهرش.' : 'The container currency is fixed — linking makes this method+currency appear in that department’s payments only.'}</li>
              <li>{ar ? 'لو دي الحاوية الوحيدة للطريقة+العملة في القسم هتتاخد تلقائيًا من غير اختيار إضافي؛ الاختيار الإضافي بيظهر بس عند تعدد الحاويات، وبيتميز برقم الحساب/المحفظة.' : 'The only container for method+currency is taken automatically; an extra choice appears only with several, told apart by account/wallet number.'}</li>
              <li>{ar ? 'الربط ما بيحركش فلوس ولا بيغير حصص الخزن — الحركة تتسجل في حاوية خزنة القسم وتنعكس في الأم.' : 'Linking moves no money and changes no portions.'}</li>
            </ul>
            <div className="flex justify-end gap-2">
              <button onClick={() => setMethodLink(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={() => doMethodLink(false)} disabled={busy || !methodLink.methodCode} className="px-4 py-2 rounded border border-rose-300 text-rose-700 font-bold disabled:opacity-40">{ar ? 'فك الربط' : 'Unlink'}</button>
              <button onClick={() => doMethodLink(true)} disabled={busy || !methodLink.methodCode} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'ربط الطريقة+العملة' : 'Link method+currency'}</button>
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  );
};
