import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Receipt, X, AlertTriangle, CheckCircle2, ImagePlus, ClipboardPaste, Trash2,
  Loader2, Zap, Wrench, Users, Home, UtensilsCrossed, Sparkles, Car, Wifi,
  Megaphone, Landmark, Package, CreditCard, Wallet, Banknote, Delete, Check,
  ChevronDown, History
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { compressImage } from '../lib/imageCompress';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';
import { HelpTip } from './HelpTip';
import {
  applyPosKey, validatePosAmount, addQuickAmount, categoryLook, containerLook,
  POS_QUICK_AMOUNTS, type PosKey
} from '../lib/expensePos';

// ===== POS expense entry (Muhammad 2026-12-23) =====
// «عايزها سهل كنظام POS» + «اختيار كارت بدل قائمة منسدلة» + «حاجة احترافية»
// Every choice is a big touch card — no dropdowns anywhere in this flow.
// Fast path = 3 touches: tap category card → type amount on the big
// keypad → tap حفظ (section + cash source are pre-selected cards).
// Beneficiary / note / date / receipt live in an optional collapsed
// «تفاصيل إضافية» strip. Manager posts instantly, reception goes to
// approval — that rule stays server-side, untouched.

export type PosSection = 'BUFFET' | 'OPERATIONS' | 'FIXED';
export type PosCategory = { id: number; name_ar: string; gl_account_id: number | null };
export type PosContainer = {
  id: number; name_ar: string; name_en: string; currency: string; is_active: number;
  boxes: Array<{ box_id: number; box_name_ar: string; is_primary: number }>;
};
type RecentExpense = {
  id: number; voucher_number: string; category_name_ar: string; amount: number;
  currency: string; status: string; expense_date: string; payee: string;
};

const SECTION_CARDS: Array<{ id: PosSection; label: string; icon: React.ReactNode }> = [
  { id: 'OPERATIONS', label: 'التشغيل', icon: <Wrench className="w-5 h-5" /> },
  { id: 'BUFFET', label: 'البوفيه', icon: <UtensilsCrossed className="w-5 h-5" /> },
  { id: 'FIXED', label: 'ثابتة', icon: <Home className="w-5 h-5" /> }
];

const ICONS: Record<string, React.ReactNode> = {
  zap: <Zap className="w-6 h-6" />, wrench: <Wrench className="w-6 h-6" />,
  users: <Users className="w-6 h-6" />, home: <Home className="w-6 h-6" />,
  utensils: <UtensilsCrossed className="w-6 h-6" />, sparkles: <Sparkles className="w-6 h-6" />,
  car: <Car className="w-6 h-6" />, wifi: <Wifi className="w-6 h-6" />,
  megaphone: <Megaphone className="w-6 h-6" />, landmark: <Landmark className="w-6 h-6" />,
  package: <Package className="w-6 h-6" />, receipt: <Receipt className="w-6 h-6" />,
  card: <CreditCard className="w-6 h-6" />, wallet: <Wallet className="w-6 h-6" />,
  banknote: <Banknote className="w-6 h-6" />
};

const KEYPAD: PosKey[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '00'];

