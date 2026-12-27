import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, HandCoins, MessageCircle, Printer, X } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { errMessage } from '../../lib/errors';
import { HelpTip } from '../../components/HelpTip';
import { HELP } from '../../lib/helpTexts';

// ===== تسليم الوردية الكامل (migration 067) =====
// End-of-shift handover popup: count every front-desk container
// (expected vs counted, discrepancy reason mandatory), see the
// pending drawer payments / dues / arrivals / departures / rooms /
// open issues that the snapshot will freeze, carry open items
// forward, and sign off two-sided: outgoing password + incoming
// own password (or manager approval when the incoming is absent).
// Tabs instead of scrolling; lists show the first rows + a count.
// Arabic-only, navy/gold, one preview request (weak-device fast).

export interface HandoverContainerLine {
  containerId: number;
  code: string;
  nameAr: string;
  kind: string;
  currency: string;
  portionBalance: number;
  pendingNet: number;
  expected: number;
  counted: number | null;
  discrepancy: number | null;
}

export interface HandoverSnapshot {
  handoverNumber: string;
  handoverDate: string;
  createdAt: string;
  shift: { shiftNumber: string; shiftName: string; shiftDate: string };
  baseCurrency: string;
  outgoingName: string;
  incomingName: string | null;
  managerApproverName: string | null;
  signoffMode: string;
  containers: HandoverContainerLine[];
  totalExpected: number;
  totalCounted: number;
  totalDiscrepancy: number;
  hasDiscrepancy: boolean;
  discrepancyReason: string;
  notes: string;
  openItems: string[];
  pendingPayments: Array<Record<string, unknown>>;
  pendingTotal: number;
  arrivals: Array<Record<string, unknown>>;
  departures: Array<Record<string, unknown>>;
  dues: Array<Record<string, unknown>>;
  roomsAttention: Array<Record<string, unknown>>;
  openIssues: Array<Record<string, unknown>>;
  whatsappText: string;
}

interface Preview {
  shift: { id: number; shiftNumber: string; shiftName: string; shiftDate: string; status: string; openedByName: string };
  handoverDate: string;
  baseCurrency: string;
  alreadyHandedOver: boolean;
  containers: HandoverContainerLine[];
  totalExpected: number;
  pendingPayments: Array<Record<string, unknown>>;
  pendingTotal: number;
  arrivals: Array<Record<string, unknown>>;
  departures: Array<Record<string, unknown>>;
  dues: Array<Record<string, unknown>>;
  roomsAttention: Array<Record<string, unknown>>;
  openIssues: Array<Record<string, unknown>>;
  carriedOpenItems: string[];
}

interface EmployeeRow {
  id: number;
  full_name: string;
  role_code: string;
}

const SHIFT_AR: Record<string, string> = { MORNING: 'صباحية', EVENING: 'مسائية', NIGHT: 'ليلية' };
const ROOM_STATUS_AR: Record<string, string> = {
  DIRTY: 'غير نظيفة', CLEANING: 'قيد التنظيف', MAINTENANCE: 'صيانة', OUT_OF_SERVICE: 'خارج الخدمة'
};

const guestName = (r: Record<string, unknown>) =>
  String(r.guest_name || r.guestName || r.guest_name_en || '—');

function MoreRows({ total, shown }: { total: number; shown: number }) {
  if (total <= shown) return null;
  return <div className="text-[11px] font-bold text-slate-400">+ {total - shown} أخرى محفوظة في لقطة التسليم</div>;
}

