import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Receipt, Plus, UtensilsCrossed, Wrench, Home, Search, Eye, X, AlertTriangle,
  CheckCircle2, ImagePlus, ClipboardPaste, Trash2, Pencil, Loader2, FileText,
  Sparkles, Info, CalendarClock, Banknote, ChevronDown
} from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination } from '../components/Pagination';
import { fetchStoredFileObjectUrl, openStoredFile } from '../lib/storedFile';

// ===== Expenses — مصروفات الفندق =====
// Three fully separate sections (BUFFET / OPERATIONS / FIXED), each with
// its own list, filters and totals. Recording never posts to the GL:
// every expense is PENDING until it is confirmed in the Approvals Center
// as a "سند صرف" (EXPENSE_PAYMENT) — this page shows status only and
// never approves/rejects inline. Amounts are BASE CURRENCY ONLY — no FX,
// no currency picker (guest currency exchange is a separate feature).
// Evidence is mandatory: a receipt photo if one exists, otherwise a
// written no-receipt reason (min 10 chars); receipt mandatory above an
// OPTIONAL threshold (OFF by default — "بدون حد" — set it in Settings to
// enable it), and an OPTIONAL per-expense cap for receptionists (also OFF
// by default). Fixed expenses are monthly templates that
// generate PENDING drafts — never auto-posted.

type Section = 'BUFFET' | 'OPERATIONS' | 'FIXED';
type ExpenseStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

type Expense = {
  id: number;
  voucher_number: string;
  section: Section;
  category_id: number | null;
  category_name_ar: string;
  amount: number;
  currency: string;
  container_id: number | null;
  container_name: string;
  box_name: string;
  payee: string;
  expense_date: string;
  notes: string;
  receipt_path: string | null;
  no_receipt_reason: string | null;
  status: ExpenseStatus;
  recorded_by: number | null;
  recorded_by_name: string;
  approved_by_name: string | null;
  created_at: string;
  journal_entry_id: number | null;
  duplicate_warning: number;
};

type Category = { id: number; name_ar: string; gl_account_id: number | null };

type ExpenseTemplate = {
  id: number;
  name_ar: string;
  category_id: number | null;
  amount: number;
  day_of_month: number;
  container_id: number | null;
  active: number;
};

type ContainerLite = {
  id: number;
  name_ar: string;
  name_en: string;
  currency: string;
  is_active: number;
  boxes: Array<{ box_id: number; box_name_ar: string; is_primary: number }>;
};

type Summary = {
  bySection: Array<{ section: string; total: number }> | Record<string, number> | null;
  byCategory: Array<{ category_id: number; category_name_ar: string; total: number }>;
  monthTotal: number;
};

const SECTIONS: Section[] = ['BUFFET', 'OPERATIONS', 'FIXED'];
const SECTION_AR: Record<Section, string> = {
  BUFFET: 'مصروفات البوفيه',
  OPERATIONS: 'مصروفات التشغيل',
  FIXED: 'مصروفات ثابتة'
};
const SECTION_SHORT: Record<Section, string> = {
  BUFFET: 'البوفيه',
  OPERATIONS: 'التشغيل',
  FIXED: 'ثابتة'
};
const SECTION_ICON: Record<Section, React.ReactNode> = {
  BUFFET: <UtensilsCrossed className="w-4 h-4" />,
  OPERATIONS: <Wrench className="w-4 h-4" />,
  FIXED: <Home className="w-4 h-4" />
};
const STATUS_AR: Record<ExpenseStatus, string> = {
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمد',
  REJECTED: 'مرفوض'
};
const statusChip = (s: ExpenseStatus) =>
  s === 'APPROVED'
    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
    : s === 'REJECTED'
      ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
      : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300';

const PAGE_SIZE = 10;

type Filters = { status: string; categoryId: string; recorderId: string; from: string; to: string; q: string };
const emptyFilters = (): Filters => ({ status: '', categoryId: '', recorderId: '', from: '', to: '' , q: '' });