export function ExpensePosModal({ baseCur, section, categories, containers, receiptThreshold, receptionistCap, onLoadCategories, onClose, onDone, flash }: {
  baseCur: string;
  section: PosSection;
  categories: Record<PosSection, PosCategory[]>;
  containers: PosContainer[];
  receiptThreshold: number | null;
  receptionistCap?: number | null;
  onLoadCategories: (s: PosSection) => void;
  onClose: () => void;
  onDone: () => void;
  flash: (text: string, kind?: 'ok' | 'err') => void;
}) {
  const [sec, setSec] = useState<PosSection>(section);
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  const [payee, setPayee] = useState('');
  const [date, setDate] = useState(cairoToday());
  const [notes, setNotes] = useState('');
  const [receiptPath, setReceiptPath] = useState('');
  const [receiptPreview, setReceiptPreview] = useState('');
  const [noReceiptReason, setNoReceiptReason] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<{ voucher: string; duplicate: boolean; approved: boolean; amount: number; category: string } | null>(null);
  const [recent, setRecent] = useState<RecentExpense[]>([]);
  const [todayTotal, setTodayTotal] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const submitGuard = useRef(false);

  // Pre-select the cash source card (base currency, نقدي first) so the
  // fast path stays 3 touches; tapping another card changes it.
  const usableContainers = useMemo(
    () => containers.filter((c) => String(c.currency || '').toUpperCase() === baseCur.toUpperCase()),
    [containers, baseCur]
  );
  const [containerId, setContainerId] = useState<number | null>(null);
  useEffect(() => {
    if (containerId === null && usableContainers.length > 0) {
      const cash = usableContainers.find((c) => /نقد|كاش|خزنة/.test(c.name_ar)) || usableContainers[0];
      setContainerId(cash.id);
    }
  }, [usableContainers, containerId]);

  useEffect(() => {
    if (categories[sec].length === 0) onLoadCategories(sec);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sec]);

  // Recent strip + today total: one light request.
  const loadRecent = () => {
    const today = cairoToday();
    apiFetch<{ expenses: RecentExpense[] }>(`/api/expenses?from=${today}&to=${today}&page=1&pageSize=50`)
      .then((r) => {
        const rows = r.expenses || [];
        setRecent(rows.slice(0, 5));
        setTodayTotal(rows.filter((e) => e.status === 'APPROVED').reduce((s, e) => s + Number(e.amount || 0), 0));
      })
      .catch(() => { setTodayTotal(null); });
  };
  useEffect(loadRecent, []);

  const amt = Number(amount);
  const receiptRequired = receiptThreshold !== null && Number.isFinite(amt) && amt >= receiptThreshold;
  const selectedCategory = categories[sec].find((c) => c.id === categoryId) || null;

  const press = (key: PosKey) => { setError(''); setAmount((cur) => applyPosKey(cur, key)); };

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
      setError(errMessage(err));
    } finally {
      setUploading(false);
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) { e.preventDefault(); void uploadReceiptFile(file); }
        return;
      }
    }
  };

  const submit = async () => {
    if (submitGuard.current) return; // double-tap can never double-post
    setError('');
    if (!selectedCategory) return setError('اختر فئة المصروف من الكروت فوق');
    const v = validatePosAmount(amount);
    if (v.ok === false) return setError(v.errorAr);
    if (!containerId) return setError('اختر مصدر الدفع من الكروت');
    if (!receiptPath && receiptRequired) {
      setDetailsOpen(true);
      return setError(`الإيصال إجباري من ${fmtMoney(receiptThreshold, baseCur)} فأكثر — أرفق صورة الإيصال من التفاصيل الإضافية`);
    }
    submitGuard.current = true;
    setSubmitting(true);
    try {
      const out = await apiFetch<{ expense: RecentExpense & { duplicate_warning: number }; duplicateWarning?: boolean | number }>(
        '/api/expenses',
        {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            section: sec,
            categoryId: selectedCategory.id,
            amount: v.amount,
            containerId,
            payee: payee.trim() || selectedCategory.name_ar,
            date,
            notes: notes.trim() || undefined,
            receiptPath: receiptPath || undefined,
            noReceiptReason: receiptPath ? undefined : (noReceiptReason.trim().length >= 10 ? noReceiptReason.trim() : 'مصروف سريع بدون إيصال — تسجيل POS')
          })
        }
      );
      const dup = out.duplicateWarning === true || out.duplicateWarning === 1 || out.expense.duplicate_warning === 1;
      setSuccess({
        voucher: out.expense.voucher_number,
        duplicate: dup,
        approved: out.expense.status === 'APPROVED',
        amount: v.amount,
        category: selectedCategory.name_ar
      });
      onDone();
      loadRecent();
    } catch (err) {
      const m = errMessage(err);
      setError(m);
      flash(m, 'err');
    } finally {
      submitGuard.current = false;
      setSubmitting(false);
    }
  };

  const resetForNext = () => {
    setSuccess(null);
    setCategoryId(null);
    setAmount('');
    setPayee('');
    setNotes('');
    setReceiptPath('');
    setReceiptPreview('');
    setNoReceiptReason('');
    setError('');
    setDate(cairoToday());
  };

  const cardCls = (active: boolean) =>
    `relative rounded-2xl border-2 p-3 flex flex-col items-center justify-center gap-1.5 cursor-pointer transition-all active:scale-95 select-none touch-manipulation ${
      active ? 'shadow-md' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
    }`;

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4" dir="rtl">
      <div className="bg-slate-50 dark:bg-slate-900 rounded-t-3xl sm:rounded-3xl border border-slate-200 dark:border-slate-700 w-full max-w-3xl max-h-[96vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 flex items-center gap-2 text-white shrink-0" style={{ background: '#0d2a45' }}>
          <Receipt className="w-6 h-6" style={{ color: '#c9a227' }} />
          <h3 className="font-extrabold text-lg">مصروف سريع</h3>
          <HelpTip
            label="شرح المصروف السريع"
            text={'سجّل أي مصروف بثلاث لمسات:\n1) دوس كارت الفئة\n2) اكتب المبلغ من لوحة الأرقام\n3) دوس حفظ\nمصدر الدفع مختار جاهزًا (نقدي) وتقدر تغيّره بدوسة على كارت تاني. المستفيد والإيصال اختياريين من «تفاصيل إضافية».\nمثال: كارت كهرباء ← 450 ← حفظ.'}
          />
          <div className="ms-auto text-end">
            <div className="text-[11px] font-bold opacity-80">مصروفات اليوم المعتمدة</div>
            <div className="font-mono font-black text-base leading-tight">
              {todayTotal === null ? '—' : fmtMoney(todayTotal, baseCur)}
            </div>
          </div>
          <button onClick={onClose} aria-label="إغلاق" className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {success ? (
          <div className="p-6 space-y-4 text-center">
            <CheckCircle2 className="w-16 h-16 text-emerald-600 mx-auto" />
            <div className="font-extrabold text-xl text-slate-900 dark:text-white">
              {success.category} — {fmtMoney(success.amount, baseCur)}
            </div>
            <div className="text-slate-500 font-bold">
              رقم السند <span className="font-mono font-black text-amber-600">{success.voucher}</span>
            </div>
            <p className={`rounded-xl px-4 py-3 font-extrabold ${success.approved ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200'}`}>
              {success.approved
                ? 'اتسجل واترحّل فورًا واتخصم من الرصيد'
                : 'اتسجل وبانتظار اعتماد المدير في مركز الموافقات — لسه ما اتخصمش من أي رصيد'}
            </p>
            {success.duplicate && (
              <p className="rounded-xl bg-amber-50 dark:bg-amber-900/20 border-2 border-amber-400 px-4 py-3 font-extrabold text-amber-800 dark:text-amber-200 flex items-center justify-center gap-2">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                تنبيه: في مصروف بنفس المبلغ والفئة النهارده — راجعه قبل الاعتماد
              </p>
            )}
            <div className="flex gap-2 justify-center pt-2">
              <button onClick={resetForNext} className="px-6 py-3.5 rounded-2xl font-extrabold text-white cursor-pointer active:scale-95" style={{ background: '#c9a227' }}>
                مصروف تاني
              </button>
              <button onClick={onClose} className="px-6 py-3.5 rounded-2xl font-extrabold text-white cursor-pointer active:scale-95" style={{ background: '#0d2a45' }}>
                تم
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3">
              {/* Section cards */}
              <div className="grid grid-cols-3 gap-2">
                {SECTION_CARDS.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => { setSec(s.id); setCategoryId(null); setError(''); }}
                    aria-pressed={sec === s.id}
                    className={`${cardCls(sec === s.id)} !flex-row py-2.5 font-extrabold text-sm ${sec === s.id ? 'text-white' : 'text-slate-700 dark:text-slate-200'}`}
                    style={sec === s.id ? { background: '#0d2a45', borderColor: '#c9a227' } : undefined}
                  >
                    <span style={{ color: sec === s.id ? '#c9a227' : '#8a6d1a' }}>{s.icon}</span>
                    {s.label}
                  </button>
                ))}
              </div>

              {/* Category cards */}
              <div>
                <div className="font-extrabold text-sm text-slate-700 dark:text-slate-200 mb-1.5">١ — اختر الفئة</div>
                {categories[sec].length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-6 text-sm text-slate-500 font-bold">
                    <Loader2 className="w-4 h-4 animate-spin" /> جارٍ تحميل الفئات…
                  </div>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-56 overflow-y-auto pe-0.5">
                    {categories[sec].map((c) => {
                      const look = categoryLook(c.name_ar);
                      const active = categoryId === c.id;
                      return (
                        <button
                          key={c.id}
                          onClick={() => { setCategoryId(c.id); setError(''); }}
                          aria-pressed={active}
                          className={`${cardCls(active)} min-h-[84px]`}
                          style={active ? { background: look.bg, borderColor: look.ring } : undefined}
                        >
                          {active && (
                            <span className="absolute top-1.5 start-1.5 w-5 h-5 rounded-full text-white flex items-center justify-center" style={{ background: look.ring }}>
                              <Check className="w-3.5 h-3.5" />
                            </span>
                          )}
                          <span className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: look.bg, color: look.fg }}>
                            {ICONS[look.icon]}
                          </span>
                          <span className="font-extrabold text-[13px] leading-tight text-center text-slate-800 dark:text-slate-100">{c.name_ar}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Amount + keypad */}
              <div className="grid sm:grid-cols-2 gap-3">
                <div className="space-y-2">
                  <div className="font-extrabold text-sm text-slate-700 dark:text-slate-200">٢ — المبلغ</div>
                  <div
                    className="rounded-2xl border-2 bg-white dark:bg-slate-800 px-4 py-3 text-center"
                    style={{ borderColor: amount ? '#c9a227' : undefined }}
                    aria-live="polite"
                  >
                    <span className="font-mono font-black text-4xl text-slate-900 dark:text-white" dir="ltr">
                      {amount || '0'}
                    </span>
                    <span className="font-extrabold text-slate-500 ms-2">{baseCur}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {POS_QUICK_AMOUNTS.map((q) => (
                      <button
                        key={q}
                        onClick={() => { setError(''); setAmount((cur) => addQuickAmount(cur, q)); }}
                        className="px-3 py-2 rounded-full border-2 border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 font-extrabold text-sm cursor-pointer active:scale-95 touch-manipulation"
                      >
                        +{q.toLocaleString('en-US')}
                      </button>
                    ))}
                    <button
                      onClick={() => press('clear')}
                      className="px-3 py-2 rounded-full border-2 border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 font-extrabold text-sm cursor-pointer active:scale-95 touch-manipulation"
                    >
                      مسح
                    </button>
                  </div>
                  {/* Payment source cards */}
                  <div className="font-extrabold text-sm text-slate-700 dark:text-slate-200 pt-1">٣ — الدفع منين؟</div>
                  {usableContainers.length === 0 ? (
                    <p className="text-sm font-bold text-rose-600">لا توجد مصادر دفع بالعملة الأساسية ({baseCur})</p>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      {usableContainers.map((c) => {
                        const look = containerLook(c.name_ar);
                        const active = containerId === c.id;
                        const prim = c.boxes?.find((b) => b.is_primary === 1) || c.boxes?.[0];
                        return (
                          <button
                            key={c.id}
                            onClick={() => { setContainerId(c.id); setError(''); }}
                            aria-pressed={active}
                            className={`${cardCls(active)} !flex-row justify-start py-2.5 px-3`}
                            style={active ? { background: look.bg, borderColor: look.ring } : undefined}
                          >
                            <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0" style={{ background: look.bg, color: look.fg }}>
                              {ICONS[look.icon]}
                            </span>
                            <span className="text-start min-w-0">
                              <span className="block font-extrabold text-sm truncate text-slate-800 dark:text-slate-100">{c.name_ar}</span>
                              {prim && <span className="block text-[11px] font-bold text-slate-500 truncate">{prim.box_name_ar}</span>}
                            </span>
                            {active && <Check className="w-5 h-5 ms-auto shrink-0" style={{ color: look.ring }} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Big numeric keypad */}
                <div className="grid grid-cols-3 gap-2 content-start" dir="ltr">
                  {KEYPAD.map((k) => (
                    <button
                      key={k}
                      onClick={() => press(k)}
                      aria-label={`رقم ${k}`}
                      className="h-16 rounded-2xl bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 font-mono font-black text-2xl text-slate-900 dark:text-white cursor-pointer active:scale-95 active:border-amber-400 touch-manipulation select-none"
                    >
                      {k}
                    </button>
                  ))}
                  <button
                    onClick={() => press('back')}
                    aria-label="حذف آخر رقم"
                    className="h-16 rounded-2xl bg-rose-50 dark:bg-rose-900/20 border-2 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-extrabold cursor-pointer active:scale-95 touch-manipulation flex items-center justify-center gap-1"
                  >
                    <Delete className="w-6 h-6" />
                  </button>
                  <div className="col-span-2 rounded-2xl px-3 flex items-center text-[12px] font-bold text-slate-500 bg-white dark:bg-slate-800 border border-dashed border-slate-300 dark:border-slate-600">
                    {selectedCategory
                      ? `${selectedCategory.name_ar}${amount ? ` — ${fmtMoney(Number(amount) || 0, baseCur)}` : ''}`
                      : 'اختر الفئة واكتب المبلغ ثم احفظ'}
                  </div>
                </div>
              </div>

              {/* Optional details */}
              <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                <button
                  onClick={() => setDetailsOpen((v) => !v)}
                  aria-expanded={detailsOpen}
                  className="w-full px-4 py-3 flex items-center gap-2 font-extrabold text-sm cursor-pointer text-start"
                >
                  تفاصيل إضافية (اختياري): المستفيد، ملاحظة، إيصال
                  {receiptRequired && !receiptPath && <span className="text-rose-600 text-xs">— الإيصال إجباري بهذا المبلغ</span>}
                  <ChevronDown className={`w-4 h-4 ms-auto transition-transform ${detailsOpen ? 'rotate-180' : ''}`} />
                </button>
                {detailsOpen && (
                  <div className="px-4 pb-4 space-y-2.5">
                    <div className="grid sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block font-bold mb-1 text-xs text-slate-600 dark:text-slate-300">المستفيد (اسم الشخص/المحل)</label>
                        <input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder={selectedCategory ? `الافتراضي: ${selectedCategory.name_ar}` : 'مثال: محل السباكة'} className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm" />
                      </div>
                      <div>
                        <label className="block font-bold mb-1 text-xs text-slate-600 dark:text-slate-300">التاريخ</label>
                        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm" />
                      </div>
                    </div>
                    <div>
                      <label className="block font-bold mb-1 text-xs text-slate-600 dark:text-slate-300">ملاحظة</label>
                      <input value={notes} onChange={(e) => setNotes(e.target.value)} className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm" />
                    </div>
                    <div
                      onPaste={onPaste}
                      tabIndex={0}
                      onClick={() => fileRef.current?.click()}
                      className="rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-600 px-3 py-3 flex items-center gap-3 cursor-pointer hover:border-amber-500 outline-none"
                    >
                      <input
                        ref={fileRef} type="file" accept="image/*" className="hidden"
                        onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadReceiptFile(f); e.target.value = ''; }}
                      />
                      {receiptPreview
                        ? <img src={receiptPreview} alt="" className="w-14 h-14 object-cover rounded-lg border shrink-0" />
                        : <span className="w-11 h-11 rounded-lg bg-amber-50 dark:bg-amber-900/20 flex items-center justify-center shrink-0"><ImagePlus className="w-6 h-6" style={{ color: '#c9a227' }} /></span>}
                      <div className="min-w-0 flex-1 text-sm">
                        <div className="font-extrabold">{receiptPath ? 'تم إرفاق صورة الإيصال ✓' : uploading ? 'جارٍ ضغط الإيصال ورفعه…' : 'صورة الإيصال (اختياري)'}</div>
                        <div className="text-slate-500 flex items-center gap-1 text-xs">
                          <ClipboardPaste className="w-3.5 h-3.5 shrink-0" />
                          دوس لاختيار صورة، أو الصقها من واتساب
                        </div>
                      </div>
                      {uploading && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
                      {receiptPath && (
                        <button type="button" aria-label="إزالة الإيصال" onClick={(e) => { e.stopPropagation(); setReceiptPath(''); setReceiptPreview(''); }} className="p-1.5 rounded-lg hover:bg-rose-50 text-rose-600 cursor-pointer shrink-0">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                    {!receiptPath && (
                      <div>
                        <label className="block font-bold mb-1 text-xs text-slate-600 dark:text-slate-300">سبب عدم وجود إيصال (اختياري — في سبب افتراضي)</label>
                        <input value={noReceiptReason} onChange={(e) => setNoReceiptReason(e.target.value)} placeholder="مصروف سريع بدون إيصال — تسجيل POS" className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm" />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Recent strip */}
              {recent.length > 0 && (
                <div>
                  <div className="font-extrabold text-sm text-slate-700 dark:text-slate-200 mb-1.5 flex items-center gap-1.5">
                    <History className="w-4 h-4" style={{ color: '#c9a227' }} /> آخر مصروفات اليوم
                  </div>
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {recent.map((e) => (
                      <div key={e.id} className="shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 min-w-[130px]">
                        <div className="font-extrabold text-xs truncate">{e.category_name_ar}</div>
                        <div className="font-mono font-black text-sm">{fmtMoney(e.amount, e.currency || baseCur)}</div>
                        <div className={`text-[11px] font-extrabold ${e.status === 'APPROVED' ? 'text-emerald-600' : 'text-amber-600'}`}>
                          {e.status === 'APPROVED' ? 'معتمد' : e.status === 'REJECTED' ? 'مرفوض' : 'بانتظار الاعتماد'}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Save bar — error sits beside the button, never off-screen */}
            <div className="shrink-0 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 sm:px-4 py-3 space-y-2">
              {receptionistCap != null && Number(amount) > receptionistCap && (
                <p className="rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 px-3 py-2 font-extrabold text-sm flex items-center gap-2">
                  <AlertTriangle className="w-5 h-5 shrink-0" />
                  المبلغ أكبر من حد مصروف الريسبشن ({fmtMoney(receptionistCap, baseCur)}) — لو انت مش المدير هيترفض ويحتاج المدير يسجّله
                </p>
              )}
              {error && (
                <p role="alert" className="rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 px-3 py-2 font-extrabold text-sm flex items-center gap-2">
                  <AlertTriangle className="w-5 h-5 shrink-0" /> {error}
                </p>
              )}
              <button
                onClick={submit}
                disabled={submitting || uploading}
                className="w-full py-4 rounded-2xl text-white font-black text-lg cursor-pointer disabled:opacity-50 active:scale-[0.99] touch-manipulation flex items-center justify-center gap-2 shadow-md"
                style={{ background: '#0d2a45' }}
              >
                {submitting ? <Loader2 className="w-6 h-6 animate-spin" /> : <Check className="w-6 h-6" style={{ color: '#c9a227' }} />}
                {submitting ? 'جارٍ الحفظ…' : `حفظ المصروف${amount && Number(amount) > 0 ? ` — ${fmtMoney(Number(amount), baseCur)}` : ''}`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
