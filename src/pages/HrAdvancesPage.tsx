import React, { useEffect, useMemo, useState } from 'react';
import { HandCoins, Plus, Eye, Banknote } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtHrMoney as fmtMoney } from '../lib/hr';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import {
  canAdvancesRequest, canAdvancesDisburse, canHrView, isManagerRole, ADV_STATUS_AR, ADV_STATUS_CLS, advStatusLabel,
  type Advance, type AdvanceRecovery, type Employee
} from '../lib/hr';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  ModalShell, PageSkeleton, inputCls, btnNavy, btnGold, btnGhost, btnDanger, btnGreen, field,
  BlockedState, LoadError, errMessage, ContainerSelect, Chip
} from '../components/HrShared';

export const HrAdvancesPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = user.permissions || [];
  const canView = canHrView(perms);
  const canRequest = canAdvancesRequest(perms);
  const canDisburse = canAdvancesDisburse(perms);
  // Cancel is manager-only on the server (hr.advances.disburse +
  // HOTEL_MANAGER/SYSTEM_ADMIN) — disburse permission alone is not enough.
  const canCancel = canDisburse && isManagerRole(user);
  const [advances, setAdvances] = useState<Advance[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [statusF, setStatusF] = useState('');
  const [empF, setEmpF] = useState('');
  const [search, setSearch] = useState('');
  const empLoadedRef = { current: false };
  const ensureEmployees = () => {
    if (empLoadedRef.current) return;
    empLoadedRef.current = true;
    apiFetch<{ employees: Employee[] }>('/api/hr/employees').then((r) => setEmployees(r.employees || [])).catch(() => setEmployees([]));
  };
  const [formOpen, setFormOpen] = useState(false);
  const [detail, setDetail] = useState<Advance | null>(null);
  const [disburse, setDisburse] = useState<Advance | null>(null);
  const [settle, setSettle] = useState<Advance | null>(null);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{ advances: Advance[] }>('/api/hr/advances');
      setAdvances(res.advances || []);
      setBlocked(false);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
    // Employee list loads on first need (filter/form), not on open.
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const filtered = useMemo(() => {
    let list = advances;
    if (statusF) list = list.filter((a) => a.status === statusF);
    if (empF) list = list.filter((a) => String(a.employee_id) === empF);
    if (search.trim()) { const q = search.trim(); list = list.filter((a) => ((a as { employee_name?: string }).employee_name || '').includes(q) || String(a.voucher_number || '').includes(q)); }
    return list;
  }, [advances, statusF, empF, search]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${statusF}|${empF}`);
  const pageItems = paginate(filtered, page, perPage);
  const openTotal = useMemo(
    () => advances.filter((a) => ['DISBURSED', 'RECOVERING'].includes(a.status)).reduce((s, a) => s + Number(a.remaining || 0), 0),
    [advances]
  );

  const cancelAdvance = async (a: Advance) => {
    const reason = window.prompt(ar ? 'سبب إلغاء السلفة المعتمدة (قبل الصرف):' : 'Reason for cancelling this approved (undisbursed) advance:');
    if (!reason) return;
    try {
      await apiFetch(`/api/hr/advances/${a.id}/cancel`, { method: 'POST', idempotent: true, body: JSON.stringify({ reason }) });
      setMsg(ar ? 'تم إلغاء السلفة.' : 'Advance cancelled.');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  if (!canView) return <BlockedState lang={lang} />;
  if (loading) return <PageSkeleton title={ar ? 'السلف' : 'Salary Advances'} />;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <HandCoins className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'السلف' : 'Salary Advances'}</h2>
          <HelpTip text={HELP.hrAdvances} label="شرح: السلف" />
          <span className="text-xs text-slate-500">{filtered.length} {ar ? 'سلفة' : 'advances'}</span>
        </div>
        {canRequest && (
          <button onClick={() => { ensureEmployees(); setFormOpen(true); }} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> {ar ? 'طلب سلفة' : 'Request advance'}
          </button>
        )}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-2 gap-2 shrink-0 text-center">
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'سلف مفتوحة (متبقٍ)' : 'Open advances (remaining)'}</div>
          <div className="text-base font-black text-amber-600">{fmtMoney(openTotal, cur)}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'بانتظار الاعتماد' : 'Awaiting approval'}</div>
          <div className="text-base font-black">{advances.filter((a) => a.status === 'PENDING_APPROVAL').length}</div>
        </div>
      </div>
      <p className="text-[11px] text-slate-500 shrink-0">
        {ar ? 'السلفة لا تحرك مالاً عند الطلب — تُعتمد أولاً في مركز الموافقات (مدير الفندق، ولا يعتمد أحد سلفته)، ثم تُصرف من حاوية، ثم تُسترد قسطاً قسطاً من مسير الراتب. رقم السند ADV-YYYY-NNNN متسلسل ولا يُعاد استخدامه.' : 'A request moves no money — it is approved first in the Approvals Center (hotel manager; nobody approves their own advance), then disbursed from a container, then recovered installment by installment from payroll. Voucher ADV-YYYY-NNNN is sequential and never reused.'}
      </p>

      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
          {Object.keys(ADV_STATUS_AR).map((s) => <option key={s} value={s}>{advStatusLabel(s, ar)}</option>)}
        </select>
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={ar ? 'ابحث باسم الموظف أو رقم السند…' : 'Search name or voucher…'} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs w-52" />
        <select value={empF} onFocus={ensureEmployees} onChange={(e) => setEmpF(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الموظفين' : 'All employees'}</option>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name}</option>)}
        </select>
      </div>

      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.length === 0 && (
          <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
            {ar ? 'لا توجد سلف مطابقة.' : 'No matching advances.'}
          </div>
        )}
        {pageItems.map((a) => (
          <div key={a.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
            <Banknote className="w-4 h-4 text-amber-500 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold truncate">
                {a.full_name || `#${a.employee_id}`}
                <span className="ms-2 text-[11px] font-mono text-slate-500">{a.voucher_number}</span>
              </div>
              <div className="text-[11px] text-slate-500 truncate">
                {ar ? 'المبلغ' : 'Amount'} {fmtMoney(a.amount, cur)} • {ar ? `قسط ${fmtMoney(a.installment_amount, cur)} × ${a.installments}` : `${fmtMoney(a.installment_amount, cur)} × ${a.installments}`} • {ar ? `مدفوع ${a.installments_paid}/${a.installments}` : `paid ${a.installments_paid}/${a.installments}`}
                {a.reason ? ` • ${a.reason}` : ''}
              </div>
            </div>
            <div className="text-center shrink-0">
              <div className="font-black text-sm">{fmtMoney(a.remaining, cur)}</div>
              <div className="text-[10px] text-slate-500">{ar ? 'متبقٍ' : 'Remaining'}</div>
            </div>
            <Chip cls={ADV_STATUS_CLS[a.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{advStatusLabel(a.status, ar)}</Chip>
            <div className="flex items-center gap-1 shrink-0">
              <button onClick={() => setDetail(a)} className={btnGhost + ' flex items-center gap-1'}><Eye className="w-3.5 h-3.5" />{ar ? 'التفاصيل' : 'Details'}</button>
              {canDisburse && a.status === 'APPROVED' && (
                <button onClick={() => setDisburse(a)} className={btnGreen}>{ar ? 'صرف' : 'Disburse'}</button>
              )}
              {canDisburse && (a.status === 'DISBURSED' || a.status === 'RECOVERING') && a.remaining > 0 && (
                <button onClick={() => setSettle(a)} className={btnNavy}>{ar ? 'تسوية مبكرة' : 'Settle early'}</button>
              )}
              {canCancel && a.status === 'APPROVED' && (
                <button onClick={() => cancelAdvance(a)} className={btnDanger}>{ar ? 'إلغاء' : 'Cancel'}</button>
              )}
            </div>
          </div>
        ))}
        {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
      </div>
      <div className="shrink-0">
        <Pagination page={page} totalPages={totalPages} onPage={setPage} total={filtered.length} perPage={perPage} lang={lang} />
      </div>

      {formOpen && (
        <AdvanceRequestModal lang={lang} currency={cur} employees={employees} onClose={() => setFormOpen(false)} onDone={(m) => { setMsg(m); setFormOpen(false); load(); }} />
      )}
      {detail && (
        <AdvanceDetailModal lang={lang} currency={cur} advance={detail} onClose={() => setDetail(null)} />
      )}
      {disburse && (
        <DisburseModal lang={lang} currency={cur} advance={disburse} onClose={() => setDisburse(null)} onDone={(m) => { setMsg(m); setDisburse(null); load(); }} />
      )}
      {settle && (
        <SettleEarlyModal lang={lang} currency={cur} advance={settle} onClose={() => setSettle(null)} onDone={(m) => { setMsg(m); setSettle(null); load(); }} />
      )}
    </div>
  );
};