/** Frozen snapshot view: summary + print + WhatsApp share. */
export const HandoverSnapshotView: React.FC<{ snapshot: HandoverSnapshot }> = ({ snapshot: s }) => {
  const waUrl = `https://wa.me/?text=${encodeURIComponent(s.whatsappText || '')}`;
  return (
    <div className="space-y-3 text-xs" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-black text-sm">
          تسليم وردية {SHIFT_AR[s.shift.shiftName] || s.shift.shiftName} ({s.shift.shiftNumber}) — {s.handoverDate}
        </span>
        <span className="px-2 py-0.5 rounded-full bg-[#0d2a45] text-amber-400 font-bold text-[11px]">{s.handoverNumber}</span>
        {s.hasDiscrepancy ? (
          <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-extrabold text-[11px] flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5" /> بفرق {fmtMoney(s.totalDiscrepancy, s.baseCurrency)}
          </span>
        ) : (
          <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-extrabold text-[11px] flex items-center gap-1">
            <CheckCircle2 className="w-3.5 h-3.5" /> مطابق بدون فروق
          </span>
        )}
        <span className="ms-auto flex gap-1.5 no-print">
          <button
            onClick={() => window.print()}
            className="px-3 py-1.5 rounded-lg bg-[#0d2a45] text-white font-bold flex items-center gap-1 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" /> طباعة الملخص
          </button>
          <a
            href={waUrl}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1"
          >
            <MessageCircle className="w-3.5 h-3.5" /> مشاركة واتساب
          </a>
        </span>
      </div>
      <div className="text-slate-600 dark:text-slate-300 font-semibold">
        من {s.outgoingName} ← إلى {s.incomingName || `اعتماد مدير: ${s.managerApproverName || '—'} (المستلم غائب)`}
        {' • '}الإجمالي ({s.baseCurrency}): المتوقع {fmtMoney(s.totalExpected, s.baseCurrency)} — المعدود{' '}
        {fmtMoney(s.totalCounted, s.baseCurrency)} — الفرق {fmtMoney(s.totalDiscrepancy, s.baseCurrency)}
      </div>
      <div className="space-y-1">
        {s.containers.map((c) => (
          <div
            key={c.containerId}
            className={`flex flex-wrap gap-x-4 gap-y-0.5 p-2 rounded-lg border ${
              Number(c.discrepancy || 0) !== 0
                ? 'border-rose-300 bg-rose-50 dark:bg-rose-900/20'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40'
            }`}
          >
            <b className="min-w-[140px]">{c.nameAr}</b>
            <span>المتوقع: {fmtMoney(c.expected, c.currency)}</span>
            <span>المعدود: {fmtMoney(c.counted ?? 0, c.currency)}</span>
            <span className={Number(c.discrepancy || 0) !== 0 ? 'font-extrabold text-rose-600' : 'font-bold text-emerald-600'}>
              {Number(c.discrepancy || 0) !== 0 ? `الفرق: ${fmtMoney(c.discrepancy ?? 0, c.currency)}` : 'مطابق ✓'}
            </span>
          </div>
        ))}
      </div>
      {s.discrepancyReason && (
        <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300 font-semibold">
          سبب الفرق: {s.discrepancyReason}
        </div>
      )}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-center">
        {[
          [`معلّق في الدرج`, `${s.pendingPayments.length} عملية • ${fmtMoney(s.pendingTotal, s.baseCurrency)}`],
          ['وصول قادم', String(s.arrivals.length)],
          ['مغادرة مستحقة', String(s.departures.length)],
          ['مستحقات على نزلاء', String(s.dues.length)]
        ].map(([label, value]) => (
          <div key={label} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60">
            <div className="text-slate-500 font-bold text-[11px]">{label}</div>
            <div className="font-black">{value}</div>
          </div>
        ))}
      </div>
      {s.dues.length > 0 && (
        <div className="space-y-1">
          <div className="font-extrabold">نزلاء عليهم مستحقات (القابل للتحصيل الآن):</div>
          {s.dues.slice(0, 8).map((d, i) => (
            <div key={i} className="flex flex-wrap gap-x-3 p-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/40">
              <b>{guestName(d)}</b>
              <span>غرفة {String(d.roomNumber || '—')}</span>
              <span className="font-bold">{fmtMoney(Number(d.collectableDue || 0), String(d.currency || s.baseCurrency))}</span>
              {Boolean(d.hasPending) && (
                <span className="px-1.5 rounded bg-amber-100 text-amber-700 font-bold text-[11px]">
                  معلّق {fmtMoney(Number(d.pendingAmount || 0), String(d.currency || s.baseCurrency))}
                </span>
              )}
            </div>
          ))}
          <MoreRows total={s.dues.length} shown={8} />
        </div>
      )}
      {s.openItems.length > 0 && (
        <div>
          <div className="font-extrabold">بنود مفتوحة للوردية الجاية:</div>
          <ul className="list-disc ps-5 font-semibold">
            {s.openItems.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      {s.notes && <div className="font-semibold">ملاحظات: {s.notes}</div>}
    </div>
  );
};

interface ShiftHandoverModalProps {
  currentUserId: number;
  shiftId: number;
  onClose: () => void;
  onDone: () => void;
}

export const ShiftHandoverModal: React.FC<ShiftHandoverModalProps> = ({
  currentUserId,
  shiftId,
  onClose,
  onDone
}) => {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [employees, setEmployees] = useState<EmployeeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'count' | 'money' | 'ops' | 'notes'>('count');
  const [counts, setCounts] = useState<Record<number, string>>({});
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [openItems, setOpenItems] = useState<string[]>([]);
  const [newItem, setNewItem] = useState('');
  const [mode, setMode] = useState<'incoming' | 'manager'>('incoming');
  const [incomingId, setIncomingId] = useState('');
  const [incomingPassword, setIncomingPassword] = useState('');
  const [managerId, setManagerId] = useState('');
  const [managerPassword, setManagerPassword] = useState('');
  const [outgoingPassword, setOutgoingPassword] = useState('');
  const [result, setResult] = useState<HandoverSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [prev, emp] = await Promise.all([
          apiFetch<Preview>(`/api/shifts/${shiftId}/handover-preview`),
          apiFetch<{ employees: EmployeeRow[] }>('/api/shifts/employees')
        ]);
        if (cancelled) return;
        setPreview(prev);
        setEmployees((emp.employees || []).filter((e) => e.id !== currentUserId));
        setOpenItems(prev.carriedOpenItems || []);
      } catch (e: unknown) {
        if (!cancelled) setError(errMessage(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shiftId, currentUserId]);

  const lines = useMemo(
    () =>
      (preview?.containers || []).map((c) => {
        const raw = counts[c.containerId];
        const counted = raw === undefined || raw === '' ? null : Number(raw);
        const discrepancy =
          counted !== null && Number.isFinite(counted) ? Math.round((counted - c.expected) * 100) / 100 : null;
        return { ...c, counted, discrepancy };
      }),
    [preview, counts]
  );
  const hasDiscrepancy = lines.some((l) => l.discrepancy !== null && l.discrepancy !== 0);
  const allCounted = lines.length > 0 && lines.every((l) => l.counted !== null && Number.isFinite(l.counted) && l.counted >= 0);

  const submit = async () => {
    if (!preview) return;
    if (!allCounted) {
      setError('عدّ كل حاوية وأدخل المعدود (صفر أو أكبر) قبل التسليم');
      setTab('count');
      return;
    }
    if (hasDiscrepancy && reason.trim().length < 3) {
      setError('يوجد فرق بين المتوقع والمعدود — اكتب سبب الفرق، الفرق لا يُسلَّم بدون سبب');
      setTab('count');
      return;
    }
    if (!outgoingPassword) {
      setError('أدخل كلمة سرك أنت (المسلِّم) للتأكيد');
      return;
    }
    if (mode === 'incoming' && (!incomingId || !incomingPassword)) {
      setError('اختر الموظف المستلم وخليه يدخل كلمة سره بنفسه للتوقيع على الاستلام');
      return;
    }
    if (mode === 'manager' && (!managerId || !managerPassword)) {
      setError('اختر المدير المعتمد وخليه يدخل كلمة سره');
      return;
    }
    setBusy(true);
    setError('');
    try {
      // idempotent:true (QA 2026-12-27): the client fingerprint is
      // now a hash, so the sign-off passwords in this body are never
      // persisted; a retry after a lost response replays the
      // original 201 snapshot from the server instead of hitting
      // HANDOVER_ALREADY_DONE.
      const out = await apiFetch<{ snapshot: HandoverSnapshot }>(`/api/shifts/${shiftId}/full-handover`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          counts: lines.map((l) => ({ containerId: l.containerId, counted: l.counted })),
          discrepancyReason: reason.trim() || undefined,
          notes: notes.trim() || undefined,
          openItems,
          outgoingPassword,
          ...(mode === 'incoming'
            ? { incomingUserId: Number(incomingId), incomingPassword }
            : { managerUserId: Number(managerId), managerPassword })
        })
      });
      setResult(out.snapshot);
      onDone();
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: 'count', label: 'العدّ والتوقيع' },
    { key: 'money', label: `المعلّق والمستحقات${preview ? ` (${preview.pendingPayments.length + preview.dues.length})` : ''}` },
    { key: 'ops', label: `الوصول والمغادرة والغرف${preview ? ` (${preview.arrivals.length + preview.departures.length + preview.roomsAttention.length})` : ''}` },
    { key: 'notes', label: `الملاحظات والبنود المفتوحة (${openItems.length})` }
  ];

  return (
    <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-3" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-3xl p-4 space-y-3 shadow-2xl text-xs max-h-[94vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        dir="rtl"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-black text-sm flex items-center gap-1.5">
            <span className="p-1.5 rounded-lg bg-[#0d2a45] text-amber-400">
              <HandCoins className="w-4 h-4" />
            </span>
            تسليم الوردية الكامل
            {preview && (
              <span className="text-slate-500 font-bold">
                — {SHIFT_AR[preview.shift.shiftName] || preview.shift.shiftName} ({preview.shift.shiftNumber}) • {preview.handoverDate}
              </span>
            )}
            <HelpTip text={HELP.shiftHandover} />
          </h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {loading && <div className="text-slate-500 font-bold">جاري تجهيز لقطة التسليم...</div>}
        {error && (
          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-bold">{error}</div>
        )}
        {preview?.alreadyHandedOver && !result && (
          <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300 font-bold">
            الوردية دي اتسلّمت بالفعل — التسليم مرة واحدة لكل وردية، وهتلاقيه في سجل تسليمات الورديات.
          </div>
        )}

        {result ? (
          <>
            <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 font-extrabold flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" /> تم تسليم الوردية وحفظ اللقطة — اطبع الملخص أو شاركه واتساب.
            </div>
            <HandoverSnapshotView snapshot={result} />
            <div className="flex justify-end no-print">
              <button onClick={onClose} className="btn-primary text-xs">إغلاق</button>
            </div>
          </>
        ) : (
          preview && (
            <>
              <div className="flex flex-wrap gap-1.5 no-print">
                {tabs.map((t) => (
                  <button
                    key={t.key}
                    onClick={() => setTab(t.key)}
                    className={`px-3 py-1.5 rounded-xl font-extrabold cursor-pointer ${
                      tab === t.key ? 'bg-[#0d2a45] text-amber-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {tab === 'count' && (
                <div className="space-y-2">
                  <div className="text-[11px] text-slate-500 font-semibold">
                    عدّ كل حاوية في درج الاستقبال واكتب المعدود فعلياً. المتوقع = رصيد الحاوية في الدرج + المعلّق المسجل في الوردية.
                    أي فرق لازم له سبب مكتوب.
                  </div>
                  {lines.map((l) => (
                    <div
                      key={l.containerId}
                      className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 p-2.5 rounded-xl border ${
                        l.discrepancy !== null && l.discrepancy !== 0
                          ? 'border-rose-300 bg-rose-50 dark:bg-rose-900/20'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <div className="min-w-[160px]">
                        <div className="font-extrabold">{l.nameAr}</div>
                        <div className="text-[11px] text-slate-500">
                          في الدرج {fmtMoney(l.portionBalance, l.currency)}
                          {l.pendingNet !== 0 && ` • معلّق ${fmtMoney(l.pendingNet, l.currency)}`}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500 font-bold">المتوقع</div>
                        <div className="font-black">{fmtMoney(l.expected, l.currency)}</div>
                      </div>
                      <div className="w-36">
                        <label className="text-[11px] text-slate-500 font-bold">المعدود فعلياً ({l.currency})</label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={counts[l.containerId] ?? ''}
                          onChange={(e) => setCounts({ ...counts, [l.containerId]: e.target.value })}
                          className="input font-bold"
                          placeholder="0.00"
                        />
                      </div>
                      <div className="min-w-[110px]">
                        {l.discrepancy === null ? (
                          <span className="text-slate-400 font-bold">لسه ما اتعدّش</span>
                        ) : l.discrepancy === 0 ? (
                          <span className="font-extrabold text-emerald-600">مطابق ✓</span>
                        ) : (
                          <span className="font-extrabold text-rose-600">
                            الفرق: {l.discrepancy > 0 ? '+' : ''}
                            {fmtMoney(l.discrepancy, l.currency)}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                  {hasDiscrepancy && (
                    <div>
                      <label className="label">سبب الفرق (إلزامي)</label>
                      <input
                        type="text"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        className="input"
                        placeholder="مثال: مصروف نقل اتدفع كاش ولسه ما اتسجلش"
                      />
                    </div>
                  )}

                  <div className="p-3 rounded-xl border-2 border-[#0d2a45]/20 space-y-2">
                    <div className="font-extrabold">التوقيع — مين بيستلم؟</div>
                    <div className="flex gap-1.5">
                      <button
                        onClick={() => setMode('incoming')}
                        className={`px-3 py-1.5 rounded-xl font-extrabold cursor-pointer ${mode === 'incoming' ? 'bg-[#0d2a45] text-white' : 'bg-slate-100 dark:bg-slate-800'}`}
                      >
                        المستلم موجود — يوقّع بكلمة سره
                      </button>
                      <button
                        onClick={() => setMode('manager')}
                        className={`px-3 py-1.5 rounded-xl font-extrabold cursor-pointer ${mode === 'manager' ? 'bg-[#0d2a45] text-white' : 'bg-slate-100 dark:bg-slate-800'}`}
                      >
                        المستلم غائب — اعتماد مدير
                      </button>
                    </div>
                    {mode === 'incoming' ? (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        <div>
                          <label className="label">الموظف المستلم</label>
                          <select value={incomingId} onChange={(e) => setIncomingId(e.target.value)} className="input">
                            <option value="">اختر المستلم</option>
                            {employees.map((e) => (
                              <option key={e.id} value={e.id}>{e.full_name}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="label">كلمة سر المستلم (يدخلها بنفسه)</label>
                          <input type="password" value={incomingPassword} onChange={(e) => setIncomingPassword(e.target.value)} className="input" autoComplete="off" />
                        </div>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        <div>
                          <label className="label">المدير المعتمد</label>
                          <select value={managerId} onChange={(e) => setManagerId(e.target.value)} className="input">
                            <option value="">اختر المدير</option>
                            {employees
                              .filter((e) => ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'].includes(e.role_code))
                              .map((e) => (
                                <option key={e.id} value={e.id}>{e.full_name}</option>
                              ))}
                          </select>
                        </div>
                        <div>
                          <label className="label">كلمة سر المدير (يدخلها بنفسه)</label>
                          <input type="password" value={managerPassword} onChange={(e) => setManagerPassword(e.target.value)} className="input" autoComplete="off" />
                        </div>
                      </div>
                    )}
                    <div className="md:w-1/2">
                      <label className="label">كلمة سرك أنت (المسلِّم) للتأكيد</label>
                      <input type="password" value={outgoingPassword} onChange={(e) => setOutgoingPassword(e.target.value)} className="input" autoComplete="off" />
                    </div>
                  </div>
                </div>
              )}

              {tab === 'money' && (
                <div className="space-y-3">
                  <div>
                    <div className="font-extrabold mb-1">
                      عمليات معلّقة في الدرج ({preview.pendingPayments.length}) — إجمالي {fmtMoney(preview.pendingTotal, preview.baseCurrency)}
                    </div>
                    {preview.pendingPayments.length === 0 ? (
                      <div className="text-slate-500 font-semibold">لا توجد عمليات معلّقة في الدرج.</div>
                    ) : (
                      <div className="space-y-1">
                        {preview.pendingPayments.slice(0, 8).map((p, i) => (
                          <div key={i} className="flex flex-wrap gap-x-3 p-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/10">
                            <b>{String(p.payment_number)}</b>
                            <span>{guestName(p)}</span>
                            <span>غرفة {String(p.room_number || '—')}</span>
                            <span>{String(p.container_name_ar || '—')}</span>
                            <span className="font-bold">{fmtMoney(Number(p.amount || 0), preview.baseCurrency)}</span>
                            <span className="px-1.5 rounded bg-amber-100 text-amber-700 font-bold text-[11px]">معلّق</span>
                          </div>
                        ))}
                        <MoreRows total={preview.pendingPayments.length} shown={8} />
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="font-extrabold mb-1">نزلاء عليهم مستحقات ({preview.dues.length})</div>
                    {preview.dues.length === 0 ? (
                      <div className="text-slate-500 font-semibold">لا توجد مستحقات قابلة للتحصيل الآن.</div>
                    ) : (
                      <div className="space-y-1">
                        {preview.dues.slice(0, 8).map((d, i) => (
                          <div key={i} className="flex flex-wrap gap-x-3 p-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/40">
                            <b>{guestName(d)}</b>
                            <span>غرفة {String(d.roomNumber || '—')}</span>
                            <span className="font-bold">
                              قابل للتحصيل: {fmtMoney(Number(d.collectableDue || 0), String(d.currency || preview.baseCurrency))}
                            </span>
                            {Boolean(d.hasPending) && (
                              <span className="px-1.5 rounded bg-amber-100 text-amber-700 font-bold text-[11px]">
                                معلّق {fmtMoney(Number(d.pendingAmount || 0), String(d.currency || preview.baseCurrency))}
                              </span>
                            )}
                          </div>
                        ))}
                        <MoreRows total={preview.dues.length} shown={8} />
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'ops' && (
                <div className="space-y-3">
                  <div>
                    <div className="font-extrabold mb-1">وصول قادم للوردية الجاية ({preview.arrivals.length})</div>
                    {preview.arrivals.slice(0, 6).map((a, i) => (
                      <div key={i} className="flex flex-wrap gap-x-3 p-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/40">
                        <b>{guestName(a)}</b>
                        <span>غرفة {String(a.room_number || '—')}</span>
                        <span>وصول {String(a.check_in_date)}</span>
                        <span>{String(a.booking_number)}</span>
                      </div>
                    ))}
                    {preview.arrivals.length === 0 && <div className="text-slate-500 font-semibold">لا وصول قادم.</div>}
                    <MoreRows total={preview.arrivals.length} shown={6} />
                  </div>
                  <div>
                    <div className="font-extrabold mb-1">مغادرة مستحقة ({preview.departures.length})</div>
                    {preview.departures.slice(0, 6).map((d, i) => (
                      <div key={i} className="flex flex-wrap gap-x-3 p-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/40">
                        <b>{guestName(d)}</b>
                        <span>غرفة {String(d.room_number || '—')}</span>
                        <span>مغادرة {String(d.check_out_date)}</span>
                        {Boolean(d.overdue) && (
                          <span className="px-1.5 rounded bg-rose-100 text-rose-700 font-bold text-[11px]">متأخرة عن المغادرة</span>
                        )}
                      </div>
                    ))}
                    {preview.departures.length === 0 && <div className="text-slate-500 font-semibold">لا مغادرة مستحقة.</div>}
                    <MoreRows total={preview.departures.length} shown={6} />
                  </div>
                  <div>
                    <div className="font-extrabold mb-1">غرف تحتاج انتباه ({preview.roomsAttention.length})</div>
                    <div className="flex flex-wrap gap-1.5">
                      {preview.roomsAttention.slice(0, 24).map((r, i) => (
                        <span key={i} className="px-2 py-1 rounded-lg bg-amber-50 dark:bg-amber-900/20 font-bold">
                          {String(r.room_number)} — {ROOM_STATUS_AR[String(r.status)] || String(r.hk_status)}
                        </span>
                      ))}
                      {preview.roomsAttention.length === 0 && (
                        <span className="text-slate-500 font-semibold">كل الغرف نظيفة وبدون صيانة مفتوحة.</span>
                      )}
                    </div>
                    <MoreRows total={preview.roomsAttention.length} shown={24} />
                  </div>
                  <div>
                    <div className="font-extrabold mb-1">مشاكل مفتوحة ({preview.openIssues.length})</div>
                    {preview.openIssues.slice(0, 6).map((o, i) => (
                      <div key={i} className="p-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/40 font-semibold">
                        {String(o.kind) === 'MAINTENANCE'
                          ? `صيانة ${String(o.ticket_number || '')} — ${String(o.title || '')}${o.room_number ? ` (غرفة ${String(o.room_number)})` : ''}`
                          : `ملاحظة نزيل ${guestName(o)} — ${String(o.title || '')}`}
                      </div>
                    ))}
                    {preview.openIssues.length === 0 && <div className="text-slate-500 font-semibold">لا مشاكل مفتوحة.</div>}
                    <MoreRows total={preview.openIssues.length} shown={6} />
                  </div>
                </div>
              )}

              {tab === 'notes' && (
                <div className="space-y-3">
                  <div>
                    <div className="font-extrabold mb-1">بنود مفتوحة تترحّل للوردية الجاية</div>
                    <div className="text-[11px] text-slate-500 font-semibold mb-1.5">
                      البنود اللي جت من التسليم اللي فات موجودة هنا — شيل اللي اتحل، وزوّد الجديد.
                    </div>
                    <div className="space-y-1">
                      {openItems.map((item, i) => (
                        <div key={i} className="flex items-center gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800/40 font-semibold">
                          <span className="flex-1">{item}</span>
                          <button
                            onClick={() => setOpenItems(openItems.filter((_, j) => j !== i))}
                            className="text-rose-600 font-extrabold cursor-pointer"
                          >
                            اتحلّت — شيلها
                          </button>
                        </div>
                      ))}
                      {openItems.length === 0 && <div className="text-slate-500 font-semibold">لا بنود مفتوحة.</div>}
                    </div>
                    <div className="flex gap-1.5 mt-2">
                      <input
                        type="text"
                        value={newItem}
                        onChange={(e) => setNewItem(e.target.value)}
                        className="input flex-1"
                        placeholder="بند جديد للوردية الجاية — مثال: نزيل غرفة 205 طلب سرير إضافي"
                      />
                      <button
                        onClick={() => {
                          if (newItem.trim()) {
                            setOpenItems([...openItems, newItem.trim()]);
                            setNewItem('');
                          }
                        }}
                        className="px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-extrabold cursor-pointer"
                      >
                        إضافة
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="label">ملاحظات حرة للوردية الجاية</label>
                    <textarea
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      className="input"
                      rows={3}
                      placeholder="أي حاجة المستلم لازم يعرفها..."
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 no-print">
                <div className="text-[11px] text-slate-500 font-semibold">
                  التسليم بيحفظ لقطة ثابتة ما تتعدلش — وإغلاق الوردية واستلام المدير للظرف خطوة منفصلة زي ما هي.
                </div>
                <div className="flex gap-2">
                  <button onClick={onClose} className="btn-secondary text-xs">إلغاء</button>
                  <button
                    onClick={submit}
                    disabled={busy || preview.alreadyHandedOver}
                    className="px-4 py-2 rounded-xl bg-amber-500 text-slate-950 font-extrabold text-xs disabled:opacity-40 cursor-pointer"
                  >
                    {busy ? 'جاري التسليم...' : 'تأكيد تسليم الوردية'}
                  </button>
                </div>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
};