const inputCls = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[94vh] flex flex-col shadow-2xl`}>
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-4 space-y-2.5 text-xs flex-1">{children}</div>
      </div>
    </div>
  );
}

// Compress a receipt photo client-side to ~1280px max dimension JPEG ~70%
// before upload (same rule as payment proofs: ~200KB each, Supabase
// Storage bucket later — the DB stores only the path).
async function compressImage(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file);
  const max = 1280;
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('تعذّر معالجة الصورة');
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('تعذّر ضغط الصورة'))), 'image/jpeg', 0.7)
  );
}

const todayStr = () => new Date().toISOString().slice(0, 10);
const monthStr = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const fmtDate = (d: string) => (d || '').slice(0, 10);

export const ExpensesPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const baseCur = property?.currency || 'EGP';

  const [month, setMonth] = useState(monthStr());
  const [tab, setTab] = useState<Section>('OPERATIONS');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  // Filters + page are kept PER TAB so switching tabs never loses them.
  const [filters, setFilters] = useState<Record<Section, Filters>>({
    BUFFET: emptyFilters(),
    OPERATIONS: emptyFilters(),
    FIXED: emptyFilters()
  });
  const [pages, setPages] = useState<Record<Section, number>>({ BUFFET: 1, OPERATIONS: 1, FIXED: 1 });

  const [categories, setCategories] = useState<Record<Section, Category[]>>({ BUFFET: [], OPERATIONS: [], FIXED: [] });
  const [containers, setContainers] = useState<ContainerLite[]>([]);
  const [templates, setTemplates] = useState<ExpenseTemplate[]>([]);
  const [templatesOpen, setTemplatesOpen] = useState(true);

  // Rules from settings (GET /api/settings returns { settings: {...} }).
  // Both limits are OPTIONAL: null = OFF ("بدون حد"), the default. A
  // stored 0 also means OFF. Only a positive number enforces a limit.
  const [receiptThreshold, setReceiptThreshold] = useState<number | null>(null);
  const [receptionistCap, setReceptionistCap] = useState<number | null>(null);

  const [detail, setDetail] = useState<Expense | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [templateForm, setTemplateForm] = useState<ExpenseTemplate | { id: 0 } | null>(null);
  const [generating, setGenerating] = useState(false);

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const f = filters[tab];
  const page = pages[tab];
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const sectionTotal = (s: Section): number => {
    const bs = summary?.bySection;
    if (!bs) return 0;
    if (Array.isArray(bs)) return bs.find((x) => x.section === s)?.total ?? 0;
    return (bs as Record<string, number>)[s] ?? 0;
  };

  const loadSummary = useCallback(async () => {
    try {
      const s = await apiFetch<Summary>(`/api/expenses/summary?month=${month}`);
      setSummary(s);
    } catch { /* totals strip stays empty; the list still loads */ }
  }, [month]);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams({
        section: tab,
        page: String(page),
        pageSize: String(PAGE_SIZE)
      });
      if (f.status) q.set('status', f.status);
      if (f.categoryId) q.set('categoryId', f.categoryId);
      if (f.recorderId) q.set('recorderId', f.recorderId);
      if (f.from) q.set('from', f.from);
      if (f.to) q.set('to', f.to);
      if (f.q.trim()) q.set('q', f.q.trim());
      const res = await apiFetch<{ expenses: Expense[]; total: number; page: number; pageSize: number }>(
        `/api/expenses?${q.toString()}`
      );
      setExpenses(res.expenses || []);
      setTotal(res.total || 0);
    } catch (err) {
      flash((err as Error).message, 'err');
      setExpenses([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [tab, page, f]);

  const loadCategories = useCallback(async (section: Section) => {
    try {
      const res = await apiFetch<{ categories: Category[] }>(`/api/expenses/categories?section=${section}`);
      setCategories((prev) => ({ ...prev, [section]: res.categories || [] }));
    } catch { /* category dropdown stays empty */ }
  }, []);

  const loadTemplates = useCallback(async () => {
    try {
      const res = await apiFetch<{ templates: ExpenseTemplate[] }>('/api/expenses/templates');
      setTemplates(res.templates || []);
    } catch { /* templates panel stays empty */ }
  }, []);

  // One-time lookups: containers (picker) + rules from settings.
  useEffect(() => {
    apiFetch<{ containers: ContainerLite[] }>('/api/cash/containers')
      .then((r) => setContainers((r.containers || []).filter((c) => c.is_active === 1)))
      .catch(() => undefined);
    apiFetch<Record<string, unknown>>('/api/settings')
      .then((s) => {
        const root = ((s as Record<string, unknown>).settings ?? s) as Record<string, unknown>;
        const pickNum = (keys: string[]): number | null => {
          for (const k of keys) {
            const v = root[k];
            if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
            if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) > 0) return Number(v);
          }
          return null;
        };
        const rt = pickNum(['expense_receipt_threshold', 'receipt_threshold', 'expense_receipt_threshold_egp']);
        const cap = pickNum(['expense_receptionist_cap', 'receptionist_expense_cap', 'expense_cap']);
        if (rt !== null) setReceiptThreshold(rt);
        if (cap !== null) setReceptionistCap(cap);
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary, refreshSignal]);

  useEffect(() => {
    loadList();
  }, [loadList, refreshSignal]);

  useEffect(() => {
    if (categories[tab].length === 0) loadCategories(tab);
  }, [tab, categories, loadCategories]);

  useEffect(() => {
    if (tab === 'FIXED') loadTemplates();
  }, [tab, loadTemplates]);

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((prev) => ({ ...prev, [tab]: { ...prev[tab], ...patch } }));
    setPages((prev) => ({ ...prev, [tab]: 1 }));
  };
  const switchTab = (s: Section) => setTab(s);

  // Recorders seen in the current page — the filter dropdown.
  const recorders = useMemo(() => {
    const map = new Map<number, string>();
    expenses.forEach((e) => {
      if (e.recorded_by != null && !map.has(e.recorded_by)) map.set(e.recorded_by, e.recorded_by_name || `#${e.recorded_by}`);
    });
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [expenses]);

  const containerOf = (id: number | null) => containers.find((c) => c.id === id);
  const boxHint = (c: ContainerLite | undefined) => {
    if (!c || !c.boxes?.length) return '';
    const prim = c.boxes.find((b) => b.is_primary === 1) || c.boxes[0];
    return prim.box_name_ar;
  };

  const generateMonth = async () => {
    setGenerating(true);
    try {
      const out = await apiFetch<{ created: number; skipped: number }>('/api/expenses/generate-month', {
        method: 'POST',
        body: JSON.stringify({ month })
      });
      flash(
        ar
          ? `تم إنشاء ${out.created} مصروفًا ثابتًا، تم تخطي ${out.skipped} (موجودة من قبل)`
          : `Created ${out.created} fixed expenses, skipped ${out.skipped} (already exist)`,
        'ok'
      );
      loadList();
      loadSummary();
    } catch (err) {
      flash((err as Error).message, 'err');
    } finally {
      setGenerating(false);
    }
  };

  const deleteTemplate = async (t: ExpenseTemplate) => {
    try {
      await apiFetch(`/api/expenses/templates/${t.id}`, { method: 'DELETE' });
      flash(ar ? 'تم حذف القالب' : 'Template deleted');
      loadTemplates();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const toggleTemplate = async (t: ExpenseTemplate) => {
    try {
      await apiFetch(`/api/expenses/templates/${t.id}`, {
        method: 'PUT',
        body: JSON.stringify({ active: t.active === 1 ? 0 : 1 })
      });
      loadTemplates();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const refreshAfterRecord = () => {
    loadList();
    loadSummary();
  };

  return (
    <div className="flex flex-col gap-2 min-h-0">
      {/* ===== Header ===== */}
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="font-extrabold text-lg text-slate-900 dark:text-white flex items-center gap-2">
          <Receipt className="w-5 h-5" style={{ color: '#c9a227' }} />
          {ar ? 'المصروفات' : 'Expenses'}
        </h2>
        <span className="text-[11px] text-slate-500 font-bold">
          {ar ? 'معتمدة فقط تُخصم من الأرصدة — الاعتماد من مركز الموافقات' : 'Approved only affect balances — approval happens in the Approvals Center'}
        </span>
        <div className="ms-auto flex items-center gap-2">
          <label className="flex items-center gap-1 text-xs font-bold text-slate-500">
            <CalendarClock className="w-4 h-4" />
            <input
              type="month"
              value={month}
              onChange={(e) => e.target.value && setMonth(e.target.value)}
              className={inputCls}
            />
          </label>
          {tab === 'FIXED' && (
            <button
              onClick={generateMonth}
              disabled={generating}
              className="px-3 py-1.5 rounded-lg border font-bold text-xs flex items-center gap-1 cursor-pointer disabled:opacity-50"
              style={{ borderColor: '#c9a227', color: '#8a6d1a' }}
            >
              {generating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              {ar ? 'توليد مصروفات الشهر' : 'Generate month expenses'}
            </button>
          )}
          <button
            onClick={() => setRecordOpen(true)}
            className="px-3 py-1.5 rounded-lg font-bold text-xs text-white flex items-center gap-1 cursor-pointer"
            style={{ background: '#0d2a45' }}
          >
            <Plus className="w-4 h-4" />
            {ar ? 'مصروف جديد' : 'New expense'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`rounded-lg px-3 py-1.5 text-xs font-bold flex items-center gap-2 ${msgKind === 'err' ? 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900' : 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900'}`}>
          {msgKind === 'err' ? <AlertTriangle className="w-4 h-4 shrink-0" /> : <CheckCircle2 className="w-4 h-4 shrink-0" />}
          <span className="flex-1">{msg}</span>
          <button onClick={() => setMsg('')} className="cursor-pointer shrink-0"><X className="w-4 h-4" /></button>
        </div>
      )}

      {/* ===== Monthly totals strip (approved only) — section cards switch tabs ===== */}
      <div className="grid grid-cols-4 gap-2">
        <div className="rounded-xl border-2 px-3 py-1.5 text-white" style={{ background: '#0d2a45', borderColor: '#0d2a45' }}>
          <div className="text-[11px] font-bold opacity-80">{ar ? 'إجمالي الشهر (معتمد فقط)' : 'Month total (approved only)'}</div>
          <div className="font-mono font-black text-base leading-tight">{fmtMoney(summary?.monthTotal ?? 0, baseCur)}</div>
        </div>
        {SECTIONS.map((s) => (
          <button
            key={s}
            onClick={() => switchTab(s)}
            className={`rounded-xl border-2 px-3 py-1.5 text-start cursor-pointer ${tab === s ? 'bg-amber-50 dark:bg-amber-900/20' : 'bg-white dark:bg-slate-900'}`}
            style={{ borderColor: tab === s ? '#c9a227' : undefined }}
          >
            <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <span style={{ color: '#c9a227' }}>{SECTION_ICON[s]}</span>
              {SECTION_AR[s]}
              {tab === s && <span className="text-[10px] px-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">{ar ? 'المعروض' : 'Shown'}</span>}
            </div>
            <div className="font-mono font-black text-base leading-tight">{fmtMoney(sectionTotal(s), baseCur)}</div>
          </button>
        ))}
      </div>

      {/* ===== Tabs ===== */}
      <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-slate-800 p-1">
        {SECTIONS.map((s) => (
          <button
            key={s}
            onClick={() => switchTab(s)}
            className={`flex-1 px-2 py-1.5 rounded-lg text-xs font-extrabold flex items-center justify-center gap-1.5 cursor-pointer ${tab === s ? 'text-white shadow' : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700'}`}
            style={tab === s ? { background: '#0d2a45' } : undefined}
          >
            {SECTION_ICON[s]}
            {SECTION_AR[s]}
          </button>
        ))}
        <span className="hidden md:flex items-center gap-1 text-[11px] text-slate-500 font-bold px-2">
          <Info className="w-3.5 h-3.5" />
          {ar ? 'الاعتماد يتم من مركز الموافقات (سند صرف)' : 'Approval happens in the Approvals Center (expense voucher)'}
        </span>
      </div>

      {/* ===== Filters row (per tab) ===== */}
      <div className="flex items-center gap-1.5 flex-wrap">
        <select value={f.status} onChange={(e) => setFilter({ status: e.target.value })} className={inputCls}>
          <option value="">{ar ? 'الحالة: الكل' : 'Status: All'}</option>
          <option value="PENDING_APPROVAL">{STATUS_AR.PENDING_APPROVAL}</option>
          <option value="APPROVED">{STATUS_AR.APPROVED}</option>
          <option value="REJECTED">{STATUS_AR.REJECTED}</option>
        </select>
        <select value={f.categoryId} onChange={(e) => setFilter({ categoryId: e.target.value })} className={inputCls}>
          <option value="">{ar ? 'الفئة: الكل' : 'Category: All'}</option>
          {categories[tab].map((c) => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
        </select>
        <select value={f.recorderId} onChange={(e) => setFilter({ recorderId: e.target.value })} className={inputCls}>
          <option value="">{ar ? 'المسجِّل: الكل' : 'Recorder: All'}</option>
          {recorders.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <input type="date" value={f.from} onChange={(e) => setFilter({ from: e.target.value })} className={inputCls} title={ar ? 'من تاريخ' : 'From'} />
        <span className="text-slate-400 text-xs">←</span>
        <input type="date" value={f.to} onChange={(e) => setFilter({ to: e.target.value })} className={inputCls} title={ar ? 'إلى تاريخ' : 'To'} />
        <div className="relative flex-1 min-w-[140px]">
          <Search className="w-3.5 h-3.5 absolute start-2 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={f.q}
            onChange={(e) => setFilter({ q: e.target.value })}
            placeholder={ar ? 'بحث باسم المستفيد…' : 'Search payee…'}
            className={`${inputCls} w-full ps-7`}
          />
        </div>
      </div>

      {/* ===== Fixed tab: templates beside the list ===== */}
      <div className={tab === 'FIXED' ? 'grid grid-cols-[300px_1fr] gap-2 min-h-0' : 'min-h-0'}>
        {tab === 'FIXED' && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex flex-col min-h-0">
            <button onClick={() => setTemplatesOpen(!templatesOpen)} className="px-2.5 py-1.5 flex items-center gap-1.5 font-extrabold text-xs cursor-pointer text-start">
              <CalendarClock className="w-4 h-4" style={{ color: '#c9a227' }} />
              {ar ? 'قوالب المصروفات الثابتة' : 'Fixed expense templates'}
              <span className="text-slate-400 font-bold">({templates.length})</span>
              <ChevronDown className={`w-4 h-4 ms-auto transition-transform ${templatesOpen ? '' : '-rotate-90'}`} />
            </button>
            {templatesOpen && (
              <div className="px-2 pb-2 space-y-1">
                {templates.length === 0 && (
                  <p className="text-[11px] text-slate-500 px-1 py-1">{ar ? 'لا توجد قوالب بعد — أضف الإيجار والرواتب والإنترنت والاشتراكات.' : 'No templates yet — add rent, salaries, internet, subscriptions.'}</p>
                )}
                {templates.slice(0, 8).map((t) => {
                  const cat = categories.FIXED.find((c) => c.id === t.category_id);
                  const cont = containerOf(t.container_id);
                  return (
                    <div key={t.id} className={`rounded-lg border px-2 py-1 flex items-center gap-1.5 text-[11px] ${t.active === 1 ? 'border-slate-200 dark:border-slate-700' : 'opacity-50 border-dashed'}`}>
                      <button
                        onClick={() => toggleTemplate(t)}
                        title={t.active === 1 ? (ar ? 'إيقاف' : 'Deactivate') : (ar ? 'تفعيل' : 'Activate')}
                        className={`w-7 h-4 rounded-full relative shrink-0 cursor-pointer ${t.active === 1 ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}`}
                      >
                        <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${t.active === 1 ? 'start-[15px]' : 'start-0.5'}`} />
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="font-extrabold truncate">{t.name_ar}</div>
                        <div className="text-slate-500 truncate">
                          {cat?.name_ar || '—'} • {ar ? `يوم ${t.day_of_month}` : `day ${t.day_of_month}`} • {cont?.name_ar || '—'}
                        </div>
                      </div>
                      <strong className="font-mono whitespace-nowrap">{fmtMoney(t.amount, baseCur)}</strong>
                      <button onClick={() => setTemplateForm(t)} title={ar ? 'تعديل' : 'Edit'} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"><Pencil className="w-3.5 h-3.5" /></button>
                      <button onClick={() => deleteTemplate(t)} title={ar ? 'حذف' : 'Delete'} className="p-1 rounded hover:bg-rose-50 dark:hover:bg-rose-900/30 text-rose-600 cursor-pointer shrink-0"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                  );
                })}
                {templates.length > 8 && (
                  <p className="text-[11px] text-slate-500 px-1">{ar ? `…و${templates.length - 8} قوالب أخرى` : `…and ${templates.length - 8} more templates`}</p>
                )}
                <button
                  onClick={() => setTemplateForm({ id: 0 })}
                  className="w-full px-2 py-1.5 rounded-lg border border-dashed font-bold text-xs flex items-center justify-center gap-1 cursor-pointer hover:border-amber-500 hover:text-amber-700 dark:hover:text-amber-400"
                  style={{ borderColor: '#c9a227' }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  {ar ? 'قالب جديد' : 'New template'}
                </button>
                <p className="text-[10px] text-slate-500 leading-snug px-1">
                  {ar
                    ? 'القوالب تولّد مسودات معلّقة فقط في أول الشهر — لا تُخصم من أي رصيد إلا بعد الاعتماد من مركز الموافقات.'
                    : 'Templates only generate pending drafts at the start of the month — nothing is deducted until approved in the Approvals Center.'}
                </p>
              </div>
            )}
          </div>
        )}

        {/* ===== List ===== */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex flex-col min-h-0">
          {/* header row */}
          <div className="hidden md:grid grid-cols-[86px_74px_1fr_1fr_92px_1.1fr_90px_96px_34px] gap-1 px-2.5 py-1.5 text-[11px] font-extrabold text-slate-500 border-b border-slate-100 dark:border-slate-800">
            <span>{ar ? 'السند' : 'Voucher'}</span>
            <span>{ar ? 'التاريخ' : 'Date'}</span>
            <span>{ar ? 'الفئة' : 'Category'}</span>
            <span>{ar ? 'المستفيد' : 'Payee'}</span>
            <span className="text-end">{ar ? 'المبلغ' : 'Amount'}</span>
            <span>{ar ? 'الحاوية / الخزنة' : 'Container / Box'}</span>
            <span>{ar ? 'المسجِّل' : 'Recorder'}</span>
            <span>{ar ? 'الحالة' : 'Status'}</span>
            <span />
          </div>
          {loading && (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" />
              {ar ? 'جارٍ التحميل…' : 'Loading…'}
            </div>
          )}
          {!loading && expenses.length === 0 && (
            <div className="py-6 text-center text-xs text-slate-500 font-bold">
              {ar ? 'لا توجد مصروفات مطابقة في هذا القسم' : 'No matching expenses in this section'}
            </div>
          )}
          {!loading && expenses.map((e) => (
            <button
              key={e.id}
              onClick={() => setDetail(e)}
              className="hidden md:grid grid-cols-[86px_74px_1fr_1fr_92px_1.1fr_90px_96px_34px] gap-1 items-center px-2.5 py-1.5 text-xs border-b border-slate-50 dark:border-slate-800/60 hover:bg-amber-50/50 dark:hover:bg-slate-800/50 cursor-pointer text-start"
            >
              <span className="font-mono font-bold" style={{ color: '#8a6d1a' }}>{e.voucher_number}</span>
              <span className="text-slate-500">{fmtDate(e.expense_date)}</span>
              <span className="font-bold truncate">{e.category_name_ar}</span>
              <span className="truncate">{e.payee}</span>
              <span className="font-mono font-black text-end">{fmtMoney(e.amount, e.currency || baseCur)}</span>
              <span className="truncate text-slate-500">{e.container_name}{e.box_name ? ` • ${e.box_name}` : ''}</span>
              <span className="truncate text-slate-500">{e.recorded_by_name}</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-extrabold text-center ${statusChip(e.status)}`}>
                {STATUS_AR[e.status]}
              </span>
              <span className="flex items-center justify-end gap-1">
                {e.duplicate_warning === 1 && (
                  <span title={ar ? 'يوجد مصروف بنفس المبلغ والفئة في نفس اليوم' : 'Same amount + category on the same day'}>
                    <AlertTriangle className="w-4 h-4 text-amber-500" />
                  </span>
                )}
                <Eye className="w-3.5 h-3.5 text-slate-400" />
              </span>
            </button>
          ))}
          {/* Mobile rows (stacked, compact) */}
          {!loading && expenses.map((e) => (
            <button
              key={`m-${e.id}`}
              onClick={() => setDetail(e)}
              className="md:hidden px-2.5 py-1.5 text-xs border-b border-slate-50 dark:border-slate-800/60 text-start space-y-0.5"
            >
              <div className="flex items-center gap-2">
                <span className="font-mono font-bold" style={{ color: '#8a6d1a' }}>{e.voucher_number}</span>
                <span className="font-bold truncate flex-1">{e.category_name_ar} — {e.payee}</span>
                <strong className="font-mono">{fmtMoney(e.amount, e.currency || baseCur)}</strong>
              </div>
              <div className="flex items-center gap-2 text-slate-500">
                <span>{fmtDate(e.expense_date)}</span>
                <span className="truncate">{e.container_name}{e.box_name ? ` • ${e.box_name}` : ''}</span>
                <span className={`ms-auto px-1.5 py-0.5 rounded-full text-[10px] font-extrabold ${statusChip(e.status)}`}>{STATUS_AR[e.status]}</span>
                {e.duplicate_warning === 1 && <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />}
              </div>
            </button>
          ))}
          {/* Pagination pinned at the bottom */}
          <div className="mt-auto px-2">
            <Pagination page={page} totalPages={totalPages} onPage={(p) => setPages((prev) => ({ ...prev, [tab]: p }))} total={total} perPage={PAGE_SIZE} lang={lang} />
          </div>
        </div>
      </div>

      {/* ===== Detail popup ===== */}
      {detail && (
        <ExpenseDetailModal
          expense={detail}
          ar={ar}
          baseCur={baseCur}
          onClose={() => setDetail(null)}
        />
      )}

      {/* ===== Record popup ===== */}
      {recordOpen && (
        <RecordExpenseModal
          ar={ar}
          baseCur={baseCur}
          section={tab}
          categories={categories}
          containers={containers}
          receiptThreshold={receiptThreshold}
          receptionistCap={receptionistCap}
          onLoadCategories={loadCategories}
          onClose={() => setRecordOpen(false)}
          onDone={refreshAfterRecord}
          flash={flash}
        />
      )}

      {/* ===== Template popup ===== */}
      {templateForm && (
        <TemplateModal
          ar={ar}
          baseCur={baseCur}
          initial={templateForm}
          categories={categories.FIXED}
          containers={containers}
          onClose={() => setTemplateForm(null)}
          onDone={() => { setTemplateForm(null); loadTemplates(); }}
          flash={flash}
        />
      )}
    </div>
  );
};

// ===== Detail popup =====
function ExpenseDetailModal({ expense: e, ar, baseCur, onClose }: {
  expense: Expense; ar: boolean; baseCur: string; onClose: () => void;
}) {
  const row = (k: string, v: React.ReactNode) => (
    <div className="flex justify-between gap-2 py-1 border-b border-slate-50 dark:border-slate-800/60 last:border-0">
      <span className="text-slate-500 font-bold">{k}</span>
      <span className="font-bold text-end break-words">{v}</span>
    </div>
  );
  return (
    <ModalShell title={`${ar ? 'تفاصيل المصروف' : 'Expense details'} — ${e.voucher_number}`} onClose={onClose}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${statusChip(e.status)}`}>{STATUS_AR[e.status]}</span>
        <span className="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
          {SECTION_AR[e.section]}
        </span>
        {e.duplicate_warning === 1 && (
          <span className="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5" />
            {ar ? 'يوجد مصروف بنفس المبلغ والفئة في نفس اليوم' : 'Same amount + category on the same day'}
          </span>
        )}
      </div>
      {row(ar ? 'الفئة' : 'Category', e.category_name_ar)}
      {row(ar ? 'المستفيد' : 'Payee', e.payee)}
      {row(ar ? 'المبلغ' : 'Amount', <span className="font-mono font-black text-base">{fmtMoney(e.amount, e.currency || baseCur)}</span>)}
      {row(ar ? 'الحاوية' : 'Container', `${e.container_name}${e.box_name ? ` • ${e.box_name}` : ''}`)}
      {row(ar ? 'التاريخ' : 'Date', fmtDate(e.expense_date))}
      {row(ar ? 'سجّله' : 'Recorded by', `${e.recorded_by_name} • ${fmtDate(e.created_at)}`)}
      {row(ar ? 'اعتمده' : 'Approved by', e.approved_by_name || '—')}
      {row(ar ? 'قيد اليومية' : 'Journal entry', e.journal_entry_id ? `#${e.journal_entry_id}` : (ar ? 'لم يُرحَّل بعد (بانتظار الاعتماد)' : 'Not posted yet (pending approval)'))}
      {e.notes && row(ar ? 'ملاحظات' : 'Notes', e.notes)}
      <div className="pt-1">
        <div className="font-extrabold text-slate-600 dark:text-slate-300 mb-1 flex items-center gap-1">
          <FileText className="w-4 h-4" />
          {ar ? 'الدليل (الإثبات)' : 'Evidence'}
        </div>
        {e.receipt_path ? (
          <ReceiptImage storageKey={e.receipt_path} ar={ar} />
        ) : (
          <p className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/60 px-2.5 py-2 text-amber-800 dark:text-amber-200 font-bold">
            {ar ? 'لا يوجد إيصال — السبب المكتوب: ' : 'No receipt — written reason: '}{e.no_receipt_reason || '—'}
          </p>
        )}
      </div>
      <p className="rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 px-2.5 py-2 text-slate-500 font-bold">
        {ar
          ? 'الاعتماد أو الرفض يتم من مركز الموافقات (سند صرف) — هذه الصفحة للعرض والتسجيل فقط، والمصروف المعلّق لا يخصم من أي رصيد.'
          : 'Approval or rejection happens in the Approvals Center (expense voucher) — this page is for viewing and recording only, and a pending expense never deducts from any balance.'}
      </p>
    </ModalShell>
  );
}

// Receipt evidence image: fetched through the auth-gated file proxy
// (a bare <img src> cannot send the Bearer token). PDFs open in a tab.
function ReceiptImage({ storageKey, ar }: { storageKey: string; ar: boolean }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const isPdf = storageKey.toLowerCase().endsWith('.pdf');
  useEffect(() => {
    if (isPdf) return;
    let alive = true;
    let objectUrl = '';
    (async () => {
      try {
        objectUrl = await fetchStoredFileObjectUrl(storageKey);
        if (alive) setUrl(objectUrl);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [storageKey, isPdf]);
  if (isPdf) {
    return (
      <button
        type="button"
        onClick={() => { void openStoredFile(storageKey).catch(() => setFailed(true)); }}
        className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-bold inline-flex items-center gap-1"
      >
        <FileText className="w-3.5 h-3.5" /> {ar ? 'عرض الإيصال (PDF)' : 'View receipt (PDF)'}
      </button>
    );
  }
  if (failed) {
    return <p className="text-rose-600 font-bold">{ar ? 'تعذّر تحميل صورة الإيصال' : 'Receipt photo failed to load'}</p>;
  }
  if (!url) return <p className="text-slate-400 font-bold">{ar ? 'جاري تحميل الإيصال...' : 'Loading receipt...'}</p>;
  return (
    <img src={url} alt={ar ? 'صورة الإيصال' : 'Receipt photo'} className="max-h-56 w-full object-contain rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800" />
  );
}

// ===== Record popup =====
function RecordExpenseModal({ ar, baseCur, section, categories, containers, receiptThreshold, receptionistCap, onLoadCategories, onClose, onDone, flash }: {
  ar: boolean;
  baseCur: string;
  section: Section;
  categories: Record<Section, Category[]>;
  containers: ContainerLite[];
  receiptThreshold: number | null;
  receptionistCap: number | null;
  onLoadCategories: (s: Section) => void;
  onClose: () => void;
  onDone: () => void;
  flash: (text: string, kind?: 'ok' | 'err') => void;
}) {
  const [sec, setSec] = useState<Section>(section);
  const [categoryId, setCategoryId] = useState('');
  const [containerId, setContainerId] = useState('');
  const [amount, setAmount] = useState('');
  const [payee, setPayee] = useState('');
  const [date, setDate] = useState(todayStr());
  const [notes, setNotes] = useState('');
  const [receiptPath, setReceiptPath] = useState('');
  const [receiptPreview, setReceiptPreview] = useState('');
  const [noReceiptReason, setNoReceiptReason] = useState('');
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ voucher: string; duplicate: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (categories[sec].length === 0) onLoadCategories(sec);
    setCategoryId('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sec]);

  const amt = Number(amount);
  const receiptRequired = receiptThreshold !== null && Number.isFinite(amt) && amt >= receiptThreshold;
  const reasonOk = noReceiptReason.trim().length >= 10;

  const uploadReceiptFile = async (file: File) => {
    setUploading(true);
    setError('');
    try {
      const blob = await compressImage(file);
      const fd = new FormData();
      fd.append('file', blob, 'receipt.jpg');
      const out = await apiFetch<{ path: string }>('/api/expenses/receipts', { method: 'POST', body: fd });
      setReceiptPath(out.path);
      setReceiptPreview(URL.createObjectURL(blob));
    } catch (err) {
      // Server errors are shown verbatim (Arabic) — never swallowed.
      setError((err as Error).message);
    } finally {
      setUploading(false);
    }
  };

  // Paste a receipt photo straight from WhatsApp (Ctrl+V) — the main
  // proof channel: the guest/employee copies the screenshot, no file
  // needs saving first.
  const onPaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void uploadReceiptFile(file);
        }
        return;
      }
    }
  };

  const submit = async () => {
    setError('');
    if (!categoryId) return setError(ar ? 'اختر الفئة' : 'Pick a category');
    if (!containerId) return setError(ar ? 'اختر الحاوية' : 'Pick a container');
    if (!Number.isFinite(amt) || amt <= 0) return setError(ar ? 'أدخل مبلغًا صحيحًا أكبر من صفر' : 'Enter an amount greater than zero');
    if (!payee.trim()) return setError(ar ? 'أدخل اسم المستفيد' : 'Enter the payee');
    if (!date) return setError(ar ? 'اختر التاريخ' : 'Pick a date');
    if (!receiptPath && receiptRequired) {
      return setError(ar ? `الإيصال إجباري من ${fmtMoney(receiptThreshold, baseCur)} فأكثر — أرفق صورة الإيصال` : `Receipt is mandatory from ${fmtMoney(receiptThreshold, baseCur)} — attach the receipt photo`);
    }
    if (!receiptPath && !reasonOk) {
      return setError(ar ? 'اكتب سبب عدم وجود إيصال (10 أحرف على الأقل)' : 'Write the no-receipt reason (at least 10 characters)');
    }
    setSubmitting(true);
    try {
      const out = await apiFetch<{ expense: Expense; duplicateWarning?: boolean | number }>(
        '/api/expenses',
        {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            section: sec,
            categoryId: Number(categoryId),
            amount: amt,
            containerId: Number(containerId),
            payee: payee.trim(),
            date,
            notes: notes.trim() || undefined,
            receiptPath: receiptPath || undefined,
            noReceiptReason: receiptPath ? undefined : noReceiptReason.trim()
          })
        }
      );
      const dup = out.duplicateWarning === true || out.duplicateWarning === 1 || out.expense.duplicate_warning === 1;
      setSuccess({ voucher: out.expense.voucher_number, duplicate: dup });
      onDone();
    } catch (err) {
      // 409s (e.g. receptionist cap, duplicate block) are shown verbatim.
      const m = (err as Error).message;
      setError(m);
      flash(m, 'err');
    } finally {
      setSubmitting(false);
    }
  };

  if (success) {
    return (
      <ModalShell title={ar ? 'تم تسجيل المصروف' : 'Expense recorded'} onClose={onClose}>
        <div className="flex items-center gap-2">
          <CheckCircle2 className="w-8 h-8 text-emerald-600 shrink-0" />
          <div>
            <div className="font-extrabold text-base">{ar ? 'تم تسجيل المصروف بنجاح' : 'Expense recorded'}</div>
            <div className="text-slate-500">
              {ar ? 'رقم السند' : 'Voucher number'}{' '}
              <span className="font-mono font-black text-amber-600 text-sm">{success.voucher}</span>
            </div>
          </div>
        </div>
        {success.duplicate && (
          <p className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border-2 border-amber-400 dark:border-amber-700 px-3 py-2 font-extrabold text-amber-800 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            {ar ? 'تنبيه: يوجد مصروف بنفس المبلغ والفئة في نفس اليوم — راجعه في مركز الموافقات قبل الاعتماد.' : 'Warning: another expense with the same amount and category exists today — review it in the Approvals Center before approving.'}
          </p>
        )}
        <p className="text-slate-500 font-bold">
          {ar
            ? 'المصروف الآن بانتظار الاعتماد في مركز الموافقات (سند صرف) — لم يُخصم من أي رصيد بعد.'
            : 'The expense is now pending approval in the Approvals Center (expense voucher) — nothing has been deducted yet.'}
        </p>
        <div className="flex justify-end">
          <button onClick={onClose} className="px-5 py-2 rounded-lg text-white font-bold cursor-pointer" style={{ background: '#0d2a45' }}>
            {ar ? 'تم' : 'Done'}
          </button>
        </div>
      </ModalShell>
    );
  }

  const boxHint = (c: ContainerLite) => {
    const prim = c.boxes?.find((b) => b.is_primary === 1) || c.boxes?.[0];
    return prim ? prim.box_name_ar : '';
  };

  return (
    <ModalShell title={ar ? 'تسجيل مصروف جديد' : 'Record a new expense'} onClose={onClose} wide>
      {error && (
        <p className="rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 px-2.5 py-2 font-bold flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
          <span>{error}</span>
        </p>
      )}
      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <label className={labelCls}>{ar ? 'القسم' : 'Section'}</label>
          <select value={sec} onChange={(e) => setSec(e.target.value as Section)} className={`${inputCls} w-full`}>
            {SECTIONS.map((s) => <option key={s} value={s}>{SECTION_AR[s]}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>{ar ? 'الفئة' : 'Category'}</label>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={`${inputCls} w-full`}>
            <option value="">{ar ? '— اختر الفئة —' : '— Pick a category —'}</option>
            {categories[sec].map((c) => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'} ({baseCur})</label>
          <input type="number" step="0.01" min="0" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inputCls} w-full font-black text-base text-center`} placeholder="0.00" autoFocus />
          <p className="text-[11px] text-slate-500 mt-0.5">{ar ? 'بالعملة الأساسية فقط — لا يوجد تحويل عملات في المصروفات' : 'Base currency only — no FX in expenses'}</p>
        </div>
        <div>
          <label className={labelCls}>{ar ? 'الحاوية (الصندوق يُستنتج منها)' : 'Container (box is derived from it)'}</label>
          <select value={containerId} onChange={(e) => setContainerId(e.target.value)} className={`${inputCls} w-full`}>
            <option value="">{ar ? '— اختر الحاوية —' : '— Pick a container —'}</option>
            {containers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name_ar} ({c.currency}){boxHint(c) ? ` — ${boxHint(c)}` : ''}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls}>{ar ? 'المستفيد (اسم الشخص/المحل)' : 'Payee'}</label>
          <input value={payee} onChange={(e) => setPayee(e.target.value)} className={`${inputCls} w-full`} placeholder={ar ? 'مثال: محل السباكة / أحمد' : 'e.g. plumbing shop / Ahmed'} />
        </div>
        <div>
          <label className={labelCls}>{ar ? 'التاريخ' : 'Date'}</label>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`${inputCls} w-full`} />
        </div>
      </div>
      <div>
        <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} className={`${inputCls} w-full`} />
      </div>

      {/* ===== Evidence: receipt photo OR written reason ===== */}
      <div>
        <label className={labelCls}>{ar ? 'الدليل (الإثبات)' : 'Evidence'}</label>
        <div
          onPaste={onPaste}
          tabIndex={0}
          className="rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-600 px-3 py-2.5 flex items-center gap-3 cursor-pointer hover:border-amber-500 focus:border-amber-500 outline-none"
          onClick={() => fileRef.current?.click()}
          title={ar ? 'انقر لاختيار صورة، أو الصق من واتساب بـ Ctrl+V' : 'Click to choose a photo, or paste from WhatsApp with Ctrl+V'}
        >
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void uploadReceiptFile(file);
              e.target.value = '';
            }}
          />
          {receiptPreview ? (
            <img src={receiptPreview} alt="" className="w-16 h-16 object-cover rounded-lg border shrink-0" />
          ) : (
            <span className="w-12 h-12 rounded-lg bg-amber-50 dark:bg-amber-900/20 flex items-center justify-center shrink-0">
              <ImagePlus className="w-6 h-6" style={{ color: '#c9a227' }} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="font-extrabold">
              {receiptPath
                ? (ar ? 'تم إرفاق صورة الإيصال ✓' : 'Receipt photo attached ✓')
                : uploading
                  ? (ar ? 'جارٍ ضغط الإيصال ورفعه…' : 'Compressing and uploading…')
                  : (ar ? 'صورة الإيصال (اختياري)' : 'Receipt photo (optional)')}
            </div>
            <div className="text-slate-500 flex items-center gap-1">
              <ClipboardPaste className="w-3.5 h-3.5 shrink-0" />
              {ar ? 'انقر لاختيار صورة، أو انسخها من واتساب والصقها هنا بـ Ctrl+V — تُضغط تلقائيًا إلى 1280px' : 'Click to choose, or copy from WhatsApp and paste here with Ctrl+V — auto-compressed to 1280px'}
            </div>
          </div>
          {uploading && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
          {receiptPath && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setReceiptPath(''); setReceiptPreview(''); }}
              className="p-1 rounded hover:bg-rose-50 dark:hover:bg-rose-900/30 text-rose-600 cursor-pointer shrink-0"
              title={ar ? 'إزالة الإيصال' : 'Remove receipt'}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
        {!receiptPath && (
          <div className="mt-2">
            <label className={labelCls}>
              {ar ? 'أو سبب عدم وجود إيصال' : 'Or the no-receipt reason'}
              {receiptRequired && <span className="text-rose-600"> — {ar ? 'الإيصال إجباري بهذا المبلغ' : 'receipt is mandatory at this amount'}</span>}
            </label>
            <textarea
              value={noReceiptReason}
              onChange={(e) => setNoReceiptReason(e.target.value)}
              rows={2}
              placeholder={ar ? 'مثال: لا يوجد فاتورة — شراء من محل صغير بدون فواتير، دفعت نقدًا…' : 'e.g. no invoice — bought from a small shop with no invoices, paid cash…'}
              className={`${inputCls} w-full resize-none`}
            />
            <p className={`text-[11px] ${noReceiptReason.trim().length > 0 && !reasonOk ? 'text-rose-600 font-bold' : 'text-slate-500'}`}>
              {ar ? `مطلوب 10 أحرف على الأقل — كتبت ${noReceiptReason.trim().length}` : `At least 10 characters required — you wrote ${noReceiptReason.trim().length}`}
            </p>
          </div>
        )}
      </div>

      {/* Live rules under the form */}
      <div className="rounded-xl bg-amber-50 dark:bg-amber-900/10 border border-amber-200 dark:border-amber-900/60 px-3 py-2 space-y-1 text-[11px] font-bold text-amber-800 dark:text-amber-200">
        <p className="flex items-start gap-1.5">
          <Banknote className="w-4 h-4 shrink-0" />
          {ar
            ? (receiptThreshold !== null
              ? `إيصال إجباري من ${fmtMoney(receiptThreshold, baseCur)} فأكثر${receiptRequired ? ' — المبلغ الحالي يستلزم إيصالًا' : ''}`
              : 'لا يوجد حد للإيصال الإجباري حاليًا (بدون حد) — الإيصال اختياري دائمًا، والسبب المكتوب مطلوب عند عدم إرفاق إيصال')
            : (receiptThreshold !== null
              ? `Receipt mandatory from ${fmtMoney(receiptThreshold, baseCur)} and above${receiptRequired ? ' — the current amount requires a receipt' : ''}`
              : 'No receipt threshold set (no limit) — receipt always optional, written reason required when no receipt is attached')}
        </p>
        <p className="flex items-start gap-1.5">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {ar
            ? (receptionistCap !== null
              ? `حد مصروف الريسبشن ${fmtMoney(receptionistCap, baseCur)} للمصروف الواحد — ما زاد عنه يحتاج اعتماد المدير`
              : 'لا يوجد حد لمصروف الريسبشن حاليًا (بدون حد) — أي مبلغ يُسجَّل ويبقى معلّقًا حتى اعتماد المدير')
            : (receptionistCap !== null
              ? `Receptionist per-expense cap ${fmtMoney(receptionistCap, baseCur)} — above it needs manager approval`
              : 'No receptionist expense cap set (no limit) — any amount records and stays pending until manager approval')}
        </p>
        <p className="flex items-start gap-1.5">
          <Info className="w-4 h-4 shrink-0" />
          {ar
            ? 'المصروف يُسجَّل معلّقًا ولا يخصم من أي رصيد إلا بعد الاعتماد من مركز الموافقات (سند صرف).'
            : 'The expense is recorded as pending and deducts nothing until approved in the Approvals Center (expense voucher).'}
        </p>
      </div>

      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-600 font-bold cursor-pointer">
          {ar ? 'إلغاء' : 'Cancel'}
        </button>
        <button
          onClick={submit}
          disabled={submitting || uploading}
          className="px-5 py-2 rounded-lg text-white font-bold cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
          style={{ background: '#0d2a45' }}
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
          {ar ? 'تسجيل المصروف' : 'Record expense'}
        </button>
      </div>
    </ModalShell>
  );
}

// ===== Fixed-template popup =====
function TemplateModal({ ar, baseCur, initial, categories, containers, onClose, onDone, flash }: {
  ar: boolean;
  baseCur: string;
  initial: ExpenseTemplate | { id: 0 };
  categories: Category[];
  containers: ContainerLite[];
  onClose: () => void;
  onDone: () => void;
  flash: (text: string, kind?: 'ok' | 'err') => void;
}) {
  const isNew = initial.id === 0;
  const t = initial as ExpenseTemplate;
  const [name, setName] = useState(isNew ? '' : t.name_ar);
  const [categoryId, setCategoryId] = useState(isNew ? '' : String(t.category_id ?? ''));
  const [amount, setAmount] = useState(isNew ? '' : String(t.amount));
  const [day, setDay] = useState(isNew ? '1' : String(t.day_of_month));
  const [containerId, setContainerId] = useState(isNew ? '' : String(t.container_id ?? ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setError('');
    if (!name.trim()) return setError(ar ? 'أدخل اسم القالب' : 'Enter the template name');
    if (!categoryId) return setError(ar ? 'اختر الفئة' : 'Pick a category');
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) return setError(ar ? 'أدخل مبلغًا صحيحًا' : 'Enter a valid amount');
    const d = Number(day);
    if (!Number.isInteger(d) || d < 1 || d > 28) return setError(ar ? 'يوم الاستحقاق من 1 إلى 28' : 'Due day must be 1–28');
    if (!containerId) return setError(ar ? 'اختر الحاوية' : 'Pick a container');
    setSaving(true);
    try {
      const body = {
        name_ar: name.trim(),
        category_id: Number(categoryId),
        amount: amt,
        day_of_month: d,
        container_id: Number(containerId)
      };
      if (isNew) {
        await apiFetch('/api/expenses/templates', { method: 'POST', idempotent: true, body: JSON.stringify(body) });
      } else {
        await apiFetch(`/api/expenses/templates/${t.id}`, { method: 'PUT', body: JSON.stringify(body) });
      }
      flash(ar ? (isNew ? 'تم إضافة القالب' : 'تم حفظ القالب') : (isNew ? 'Template added' : 'Template saved'));
      onDone();
    } catch (err) {
      const m = (err as Error).message;
      setError(m);
      flash(m, 'err');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell title={isNew ? (ar ? 'قالب مصروف ثابت جديد' : 'New fixed expense template') : (ar ? 'تعديل القالب' : 'Edit template')} onClose={onClose}>
      {error && (
        <p className="rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 px-2.5 py-2 font-bold">{error}</p>
      )}
      <div>
        <label className={labelCls}>{ar ? 'الاسم' : 'Name'}</label>
        <input value={name} onChange={(e) => setName(e.target.value)} className={`${inputCls} w-full`} placeholder={ar ? 'مثال: إيجار الشهر' : 'e.g. Monthly rent'} />
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <label className={labelCls}>{ar ? 'الفئة' : 'Category'}</label>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={`${inputCls} w-full`}>
            <option value="">{ar ? '— اختر الفئة —' : '— Pick a category —'}</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
          </select>
        </div>
        <div>
          <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'} ({baseCur})</label>
          <input type="number" step="0.01" min="0" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inputCls} w-full font-black text-center`} placeholder="0.00" />
        </div>
        <div>
          <label className={labelCls}>{ar ? 'يوم الاستحقاق (1–28)' : 'Due day (1–28)'}</label>
          <input type="number" min="1" max="28" value={day} onChange={(e) => setDay(e.target.value)} className={`${inputCls} w-full text-center`} />
        </div>
        <div>
          <label className={labelCls}>{ar ? 'الحاوية' : 'Container'}</label>
          <select value={containerId} onChange={(e) => setContainerId(e.target.value)} className={`${inputCls} w-full`}>
            <option value="">{ar ? '— اختر الحاوية —' : '— Pick a container —'}</option>
            {containers.map((c) => {
              const prim = c.boxes?.find((b) => b.is_primary === 1) || c.boxes?.[0];
              return <option key={c.id} value={c.id}>{c.name_ar} ({c.currency}){prim ? ` — ${prim.box_name_ar}` : ''}</option>;
            })}
          </select>
        </div>
      </div>
      <p className="text-[11px] text-slate-500 font-bold">
        {ar
          ? 'عند توليد مصروفات الشهر يُنشأ مصروف معلّق بقيمة القالب في يوم الاستحقاق — لا يُخصم من أي رصيد إلا بعد الاعتماد.'
          : 'When the month is generated, a pending expense with this amount is created on the due day — nothing is deducted until approved.'}
      </p>
      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-600 font-bold cursor-pointer">
          {ar ? 'إلغاء' : 'Cancel'}
        </button>
        <button onClick={save} disabled={saving} className="px-5 py-2 rounded-lg text-white font-bold cursor-pointer disabled:opacity-50 flex items-center gap-1.5" style={{ background: '#0d2a45' }}>
          {saving && <Loader2 className="w-4 h-4 animate-spin" />}
          {ar ? 'حفظ القالب' : 'Save template'}
        </button>
      </div>
    </ModalShell>
  );
}