// ===== Request popup =====
function AdvanceRequestModal({ lang, currency, employees, onClose, onDone }: {
  lang: Lang; currency: string; employees: Employee[]; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [empId, setEmpId] = useState('');
  const [amount, setAmount] = useState('');
  const [installments, setInstallments] = useState('1');
  const [reason, setReason] = useState('');
  const [capOverrideReason, setCapOverrideReason] = useState('');
  const [eligibility, setEligibility] = useState<null | { enabled: boolean; baseSalary: number; divisor: number; dailyRate: number; attendedDays: number; earnedCap: number; takenThisMonth: number; remaining: number; canExceedCap: boolean }>(null);
  const [eligLoading, setEligLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const emp = employees.find((e) => String(e.id) === empId);
  useEffect(() => {
    if (!empId) { setEligibility(null); return; }
    let alive = true;
    setEligLoading(true);
    apiFetch<{ eligibility: typeof eligibility }>(`/api/hr/advances/eligibility?employeeId=${empId}`)
      .then((r) => { if (alive) setEligibility(r.eligibility); })
      .catch((e) => { if (alive) setErr(errMessage(e)); })
      .finally(() => { if (alive) setEligLoading(false); });
    return () => { alive = false; };
  }, [empId]);
  const exceedsCap = !!eligibility?.enabled && Number(amount || 0) > eligibility.remaining;
  const installmentAmount = amount && Number(installments) > 0 ? Math.round((Number(amount) / Number(installments)) * 100) / 100 : 0;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!empId) { setErr(ar ? 'اختر الموظف.' : 'Choose the employee.'); return; }
    if (!amount || Number(amount) <= 0) { setErr(ar ? 'أدخل مبلغاً صحيحاً.' : 'Enter a valid amount.'); return; }
    setBusy(true);
    try {
      const r = await apiFetch<{ advance?: Advance; voucherNumber?: string }>(
        '/api/hr/advances',
        { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: Number(empId), amount: Number(amount), installments: eligibility?.enabled && !exceedsCap ? 1 : Number(installments), reason: reason.trim(), capOverrideReason: capOverrideReason.trim() }) }
      );
      const v = r.advance?.voucher_number || r.voucherNumber || '';
      onDone(ar ? `تم إرسال طلب السلفة ${v} للاعتماد — لم يتحرك أي مال بعد.` : `Advance request ${v} submitted for approval — no money moved yet.`);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={ar ? 'طلب سلفة جديدة' : 'New advance request'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <p className="text-[11px] text-slate-500">
          {ar ? 'السلفة من الراتب المستحق عن أيام الحضور الفعلية هذا الشهر، وتُخصم كاملة من مرتب آخر الشهر. التجاوز يحتاج صلاحية وسببًا مسجلًا.' : 'The advance draws on salary earned by actual attendance this month and is deducted in full at month-end. Exceeding it needs permission and a recorded reason.'}
        </p>
        {field(ar ? 'الموظف' : 'Employee', (
          <select className={inputCls} value={empId} onChange={(e) => setEmpId(e.target.value)}>
            <option value="">{ar ? '— اختر —' : '— Choose —'}</option>
            {employees.filter((x) => (x.employment_status || 'ACTIVE') === 'ACTIVE').map((x) => (
              <option key={x.id} value={x.id}>{x.full_name} ({x.employee_code}){x.base_salary != null ? ` — ${fmtMoney(x.base_salary, currency)}` : ''}</option>
            ))}
          </select>
        ))}
        {eligLoading && <div className="text-[11px] text-slate-500">{ar ? 'جاري حساب المستحق…' : 'Calculating earned amount…'}</div>}
        {eligibility && (
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              [ar ? 'الراتب' : 'Salary', fmtMoney(eligibility.baseSalary, currency)],
              [ar ? 'أجر اليوم' : 'Daily rate', fmtMoney(eligibility.dailyRate, currency)],
              [ar ? 'أيام الحضور' : 'Attended days', String(eligibility.attendedDays)],
              [ar ? 'الحد المتاح للسلفة' : 'Earned cap', fmtMoney(eligibility.earnedCap, currency)],
              [ar ? 'المسحوب قبل كده' : 'Already taken', fmtMoney(eligibility.takenThisMonth, currency)],
              [ar ? 'المتبقي' : 'Remaining', fmtMoney(eligibility.remaining, currency)]
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg border bg-slate-50 dark:bg-slate-800 px-2 py-1.5">
                <div className="text-[10px] font-bold text-slate-500">{label}</div>
                <div className="text-sm font-black">{value}</div>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? `المبلغ (${currency})` : `Amount (${currency})`, <input type="number" min={1} step="0.01" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} />)}
          {field(ar ? 'عدد الأقساط (1–3)' : 'Installments (1–3)', (
            <select className={inputCls} value={eligibility?.enabled && !exceedsCap ? '1' : installments} disabled={!!eligibility?.enabled && !exceedsCap} onChange={(e) => setInstallments(e.target.value)}>
              {[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          ))}
        </div>
        {amount && (
          <div className="text-xs font-bold">{ar ? 'قسط شهري تقريبي:' : 'Monthly installment (approx):'} {fmtMoney(installmentAmount, currency)} {ar ? '— القسط الأخير يمتص فروق التقريب' : '— last installment absorbs rounding'}</div>
        )}
        {exceedsCap && eligibility && (
          <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">
            {ar ? `المبلغ يتجاوز المتبقي المستحق (${fmtMoney(eligibility.remaining, currency)}).` : `Amount exceeds the earned remainder (${fmtMoney(eligibility.remaining, currency)}).`}
            {eligibility.canExceedCap
              ? (ar ? ' عندك صلاحية التجاوز — اكتب السبب.' : ' You may exceed it — record the reason.')
              : (ar ? ' التجاوز يحتاج صلاحية «تجاوز حد السلفة المستحقة».' : ' Exceeding needs the exceed-cap permission.')}
          </div>
        )}
        {exceedsCap && eligibility?.canExceedCap && field(ar ? 'سبب تجاوز الحد (مطلوب)' : 'Cap override reason (required)', <textarea rows={2} className={inputCls} value={capOverrideReason} onChange={(e) => setCapOverrideReason(e.target.value)} />)}
        {field(ar ? 'السبب' : 'Reason', <textarea rows={2} className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={ar ? 'سبب السلفة…' : 'Reason for the advance…'} />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || eligLoading || (exceedsCap && !eligibility?.canExceedCap) || (exceedsCap && !capOverrideReason.trim())} className={btnGold}>{busy ? '…' : ar ? 'إرسال للاعتماد' : 'Submit for approval'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Disburse popup (container only) =====
function DisburseModal({ lang, currency, advance, onClose, onDone }: {
  lang: Lang; currency: string; advance: Advance; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [containerId, setContainerId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!containerId) { setErr(ar ? 'اختر الحاوية التي يُصرف منها المبلغ.' : 'Choose the container the amount is paid from.'); return; }
    setBusy(true);
    try {
      await apiFetch(`/api/hr/advances/${advance.id}/disburse`, { method: 'POST', idempotent: true, body: JSON.stringify({ containerId }) });
      onDone(ar ? `تم صرف السلفة ${advance.voucher_number} — قيد محاسبي: مدين سلف الموظفين / دائن الحاوية.` : `Advance ${advance.voucher_number} disbursed — journal: Dr staff advances / Cr container.`);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'صرف سلفة' : 'Disburse advance'} — ${advance.voucher_number}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <div className="text-sm">{advance.full_name || ''} — <b>{fmtMoney(advance.amount, currency)}</b> • {ar ? `قسط ${fmtMoney(advance.installment_amount, currency)} × ${advance.installments}` : `${fmtMoney(advance.installment_amount, currency)} × ${advance.installments}`}</div>
        <p className="text-[11px] text-slate-500">{ar ? 'يُخصم المبلغ من رصيد الحاوية في صندوقها، ويُرفض الصرف إذا كان الرصيد غير كافٍ مع ذكر المتاح. القيد: مدين 1207 سلف الموظفين / دائن حساب الحاوية.' : 'The amount is taken from the container portion in its box; disbursement is refused if the balance is short, naming what is available. Journal: Dr 1207 staff advances / Cr container account.'}</p>
        <ContainerSelect lang={lang} currency={currency} value={containerId} onChange={setContainerId} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || !containerId} className={btnGreen}>{busy ? '…' : ar ? 'تأكيد الصرف' : 'Confirm disbursement'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Early settlement popup =====
function SettleEarlyModal({ lang, currency, advance, onClose, onDone }: {
  lang: Lang; currency: string; advance: Advance; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [containerId, setContainerId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!containerId) { setErr(ar ? 'اختر الحاوية التي استلمت المبلغ نقداً.' : 'Choose the container that received the cash.'); return; }
    setBusy(true);
    try {
      await apiFetch(`/api/hr/advances/${advance.id}/settle-early`, { method: 'POST', idempotent: true, body: JSON.stringify({ containerId }) });
      onDone(ar ? `تمت التسوية المبكرة للسلفة ${advance.voucher_number} — أُغلقت كمُسوّاة.` : `Advance ${advance.voucher_number} settled early — closed as SETTLED.`);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'تسوية مبكرة — ' : 'Early settlement — '}${advance.voucher_number}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <div className="text-sm">{ar ? 'المتبقي على الموظف:' : 'Remaining on the employee:'} <b>{fmtMoney(advance.remaining, currency)}</b></div>
        <p className="text-[11px] text-slate-500">{ar ? 'يدفع الموظف المتبقي نقداً — القيد: مدين الحاوية / دائن 1207 سلف الموظفين، وتُغلق السلفة كمُسوّاة.' : 'The employee pays the remainder in cash — journal: Dr container / Cr 1207 staff advances, and the advance closes as SETTLED.'}</p>
        <ContainerSelect lang={lang} currency={currency} value={containerId} onChange={setContainerId} label={ar ? 'الحاوية المستلمة للنقد' : 'Container receiving the cash'} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || !containerId} className={btnNavy}>{busy ? '…' : ar ? 'تأكيد التسوية' : 'Confirm settlement'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Advance detail + timeline =====
function AdvanceDetailModal({ lang, currency, advance, onClose }: {
  lang: Lang; currency: string; advance: Advance; onClose: () => void;
}) {
  const ar = lang === 'ar';
  const [recoveries, setRecoveries] = useState<AdvanceRecovery[]>([]);
  const [full, setFull] = useState<Advance>(advance);
  useEffect(() => {
    apiFetch<{ advance?: Advance; recoveries?: AdvanceRecovery[] }>(`/api/hr/advances/${advance.id}`)
      .then((r) => {
        if (r.advance) setFull(r.advance);
        setRecoveries(r.recoveries || []);
      })
      .catch(() => undefined);
  }, [advance.id]);
  const steps: Array<{ label: string; done: boolean; at?: string | null }> = [
    { label: ar ? 'طلب السلفة' : 'Requested', done: true, at: full.created_at },
    { label: ar ? 'الاعتماد (مركز الموافقات)' : 'Approved (Approvals Center)', done: !['PENDING_APPROVAL', 'REJECTED'].includes(full.status), at: undefined },
    { label: ar ? 'الصرف من الحاوية' : 'Disbursed from container', done: ['DISBURSED', 'RECOVERING', 'SETTLED'].includes(full.status), at: full.disbursed_at },
    { label: ar ? 'الاسترداد من الرواتب' : 'Recovered from payroll', done: full.installments_paid > 0, at: undefined },
    { label: ar ? 'التسوية الكاملة' : 'Fully settled', done: full.status === 'SETTLED', at: undefined }
  ];
  return (
    <ModalShell title={`${full.voucher_number} — ${full.full_name || ''}`} onClose={onClose} wide>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
        <div className="rounded-lg border p-2"><div className="text-slate-500">{ar ? 'المبلغ' : 'Amount'}</div><div className="font-black">{fmtMoney(full.amount, currency)}</div></div>
        <div className="rounded-lg border p-2"><div className="text-slate-500">{ar ? 'القسط' : 'Installment'}</div><div className="font-black">{fmtMoney(full.installment_amount, currency)} × {full.installments}</div></div>
        <div className="rounded-lg border p-2"><div className="text-slate-500">{ar ? 'مدفوع' : 'Paid'}</div><div className="font-black">{full.installments_paid}/{full.installments}</div></div>
        <div className="rounded-lg border p-2"><div className="text-slate-500">{ar ? 'متبقٍ' : 'Remaining'}</div><div className="font-black text-amber-600">{fmtMoney(full.remaining, currency)}</div></div>
      </div>
      {full.reason && <div className="text-xs"><b>{ar ? 'السبب:' : 'Reason:'}</b> {full.reason}</div>}
      <div>
        <div className="font-extrabold text-sm mb-1.5">{ar ? 'الخط الزمني' : 'Timeline'}</div>
        <div className="space-y-1.5">
          {steps.map((s, i) => (
            <div key={i} className="flex items-center gap-2 text-xs">
              <span className={`w-5 h-5 rounded-full flex items-center justify-center font-black ${s.done ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-500'}`}>{s.done ? '✓' : i + 1}</span>
              <span className={s.done ? 'font-bold' : 'text-slate-500'}>{s.label}</span>
              {s.at && <span className="text-slate-400" dir="ltr">{String(s.at).slice(0, 16).replace('T', ' ')}</span>}
            </div>
          ))}
        </div>
      </div>
      {recoveries.length > 0 && (
        <div>
          <div className="font-extrabold text-sm mb-1.5">{ar ? 'أقساط مُستردة من مسير الرواتب' : 'Installments recovered from payroll'}</div>
          <div className="space-y-1">
            {recoveries.map((r) => (
              <div key={r.id} className="p-2 rounded-lg border text-xs flex justify-between">
                {/* Recovery rows are raw DB rows: payroll_run_id only, no
                voucher/period — show the run id so the row is not blank. */}
                <span>{r.payroll_voucher || (r.payroll_run_id ? `${ar ? 'مسير' : 'Run'} #${r.payroll_run_id}` : '')} {r.period_month ? `• ${r.period_month}` : ''}</span>
                <b>{fmtMoney(r.amount, currency)}</b>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="flex justify-end">
        <button onClick={onClose} className={btnGhost}>{ar ? 'إغلاق' : 'Close'}</button>
      </div>
    </ModalShell>
  );
}
