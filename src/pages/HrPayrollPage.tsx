import React, { useEffect, useMemo, useState } from 'react';
import { Calculator, Plus, Eye, Printer, RefreshCw, Send, Banknote, Undo2, ChevronDown, ChevronLeft, Lock, LockOpen } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtHrMoney as fmtMoney } from '../lib/hr';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import { PrintModal } from '../components/PrintModal';
import {
  canPayrollPrepare, canPayrollPay, canHrView, isManagerRole, salaryHidden, moneyOrHidden,
  RUN_STATUS_CLS, runStatusLabel, MONTH_AR, type PayrollRun, type PayrollLine, type MonthReview
} from '../lib/hr';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  ModalShell, PageSkeleton, inputCls, btnNavy, btnGold, btnGhost, btnDanger, btnGreen, field,
  BlockedState, LoadError, errMessage, ContainerSelect, Chip
} from '../components/HrShared';

export const HrPayrollPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = user.permissions || [];
  const canView = canHrView(perms);
  const canPrepare = canPayrollPrepare(perms);
  const canPay = canPayrollPay(perms);
  const [runs, setRuns] = useState<PayrollRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [selected, setSelected] = useState<PayrollRun | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{ runs: PayrollRun[] }>('/api/hr/payroll/runs');
      setRuns(res.runs || []);
      setBlocked(false);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const sorted = useMemo(() => [...runs].sort((a, b) => b.period_month.localeCompare(a.period_month)), [runs]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(sorted.length, perPage, 'runs');
  const pageItems = paginate(sorted, page, perPage);

  if (!canView) return <BlockedState lang={lang} />;
  if (loading) return <PageSkeleton title={ar ? 'مسير الرواتب' : 'Payroll Runs'} />;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  if (selected) {
    return (
      <RunDetail
        lang={lang} property={property} run={selected} user={user} currency={cur}
        onBack={() => { setSelected(null); load(); }}
        onMsg={setMsg}
      />
    );
  }

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <Calculator className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'مسير الرواتب' : 'Payroll Runs'}</h2>
          <HelpTip text={HELP.hrPayroll} label="شرح: مسير الرواتب" />
          <span className="text-xs text-slate-500">{runs.length} {ar ? 'مسير' : 'runs'}</span>
        </div>
        <div className="flex gap-1.5">
          {canPrepare && isManagerRole(user) && (
            <button onClick={() => setCloseOpen(true)} className={btnNavy + ' flex items-center gap-1'}>
              <Lock className="w-3.5 h-3.5" /> {ar ? 'مراجعة رصيد وإغلاق الشهر' : 'Balance review & month close'}
            </button>
          )}
          {canPrepare && (
            <button onClick={() => setCreateOpen(true)} className={btnGold + ' flex items-center gap-1'}>
              <Plus className="w-3.5 h-3.5" /> {ar ? 'إنشاء مسير شهر' : 'Create month run'}
            </button>
          )}
        </div>
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      {!canPrepare && !canPay && (
        <div className="shrink-0 px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold">
          {ar ? 'عرض فقط — صافي الرواتب مخفي عنك، ولا تظهر أزرار الاعتماد أو الصرف. الصافي لمدير الفندق والموارد البشرية والمحاسبة فقط.' : 'Read-only — net salaries are hidden from you, and approve/pay buttons are not shown. Net pay is for the hotel manager, HR and accounting only.'}
        </div>
      )}
      <p className="text-[11px] text-slate-500 shrink-0">
        {ar ? 'مسير واحد لكل شهر (سند واحد PAY-YYYY-NNNN وقيد واحد). المسودة تُعاد حسابها بحرية؛ بعد الاعتماد لا تعديل — الطريق الوحيد هو العكس وإعادة المسير. الصرف من حاوية واحدة أو حاوية لكل سطر.' : 'One run per month (one voucher PAY-YYYY-NNNN, one journal). Drafts recompute freely; after approval there is no editing — the only path is reversal and a corrected re-run. Pay from one container, or one per line.'}
      </p>

      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.length === 0 && (
          <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
            {ar ? 'لا توجد مسيرات بعد — أنشئ مسير الشهر الحالي.' : 'No runs yet — create the current month run.'}
          </div>
        )}
        {pageItems.map((r) => (
          <div key={r.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold truncate">
                {MONTH_AR(r.period_month)}
                <span className="ms-2 text-[11px] font-mono text-slate-500">{r.voucher_number}</span>
              </div>
              <div className="text-[11px] text-slate-500">
                {r.employee_count} {ar ? 'موظف' : 'employees'}
                {r.prepared_by_name ? ` • ${ar ? 'أعدّه' : 'Prepared by'} ${r.prepared_by_name}` : ''}
                {r.paid_at ? ` • ${ar ? 'صُرف' : 'Paid'} ${String(r.paid_at).slice(0, 10)}` : ''}
              </div>
            </div>
            <div className="text-center shrink-0">
              <div className="font-black text-sm">{salaryHidden(r.gross_total) ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(r.gross_total, cur)}</div>
              <div className="text-[10px] text-slate-500">{ar ? 'إجمالي' : 'Gross total'}</div>
            </div>
            <div className="text-center shrink-0">
              <div className="font-black text-sm text-emerald-700">{salaryHidden(r.net_total) ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(r.net_total, cur)}</div>
              <div className="text-[10px] text-slate-500">{ar ? 'صافي مستحق' : 'Net payable'}</div>
            </div>
            <Chip cls={RUN_STATUS_CLS[r.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{runStatusLabel(r.status, ar)}</Chip>
            <button onClick={() => setSelected(r)} className={btnNavy + ' flex items-center gap-1 shrink-0'}><Eye className="w-3.5 h-3.5" />{ar ? 'فتح المسير' : 'Open run'}</button>
          </div>
        ))}
        {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
      </div>
      <div className="shrink-0">
        <Pagination page={page} totalPages={totalPages} onPage={setPage} total={sorted.length} perPage={perPage} lang={lang} />
      </div>

      {createOpen && (
        <CreateRunModal
          lang={lang} onClose={() => setCreateOpen(false)}
          onDone={(m, run) => { setMsg(m); setCreateOpen(false); load(); if (run) setSelected(run); }}
        />
      )}

      {closeOpen && (
        <MonthCloseModal
          lang={lang} currency={cur} onClose={() => setCloseOpen(false)}
          onDone={(m) => { setMsg(m); setCloseOpen(false); load(); }}
        />
      )}
    </div>
  );
};

// ===== Create draft run =====
function CreateRunModal({ lang, onClose, onDone }: {
  lang: Lang; onClose: () => void; onDone: (m: string, run?: PayrollRun) => void;
}) {
  const ar = lang === 'ar';
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await apiFetch<{ run: PayrollRun }>(
        '/api/hr/payroll/runs',
        { method: 'POST', idempotent: true, body: JSON.stringify({ periodMonth: month }) }
      );
      onDone(ar ? `تم إنشاء مسير ${MONTH_AR(month)} كمسودة — راجع السطور قبل إرساله للاعتماد.` : `Run for ${MONTH_AR(month)} created as draft — review the lines before submitting for approval.`, r.run);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={ar ? 'إنشاء مسير شهر' : 'Create month run'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <p className="text-[11px] text-slate-500">
          {ar ? 'يُحسب كل موظف نشط من الحضور والإجازات المعتمدة والسلف المفتوحة ورصيد البوفيه — حسب معادلة الإعدادات (الراتب ÷ 30 لليوم). شهر واحد = مسير واحد؛ تكرار الشهر يرجع المسير الموجود.' : 'Every active employee is computed from attendance, approved leaves, open advances and buffet balance — per the settings formula (base ÷ 30 per day). One month = one run; repeating the month returns the existing run.'}
        </p>
        {field(ar ? 'الشهر' : 'Month', <input type="month" className={inputCls} value={month} onChange={(e) => setMonth(e.target.value)} required />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : ar ? 'إنشاء المسودة' : 'Create draft'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Run detail =====
function RunDetail({ lang, property, run, user, currency, onBack, onMsg }: {
  lang: Lang; property: HotelProperty | null; run: PayrollRun; user: UserSession; currency: string;
  onBack: () => void; onMsg: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const perms = user.permissions || [];
  const canPrepare = canPayrollPrepare(perms);
  const canPay = canPayrollPay(perms);
  // Reverse needs hr.payroll.prepare AND a manager role on the server —
  // hr.payroll.pay alone (accounting) must not see the button.
  const canReverse = canPrepare && isManagerRole(user);
  const [detail, setDetail] = useState<{ run: PayrollRun; lines: PayrollLine[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [correctLine, setCorrectLine] = useState<PayrollLine | null>(null);
  const [payslip, setPayslip] = useState<{ line: PayrollLine; run: PayrollRun } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ run: PayrollRun; lines: PayrollLine[] }>(`/api/hr/payroll/runs/${run.id}`);
      // Lines carry the computed remainder as camelCase `buffetRemaining`
      // and NO buffet_balance column. Balance = deduction + remaining
      // before pay; after pay the live balance already excludes the
      // deduction, so balance = remaining.
      const paid = res.run?.status === 'PAID';
      const lines = (res.lines || []).map((l) => {
        const remaining = l.buffetRemaining ?? l.buffet_remaining;
        const deducted = l.buffet_deduction;
        // Redacted callers get buffet_deduction DELETED (not 0) — keep
        // the balance null so it renders "مخفي", never a fake 0.00.
        return {
          ...l,
          buffet_remaining: remaining ?? null,
          buffet_balance: (remaining == null || deducted == null) ? null : (paid ? remaining : deducted + remaining)
        };
      });
      setDetail({ run: res.run, lines });
      setError('');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [run.id]);

  const act = async (path: string, body: Record<string, unknown>, okMsg: string) => {
    setBusy(true);
    try {
      await apiFetch(path, { method: 'POST', idempotent: true, body: JSON.stringify(body) });
      onMsg(okMsg);
      load();
    } catch (e) {
      onMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const r = detail?.run || run;
  const lines = detail?.lines || [];
  const isDraft = r.status === 'DRAFT';
  const isApproved = r.status === 'APPROVED';
  const isPaid = r.status === 'PAID';
  const totalsHidden = salaryHidden(r.net_total);

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <button onClick={onBack} className={btnGhost + ' flex items-center gap-1'}><ChevronLeft className="w-3.5 h-3.5" />{ar ? 'كل المسيرات' : 'All runs'}</button>
        <h2 className="text-lg font-extrabold">{ar ? 'مسير' : 'Run'} {MONTH_AR(r.period_month)}</h2>
        <span className="text-xs font-mono text-slate-500">{r.voucher_number}</span>
        <Chip cls={RUN_STATUS_CLS[r.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{runStatusLabel(r.status, ar)}</Chip>
        <div className="flex gap-1.5 ms-auto flex-wrap">
          {canPrepare && isDraft && (
            <>
              <button disabled={busy} onClick={() => act(`/api/hr/payroll/runs/${r.id}/recompute`, {}, ar ? 'تمت إعادة حساب المسودة.' : 'Draft recomputed.')} className={btnGhost + ' flex items-center gap-1'}>
                <RefreshCw className="w-3.5 h-3.5" />{ar ? 'إعادة حساب' : 'Recompute'}
              </button>
              <button disabled={busy} onClick={() => act(`/api/hr/payroll/runs/${r.id}/submit`, {}, ar ? 'تم إرسال المسير لمركز الموافقات — مبلغ الاعتماد هو الصافي الإجمالي.' : 'Run submitted to the Approvals Center — approval amount is the net total.')} className={btnNavy + ' flex items-center gap-1'}>
                <Send className="w-3.5 h-3.5" />{ar ? 'إرسال للاعتماد' : 'Submit for approval'}
              </button>
            </>
          )}
          {canPay && isApproved && (
            <button onClick={() => setPayOpen(true)} className={btnGreen + ' flex items-center gap-1'}>
              <Banknote className="w-3.5 h-3.5" />{ar ? 'صرف الرواتب' : 'Pay salaries'}
            </button>
          )}
          {canReverse && (isApproved || isPaid) && (
            <button onClick={() => setReverseOpen(true)} className={btnDanger + ' flex items-center gap-1'}>
              <Undo2 className="w-3.5 h-3.5" />{ar ? 'عكس المسير' : 'Reverse run'}
            </button>
          )}
          {canPrepare && r.status === 'REJECTED' && (
            <button disabled={busy} onClick={() => act(`/api/hr/payroll/runs/${r.id}/reopen`, {}, ar ? 'تمت إعادة فتح المسير كمسودة — صحّح السطور وأعد إرساله.' : 'Run reopened as draft — correct the lines and resubmit.')} className={btnNavy + ' flex items-center gap-1'}>
              <RefreshCw className="w-3.5 h-3.5" />{ar ? 'إعادة فتح كمسودة' : 'Reopen as draft'}
            </button>
          )}
        </div>
      </div>
      {error && <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{error}</div>}
      {r.status === 'REJECTED' && (
        <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">
          {ar ? 'رُفض المسير — اضغط «إعادة فتح كمسودة» ثم صحّح السطور وأعد إرساله. الرفض ليس نهائياً.' : 'Run was rejected — press "Reopen as draft", correct the lines and resubmit. Rejection is not terminal.'}
        </div>
      )}
      <div className="grid grid-cols-3 gap-2 shrink-0 text-center">
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'موظفون' : 'Employees'}</div>
          <div className="text-base font-black">{r.employee_count}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'إجمالي' : 'Gross total'}</div>
          <div className="text-base font-black">{totalsHidden ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(r.gross_total, currency)}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'صافي مستحق' : 'Net payable'}</div>
          <div className="text-base font-black text-emerald-700">{totalsHidden ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(r.net_total, currency)}</div>
        </div>
      </div>
      <p className="text-[11px] text-slate-500 shrink-0">
        {ar ? 'المعادلة: الصافي المستحق للصرف = المستحق − (سلف مسحوبة + خصم غياب + خصم تأخير + خصم بوفيه). عند الاعتماد يُرحَّل قيد واحد: مدين 5301 الإجمالي / دائن 2302 الصافي + 1207 السلف + 1203 البوفيه.' : 'Formula: net payable = entitlement − (advances drawn + absence + late + buffet). On approval one journal posts: Dr 5301 gross / Cr 2302 net + 1207 advances + 1203 buffet.'}
      </p>

      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {!loading && lines.length === 0 && (
        <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد سطور في هذا المسير.' : 'No lines in this run.'}</div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5">
        {lines.map((l) => {
          const open = expanded === l.id;
          return (
            <div key={l.id} className="rounded-xl border bg-white dark:bg-slate-900">
              <button onClick={() => setExpanded(open ? null : l.id)} className="w-full flex items-center gap-2 px-3 py-2 text-start">
                <ChevronDown className={`w-4 h-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">{l.full_name || `#${l.employee_id}`} <span className="text-[11px] font-mono text-slate-500">{l.employee_code || ''}</span></div>
                  <div className="text-[11px] text-slate-500">
                    {ar ? 'أساسي' : 'Base'} {moneyOrHidden(l.base_salary, currency)}
                    {` • ${ar ? 'بدلات' : 'Allow.'} ${moneyOrHidden(l.allowances, currency)}`}
                    {(l.absent_days || 0) > 0 ? ` • ${ar ? 'غياب' : 'Absent'} ${l.absent_days} ${ar ? 'يوم' : 'd'}` : ''}
                    {(l.late_minutes || 0) > 0 ? ` • ${ar ? 'تأخير' : 'Late'} ${l.late_minutes} ${ar ? 'دقيقة' : 'min'}` : ''}
                  </div>
                </div>
                <div className="text-center shrink-0 hidden sm:block">
                  <div className="font-black text-sm">{moneyOrHidden(l.gross_salary, currency)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'إجمالي' : 'Gross'}</div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm text-emerald-700">{moneyOrHidden(l.net_salary, currency)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'صافي' : 'Net'}</div>
                </div>
                {(l.buffet_deduction || 0) > 0 && (
                  <span className="shrink-0 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">{ar ? `بوفيه ${fmtMoney(l.buffet_deduction, currency)}` : `Buffet ${fmtMoney(l.buffet_deduction, currency)}`}</span>
                )}
              </button>
              {open && (
                <div className="border-t px-3 py-2 text-xs space-y-1.5">
                  <LineBreakdown lang={lang} currency={currency} line={l} />
                  <div className="flex gap-1.5 pt-1">
                    {canPrepare && isDraft && (
                      <button onClick={() => setCorrectLine(l)} className={btnGhost}>{ar ? 'تصحيح السطر (بسبب)' : 'Correct line (with reason)'}</button>
                    )}
                    {isManagerRole(user) && isDraft && (l.late_deduction || 0) > 0 && (
                      <button disabled={busy} onClick={() => {
                        const reason = window.prompt(ar ? 'سبب إعفاء خصم التأخير (دقائق التأخير المسجلة لن تتغير):' : 'Reason for waiving the late deduction (recorded minutes stay):');
                        if (reason?.trim()) act(`/api/hr/payroll/runs/${r.id}/lines/${l.id}/waive-late`, { reason: reason.trim() }, ar ? 'تم إعفاء خصم التأخير بقرار المدير.' : 'Late deduction waived by manager decision.');
                      }} className={btnGhost}>{ar ? 'إعفاء خصم التأخير' : 'Waive late deduction'}</button>
                    )}
                    <button onClick={() => setPayslip({ line: l, run: r })} className={btnNavy + ' flex items-center gap-1'}>
                      <Printer className="w-3.5 h-3.5" />{ar ? 'كشف الراتب' : 'Payslip'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {payOpen && (
        <PayRunModal lang={lang} currency={currency} run={r} onClose={() => setPayOpen(false)} onDone={(m) => { setPayOpen(false); onMsg(m); load(); }} />
      )}
      {reverseOpen && (
        <ReverseModal lang={lang} run={r} onClose={() => setReverseOpen(false)} onDone={(m) => { setReverseOpen(false); onMsg(m); load(); }} />
      )}
      {correctLine && (
        <CorrectLineModal lang={lang} currency={currency} line={correctLine} runId={r.id} onClose={() => setCorrectLine(null)} onDone={(m) => { setCorrectLine(null); onMsg(m); load(); }} />
      )}
      {payslip && (
        <PayslipModal lang={lang} property={property} currency={currency} line={payslip.line} run={payslip.run} onClose={() => setPayslip(null)} />
      )}
    </div>
  );
}

function LineBreakdown({ lang, currency, line }: { lang: Lang; currency: string; line: PayrollLine }) {
  const ar = lang === 'ar';
  const row = (label: string, value: React.ReactNode) => (
    <div className="flex justify-between gap-2 py-0.5 border-b border-slate-100 dark:border-slate-800 last:border-0">
      <span className="text-slate-500">{label}</span>
      <span className="font-bold">{value}</span>
    </div>
  );
  return (
    <div>
      {row(ar ? 'الراتب الأساسي' : 'Base salary', moneyOrHidden(line.base_salary, currency))}
      {row(ar ? 'البدلات' : 'Allowances', moneyOrHidden(line.allowances, currency))}
      {(line.overtime_hours || 0) > 0 && row(ar ? `إضافي (${line.overtime_hours} ساعة)` : `Overtime (${line.overtime_hours}h)`, moneyOrHidden(line.overtime_amount, currency))}
      {(line.extra_shifts_count || 0) > 0 && row(ar ? `ورديات إضافية: ${line.extra_shifts_count} × ${line.extra_shifts_amount && line.extra_shifts_count ? Math.round((line.extra_shifts_amount / line.extra_shifts_count) * 100) / 100 : 0}` : `Extra shifts: ${line.extra_shifts_count}`, moneyOrHidden(line.extra_shifts_amount, currency))}
      {(line.night_differential_amount || 0) > 0 && row(ar ? `بدل ليلي (${line.night_hours || 0} ساعة)` : `Night differential (${line.night_hours || 0}h)`, moneyOrHidden(line.night_differential_amount, currency))}
      {row(ar ? 'المستحق قبل الخصومات' : 'Entitlement before deductions', moneyOrHidden(line.gross_salary == null ? null : (line.gross_salary || 0) + (line.absence_deduction || 0) + (line.late_deduction || 0) + (line.early_departure_deduction || 0), currency))}
      {row(ar ? 'سلف مسحوبة' : 'Advances drawn', `− ${moneyOrHidden(line.advance_installment, currency)}`)}
      {row(ar ? `خصم غياب (${line.absent_days || 0} يوم)` : `Absence deduction (${line.absent_days || 0} days)`, `− ${moneyOrHidden(line.absence_deduction, currency)}`)}
      {row(
        line.late_waived
          ? (ar ? `خصم تأخير (${line.late_minutes || 0} دقيقة) — معفى بقرار المدير` : `Late deduction (${line.late_minutes || 0} min) — waived by manager`)
          : (ar ? `خصم تأخير (${line.late_minutes || 0} دقيقة)` : `Late deduction (${line.late_minutes || 0} min)`),
        `− ${moneyOrHidden(line.late_deduction, currency)}`
      )}
      {row(ar ? 'خصم بوفيه' : 'Buffet deduction', `− ${moneyOrHidden(line.buffet_deduction, currency)}`)}
      {(line.early_departure_deduction || 0) > 0 && row(ar ? 'خصم انصراف مبكر' : 'Early departure deduction', `− ${moneyOrHidden(line.early_departure_deduction, currency)}`)}
      <div className="flex justify-between gap-2 py-1">
        <span className="font-extrabold">{ar ? 'الصافي المستحق للصرف' : 'Net payable'}</span>
        <span className="font-black text-emerald-700">{moneyOrHidden(line.net_salary, currency)}</span>
      </div>
      <div className="text-[11px] text-slate-500">
        {ar ? 'أيام مدفوعة (حضور + راحة + إجازة مدفوعة):' : 'Paid days (worked + rest + paid leave):'} {line.present_days ?? '—'}
        {(line.rest_days != null || line.paid_leave_days != null) && (ar ? ` (منها راحة ${line.rest_days ?? 0} + إجازة مدفوعة ${line.paid_leave_days ?? 0})` : ` (incl. rest ${line.rest_days ?? 0} + paid leave ${line.paid_leave_days ?? 0})`)}
        {line.payslip_number ? ` • ${line.payslip_number}` : ''}
      </div>
    </div>
  );
}

// ===== Pay run modal (container picker) =====
function PayRunModal({ lang, currency, run, onClose, onDone }: {
  lang: Lang; currency: string; run: PayrollRun; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [containerId, setContainerId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!containerId) { setErr(ar ? 'اختر الحاوية التي تُصرف منها الرواتب.' : 'Choose the container salaries are paid from.'); return; }
    setBusy(true);
    try {
      await apiFetch(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', idempotent: true, body: JSON.stringify({ containerId }) });
      onDone(ar ? `تم صرف مسير ${MONTH_AR(run.period_month)} — قيد: مدين 2302 / دائن الحاوية، و2302 للشهر أصبح صفراً.` : `Run for ${MONTH_AR(run.period_month)} paid — journal: Dr 2302 / Cr container; 2302 for the month is now zero.`);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'صرف الرواتب — ' : 'Pay salaries — '}${MONTH_AR(run.period_month)}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <div className="text-sm">{ar ? 'الصافي الإجمالي المستحق:' : 'Total net payable:'} <b>{salaryHidden(run.net_total) ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(run.net_total, currency)}</b></div>
        <p className="text-[11px] text-slate-500">{ar ? 'الصرف عملية واحدة لكل السطور — إذا كان رصيد الحاوية غير كافٍ يُرفض المسير كاملاً ولا يُدفع نصفه أبداً. القيد: مدين 2302 رواتب مستحقة / دائن حساب الحاوية.' : 'Payment is one atomic operation for all lines — if the container balance is short the whole run is refused, never half-paid. Journal: Dr 2302 salary payable / Cr container account.'}</p>
        <ContainerSelect lang={lang} currency={currency} value={containerId} onChange={setContainerId} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || !containerId} className={btnGreen}>{busy ? '…' : ar ? 'تأكيد الصرف' : 'Confirm payment'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Reverse modal =====
function ReverseModal({ lang, run, onClose, onDone }: {
  lang: Lang; run: PayrollRun; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) { setErr(ar ? 'سبب العكس مطلوب.' : 'A reversal reason is required.'); return; }
    setBusy(true);
    try {
      await apiFetch(`/api/hr/payroll/runs/${run.id}/reverse`, { method: 'POST', idempotent: true, body: JSON.stringify({ reason: reason.trim() }) });
      onDone(ar ? 'تم عكس المسير بقيد معكوس — الشهر متاح لمسير مصحح بسند جديد، واستُعيدت السلف والبوفيه.' : 'Run reversed with a mirror journal — the month is free for a corrected re-run with a new voucher; advances and buffet restored.');
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'عكس المسير — ' : 'Reverse run — '}${MONTH_AR(run.period_month)}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <p className="text-[11px] text-slate-500">{ar ? 'لا تعديل أبداً على مسير مرحَّل. العكس يرحّل قيداً معكوساً (سند + ‎-R)، ويعيد السلف والبوفيه، ويحرر الشهر لمسير مصحح.' : 'A posted run is never edited. Reversal posts a mirror journal (voucher + -R), restores advances and buffet, and frees the month for a corrected run.'}</p>
        {field(ar ? 'سبب العكس (إجباري)' : 'Reversal reason (required)', <textarea rows={2} className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnDanger}>{busy ? '…' : ar ? 'تأكيد العكس' : 'Confirm reversal'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Manual line correction (DRAFT only) =====
function CorrectLineModal({ lang, currency, line, runId, onClose, onDone }: {
  lang: Lang; currency: string; line: PayrollLine; runId: number; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [net, setNet] = useState(line.net_salary != null ? String(line.net_salary) : '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) { setErr(ar ? 'سبب التصحيح مطلوب — يُسجَّل في سجل التدقيق.' : 'A correction reason is required — it is written to the audit log.'); return; }
    setBusy(true);
    try {
      await apiFetch(`/api/hr/payroll/runs/${runId}/lines/${line.id}`, { method: 'PUT', idempotent: true, body: JSON.stringify({ netSalary: net === '' ? null : Number(net), reason: reason.trim() }) });
      onDone(ar ? 'تم تصحيح السطر وسُجِّل في التدقيق.' : 'Line corrected and audit-logged.');
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'تصحيح سطر — ' : 'Correct line — '}${line.full_name || ''}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <p className="text-[11px] text-slate-500">{ar ? 'تصحيح يدوي في المسودة فقط — يتطلب سبباً ويُسجَّل في التدقيق قبل/بعد. القيمة المصححة هي التي تُرحَّل.' : 'Manual correction in DRAFT only — requires a reason and is audit-logged before/after. The corrected amount is what posts.'}</p>
        {field(ar ? `الصافي المصحح (${currency})` : `Corrected net (${currency})`, <input type="number" min={0} step="0.01" className={inputCls} value={net} onChange={(e) => setNet(e.target.value)} />)}
        {field(ar ? 'سبب التصحيح (إجباري)' : 'Correction reason (required)', <textarea rows={2} className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnNavy}>{busy ? '…' : ar ? 'حفظ التصحيح' : 'Save correction'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Payslip print (buffet is its own line, never merged) =====
// Fetches the dedicated payslip endpoint so the advance voucher number
// and the settings snapshot come from the server, not from the run
// line (the line carries advance_id only, never the voucher).
function PayslipModal({ lang, property, currency, line, run, onClose }: {
  lang: Lang; property: HotelProperty | null; currency: string; line: PayrollLine; run: PayrollRun; onClose: () => void;
}) {
  const ar = lang === 'ar';
  const [slip, setSlip] = useState<{
    line: PayrollLine;
    advance?: { voucher_number?: string; amount?: number; remaining?: number } | null;
    advances?: Array<{ voucher_number?: string; deducted?: number }>;
    employee?: { fullName?: string; employeeCode?: string };
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    apiFetch<{ payslip: { line: PayrollLine; advance?: { voucher_number?: string; amount?: number; remaining?: number } | null; advances?: Array<{ voucher_number?: string; deducted?: number }>; employee?: { fullName?: string; employeeCode?: string } } }>(
      `/api/hr/payroll/runs/${run.id}/payslip/${line.employee_id}`
    )
      .then((r) => { if (alive) { setSlip(r.payslip); setLoading(false); } })
      .catch(() => { if (alive) { setFailed(true); setLoading(false); } });
    return () => { alive = false; };
  }, [run.id, line.employee_id]);
  // Fallback: the run line passed in (same figures, no advance voucher).
  const l = slip?.line || line;
  const advanceVoucher = (slip?.advances?.map((a) => a.voucher_number).filter(Boolean).join('، ')) || slip?.advance?.voucher_number || line.advance_voucher || '';
  const row = (label: string, value: string, bold = false) => (
    <div className="flex justify-between py-1 border-b border-slate-100 last:border-0">
      <span className="text-slate-600">{label}</span>
      <span className={bold ? 'font-black' : 'font-bold'}>{value}</span>
    </div>
  );
  return (
    <PrintModal open onClose={onClose} title={ar ? 'كشف راتب' : 'Payslip'} lang={lang} property={property}>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري تحميل كشف الراتب…' : 'Loading payslip…'}</div>}
      {!loading && (
      <div className="space-y-3 text-sm">
        {failed && <div className="text-[11px] text-amber-700">{ar ? 'تعذر تحميل تفاصيل كشف الراتب من الخادم — المعروض أرقام سطر المسير.' : 'Could not load the payslip details from the server — showing the run-line figures.'}</div>}
        <div className="flex justify-between">
          <div><div className="font-extrabold text-base">{slip?.employee?.fullName || l.full_name}</div><div className="text-xs text-slate-500">{slip?.employee?.employeeCode || l.employee_code || ''}</div></div>
          <div className="text-end text-xs">
            <div className="font-bold">{MONTH_AR(run.period_month)}</div>
            <div className="font-mono text-slate-500">{l.payslip_number || run.voucher_number}</div>
          </div>
        </div>
        <div>
          {row(ar ? 'الراتب الأساسي' : 'Base salary', moneyOrHidden(l.base_salary, currency))}
          {row(ar ? 'البدلات' : 'Allowances', moneyOrHidden(l.allowances, currency))}
          {(l.overtime_amount || 0) > 0 && row(ar ? 'إضافي' : 'Overtime', moneyOrHidden(l.overtime_amount, currency))}
          {(l.extra_shifts_count || 0) > 0 && row(ar ? `ورديات إضافية: ${l.extra_shifts_count} × ${l.extra_shifts_amount && l.extra_shifts_count ? Math.round((l.extra_shifts_amount / l.extra_shifts_count) * 100) / 100 : 0}` : `Extra shifts: ${l.extra_shifts_count}`, moneyOrHidden(l.extra_shifts_amount, currency))}
          {(l.night_differential_amount || 0) > 0 && row(ar ? `بدل ليلي (${l.night_hours || 0} ساعة)` : `Night differential (${l.night_hours || 0}h)`, moneyOrHidden(l.night_differential_amount, currency))}
          {row(ar ? 'المستحق قبل الخصومات' : 'Entitlement before deductions', moneyOrHidden(l.gross_salary == null ? null : (l.gross_salary || 0) + (l.absence_deduction || 0) + (l.late_deduction || 0) + (l.early_departure_deduction || 0), currency), true)}
        </div>
        <div>
          <div className="font-extrabold text-xs text-slate-500 mb-1">{ar ? 'الخصومات' : 'Deductions'}</div>
          {row(
            ar ? `سلف مسحوبة${advanceVoucher ? ` (${advanceVoucher})` : ''}` : `Advances drawn${advanceVoucher ? ` (${advanceVoucher})` : ''}`,
            `− ${moneyOrHidden(l.advance_installment, currency)}`
          )}
          {row(ar ? `خصم غياب (${l.absent_days || 0} يوم)` : `Absence deduction (${l.absent_days || 0} days)`, `− ${moneyOrHidden(l.absence_deduction, currency)}`)}
          {row(
            l.late_waived
              ? (ar ? `خصم تأخير (${l.late_minutes || 0} دقيقة) — معفى بقرار المدير` : `Late deduction (${l.late_minutes || 0} min) — waived by manager`)
              : (ar ? `خصم تأخير (${l.late_minutes || 0} دقيقة)` : `Late deduction (${l.late_minutes || 0} min)`),
            `− ${moneyOrHidden(l.late_deduction, currency)}`
          )}
          {row(ar ? 'خصم بوفيه' : 'Buffet deduction', `− ${moneyOrHidden(l.buffet_deduction, currency)}`)}
          {(l.early_departure_deduction || 0) > 0 && row(ar ? 'خصم انصراف مبكر' : 'Early departure deduction', `− ${moneyOrHidden(l.early_departure_deduction, currency)}`)}
        </div>
        <div className="flex justify-between pt-2 border-t-2 border-slate-900">
          <span className="font-extrabold">{ar ? 'الصافي المستحق للصرف' : 'Net payable'}</span>
          <span className="font-black text-base">{moneyOrHidden(l.net_salary, currency)}</span>
        </div>
        <div className="text-[11px] text-slate-500">
          {ar ? 'أيام مدفوعة (حضور + راحة + إجازة مدفوعة):' : 'Paid days (worked + rest + paid leave):'} {l.present_days ?? '—'}
          {ar ? ' — حُسب حسب إعدادات الموارد البشرية السارية وقت إنشاء المسير.' : ' — computed under the HR settings in effect when the run was created.'}
        </div>
      </div>
      )}
    </PrintModal>
  );
}

// ===== Balance review + month close (GAP item 2, migration 044) =====
// The review is the evidence shown BEFORE the lock: run state +
// GL balances (2302/1207/1203) + trial balance + the blockers that
// must be empty first. Close locks the month: no new run, no
// recompute, no correction, no leave approval inside it — only a
// manager reopen (reason required, audited) unlocks it again.
function MonthCloseModal({ lang, currency, onClose, onDone }: {
  lang: Lang; currency: string; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [review, setReview] = useState<MonthReview | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState('');
  const [reopenReason, setReopenReason] = useState('');
  const load = async (m: string) => {
    setLoading(true);
    setErr('');
    try {
      const res = await apiFetch<{ review: MonthReview }>(`/api/hr/payroll/month-review?month=${m}`);
      setReview(res.review);
    } catch (e) {
      setErr(errMessage(e));
      setReview(null);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(month); }, [month]);
  const close = async () => {
    setBusy(true);
    setErr('');
    try {
      await apiFetch('/api/hr/payroll/month-close', { method: 'POST', idempotent: true, body: JSON.stringify({ periodMonth: month, notes: notes.trim() }) });
      onDone(ar ? `تم إغلاق شهر ${MONTH_AR(month)} — لن يقبل أي تعديل حتى إعادة الفتح.` : `Month ${MONTH_AR(month)} closed — no changes accepted until reopened.`);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const reopen = async () => {
    if (!reopenReason.trim()) { setErr(ar ? 'سبب إعادة الفتح مطلوب — يُسجَّل في التدقيق.' : 'A reopen reason is required — it is audit-logged.'); return; }
    setBusy(true);
    setErr('');
    try {
      await apiFetch('/api/hr/payroll/month-reopen', { method: 'POST', idempotent: true, body: JSON.stringify({ periodMonth: month, reason: reopenReason.trim() }) });
      onDone(ar ? `تمت إعادة فتح شهر ${MONTH_AR(month)} — يمكن التعديل من جديد.` : `Month ${MONTH_AR(month)} reopened — changes are possible again.`);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const isClosed = review?.close?.status === 'CLOSED';
  return (
    <ModalShell title={`${ar ? 'مراجعة رصيد وإغلاق الشهر — ' : 'Balance review & month close — '}${MONTH_AR(month)}`} onClose={onClose}>
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className={inputCls + ' w-40'} />
          <button onClick={() => load(month)} className={btnGhost}>{ar ? 'تحديث المراجعة' : 'Refresh review'}</button>
          {isClosed && <Chip cls="bg-rose-100 text-rose-800 border-rose-200">{ar ? `مغلق منذ ${String(review?.close?.closed_at || '').slice(0, 10)}` : `Closed since ${String(review?.close?.closed_at || '').slice(0, 10)}`}</Chip>}
          {review?.close?.status === 'REOPENED' && <Chip cls="bg-amber-100 text-amber-800 border-amber-200">{ar ? 'أُعيد فتحه من قبل' : 'Reopened before'}</Chip>}
        </div>
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {loading && <div className="text-xs text-slate-500">{ar ? 'جاري تحميل المراجعة…' : 'Loading review…'}</div>}
        {review && (
          <>
            <div className="rounded-xl border px-3 py-2 text-xs space-y-1">
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'مسير الشهر' : 'Month run'}</span><span className="font-bold">{review.run ? `${review.run.voucherNumber} — ${runStatusLabel(review.run.status, ar)}` : (ar ? 'لا يوجد مسير' : 'No run')}</span></div>
              {review.run && (
                <>
                  <div className="flex justify-between"><span className="text-slate-500">{ar ? 'إجمالي / صافي' : 'Gross / net'}</span><span className="font-bold">{moneyOrHidden(review.run.grossTotal, currency)} / {moneyOrHidden(review.run.netTotal, currency)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500">{ar ? 'موظفون' : 'Employees'}</span><span className="font-bold">{review.run.employeeCount}</span></div>
                </>
              )}
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'موظفون نشطون' : 'Active employees'}</span><span className="font-bold">{review.activeEmployees}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'حضور الشهر (حاضر / متأخر / غائب / إجازة)' : 'Month attendance (present / late / absent / leave)'}</span><span className="font-bold" dir="ltr">{review.attendance.present} / {review.attendance.late} / {review.attendance.absent} / {review.attendance.leave}</span></div>
            </div>
            <div className="rounded-xl border px-3 py-2 text-xs space-y-1">
              <div className="font-extrabold text-[11px] text-slate-500">{ar ? 'أرصدة الحسابات بعد الصرف (يجب أن تكون صفرًا)' : 'Account balances after payment (must be zero)'}</div>
              {review.glBalances.map((b) => (
                <div key={b.code} className="flex justify-between">
                  <span className="text-slate-500">{b.code} — {b.nameAr}</span>
                  <span className={`font-bold ${b.debitBalance > 0 || b.creditBalance > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>
                    {b.debitBalance > 0 ? `${ar ? 'مدين' : 'Dr'} ${fmtMoney(b.debitBalance, currency)}` : b.creditBalance > 0 ? `${ar ? 'دائن' : 'Cr'} ${fmtMoney(b.creditBalance, currency)}` : '0'}
                  </span>
                </div>
              ))}
              <div className="flex justify-between border-t pt-1">
                <span className="text-slate-500">{ar ? 'ميزان المراجعة' : 'Trial balance'}</span>
                <span className={`font-black ${review.trialBalance.balanced ? 'text-emerald-700' : 'text-rose-700'}`}>
                  {fmtMoney(review.trialBalance.totalDebit, currency)} = {fmtMoney(review.trialBalance.totalCredit, currency)} {review.trialBalance.balanced ? '✓' : '⚠'}
                </span>
              </div>
            </div>
            {review.warnings.length > 0 && (
              <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold space-y-0.5">
                {review.warnings.map((w, i) => <div key={i}>⚠ {w}</div>)}
              </div>
            )}
            {review.blockers.length > 0 && (
              <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold space-y-0.5">
                <div className="font-extrabold">{ar ? 'لا يمكن الإغلاق قبل معالجة:' : 'Cannot close before fixing:'}</div>
                {review.blockers.map((b) => <div key={b.code}>• {b.messageAr}</div>)}
              </div>
            )}
            {review.blockers.length === 0 && !isClosed && (
              <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">
                {ar ? 'المراجعة نظيفة — المسير مصروف، وميزان المراجعة متوازن، ولا معلقات. الإغلاق يقفل الشهر ضد أي تعديل.' : 'Review is clean — the run is paid, the trial balance is balanced, nothing is pending. Closing locks the month against any change.'}
              </div>
            )}
            {!isClosed && (
              <>
                {field(ar ? 'ملاحظة الإغلاق (اختياري)' : 'Close note (optional)', <input className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} />)}
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
                  <button disabled={busy || !review.canClose} onClick={close} className={btnNavy + ' flex items-center gap-1'}>
                    <Lock className="w-3.5 h-3.5" />{busy ? '…' : ar ? 'إغلاق الشهر' : 'Close month'}
                  </button>
                </div>
              </>
            )}
            {isClosed && (
              <>
                {field(ar ? 'سبب إعادة الفتح (إجباري — يُسجَّل في التدقيق)' : 'Reopen reason (required — audit-logged)', <textarea rows={2} className={inputCls} value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} />)}
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إغلاق' : 'Close'}</button>
                  <button disabled={busy} onClick={reopen} className={btnDanger + ' flex items-center gap-1'}>
                    <LockOpen className="w-3.5 h-3.5" />{busy ? '…' : ar ? 'إعادة فتح الشهر' : 'Reopen month'}
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </ModalShell>
  );
}
