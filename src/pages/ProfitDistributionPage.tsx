import React, { useEffect, useMemo, useState } from 'react';
import { Calculator, Plus, Eye, RefreshCw, Send, Banknote, Trash2, ChevronLeft, Users, Printer } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { fmtMoney } from '../i18n';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import { PrintModal } from '../components/PrintModal';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, btnGreen, field,
  BlockedState, LoadError, errMessage, ContainerSelect, Chip
} from '../components/HrShared';
import { OwnerReportTab } from '../components/OwnerReportTab';
import {
  DIST_STATUS_AR, DIST_STATUS_CLS,
  fetchOverview, fetchPeriods, fetchPartners, createPartnerApi, updatePartnerApi,
  fetchDistributions, fetchDistributionDetail, fetchDistributionReport,
  previewDistributionApi, createDistributionApi, submitDistributionApi, deleteDistributionApi,
  fetchWithdrawals, previewWithdrawalApi, createWithdrawalApi, fetchPartnerStatement,
  type Partner, type Distribution, type DistributionLine, type Withdrawal,
  type FiscalPeriodOption, type DistributionPreview, type ProfitOverview
} from '../lib/profitDistribution';

/**
 * Profit distribution (migration 043, البند 21) — owner-professional page.
 *
 * - Distributions come ONLY from CLOSED periods (net income from the
 *   closing journal's 3102 line — the live ledger). A distribution is
 *   a DRAFT, then goes to the Approvals Center; approval posts
 *   Dr 3102 / Cr 2305. No cash moves on distribution.
 * - Withdrawals are cash: Dr 2305 / Cr container, out of the
 *   container's CB-MAIN portion, capped by the partner's available
 *   payable balance (pending withdrawals reserve immediately).
 * - Every figure on this page comes from the ledger or from rows
 *   linked to journals — never from a parallel stored total.
 */
export const ProfitDistributionPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = user.permissions || [];
  const canManage = perms.includes('profit_distribution.manage');
  const canOwnerReport = perms.includes('owner_reports.view');
  const [tab, setTab] = useState<'distributions' | 'withdrawals' | 'partners' | 'owner_report'>(canManage ? 'distributions' : 'owner_report');
  const [overview, setOverview] = useState<ProfitOverview | null>(null);
  const [distributions, setDistributions] = useState<Distribution[]>([]);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [partners, setPartners] = useState<Partner[]>([]);
  const [sharesSum, setSharesSum] = useState(0);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [selected, setSelected] = useState<Distribution | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [partnerModal, setPartnerModal] = useState<{ partner?: Partner } | null>(null);
  const [statementPartner, setStatementPartner] = useState<Partner | null>(null);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      if (!canManage) { setBlocked(!canOwnerReport); return; }
      const [ov, ds, ws, ps] = await Promise.all([fetchOverview(), fetchDistributions(), fetchWithdrawals(), fetchPartners()]);
      setOverview(ov);
      setDistributions(ds.distributions || []);
      setWithdrawals(ws.withdrawals || []);
      setPartners(ps.partners || []);
      setSharesSum(ps.sharesSum || 0);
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

  const sortedDists = useMemo(() => [...distributions].sort((a, b) => b.id - a.id), [distributions]);
  const sortedWithdrawals = useMemo(() => [...withdrawals].sort((a, b) => b.id - a.id), [withdrawals]);
  const perPage = useViewportPerPage(8, 6, 5);
  const distPager = usePagination(sortedDists.length, perPage, 'dists');
  const wPager = usePagination(sortedWithdrawals.length, perPage, 'withdrawals');
  const pageDists = paginate(sortedDists, distPager.page, perPage);
  const pageWithdrawals = paginate(sortedWithdrawals, wPager.page, perPage);

  if (!canManage && !canOwnerReport) return <BlockedState lang={lang} />;
  if (loading) return <div className="p-4 text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  if (selected) {
    return (
      <DistributionDetail
        lang={lang} property={property} distribution={selected} user={user} currency={cur}
        onBack={() => { setSelected(null); load(); }}
        onMsg={setMsg}
      />
    );
  }

  const sharesOk = Math.abs(sharesSum - 100) < 0.005;

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <Calculator className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? (canManage ? 'توزيع الأرباح' : 'تقرير المالك') : (canManage ? 'Profit Distribution' : 'Owner Report')}</h2>
          <span className="text-xs text-slate-500">{distributions.length} {ar ? 'توزيع' : 'distributions'}</span>
        </div>
        {canManage && <div className="flex gap-1.5 flex-wrap">
          <button onClick={() => setWithdrawOpen(true)} className={btnGreen + ' flex items-center gap-1'}>
            <Banknote className="w-3.5 h-3.5" /> {ar ? 'سحب شريك' : 'Partner withdrawal'}
          </button>
          <button onClick={() => setCreateOpen(true)} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> {ar ? 'توزيع جديد' : 'New distribution'}
          </button>
        </div>}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      <p className="text-[11px] text-slate-500 shrink-0">
        {ar
          ? 'التوزيع من ربح فترة مقفلة فقط (3102 ← 2305) ولا يحرّك نقدًا أبدًا — النقد يخرج فقط بسحب معتمد من مستحق الشريك. كل توزيع وسحب يمر بمركز الموافقات (مدير الفندق، مستوى واحد، فصل مهام).'
          : 'Distributions come only from a closed period’s profit (3102 → 2305) and never move cash — cash leaves only through an approved withdrawal from the partner’s payable balance. Every distribution and withdrawal passes the Approvals Center (hotel manager, one level, separation of duties).'}
      </p>

      {canManage && <div className="grid grid-cols-3 gap-2 shrink-0 text-center">
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'مستحق للشركاء (2305)' : 'Payable to partners (2305)'}</div>
          <div className="text-base font-black text-amber-700">{fmtMoney(overview?.payable2305 ?? 0, cur)}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'أرباح محتجزة (3102)' : 'Retained earnings (3102)'}</div>
          <div className="text-base font-black">{fmtMoney(overview?.retained3102Credit ?? 0, cur)}</div>
        </div>
        <div className={`rounded-xl border px-2 py-1.5 ${sharesOk ? 'bg-white dark:bg-slate-900' : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300'}`}>
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'مجموع نسب الشركاء' : 'Partners’ shares total'}</div>
          <div className={`text-base font-black ${sharesOk ? '' : 'text-rose-600'}`}>{sharesSum}٪ {sharesOk ? '✓' : (ar ? '— يجب أن يساوي 100٪' : '— must equal 100%')}</div>
        </div>
      </div>}

      <div className="flex gap-1.5 shrink-0 text-xs">
        {(
          [
            ...(canManage ? [
              ['distributions', ar ? 'التوزيعات' : 'Distributions'],
              ['withdrawals', ar ? 'السحوبات' : 'Withdrawals'],
              ['partners', ar ? 'الشركاء' : 'Partners']
            ] as const : []),
            ...(canOwnerReport ? [['owner_report', ar ? 'تقرير مالك/شريك' : 'Owner/Partner Report']] as const : [])
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`px-3 py-1.5 rounded-lg font-bold ${tab === k ? 'bg-[#0d2a45] text-white' : 'border'}`}
          >
            {lbl}
          </button>
        ))}
      </div>

      {tab === 'distributions' && (
        <>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {pageDists.length === 0 && (
              <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
                {ar ? 'لا توجد توزيعات بعد — أَقفل فترة شهرية أولًا ثم أنشئ توزيعًا منها.' : 'No distributions yet — close a monthly period first, then create a distribution from it.'}
              </div>
            )}
            {pageDists.map((d) => (
              <div key={d.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">
                    {d.distribution_number}
                    <span className="ms-2 text-[11px] font-mono text-slate-500">{d.period_name}</span>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {ar ? 'ربح الفترة' : 'Period profit'} {fmtMoney(d.total_profit, cur)}
                    {d.journal_entry_number ? ` • ${ar ? 'قيد' : 'JE'} ${d.journal_entry_number}` : ''}
                    {d.created_by_name ? ` • ${d.created_by_name}` : ''}
                  </div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm text-emerald-700">{fmtMoney(d.total_distributed, cur)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'الموزَّع' : 'Distributed'}</div>
                </div>
                <Chip cls={DIST_STATUS_CLS[d.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{DIST_STATUS_AR[d.status] || d.status}</Chip>
                <button onClick={() => setSelected(d)} className={btnNavy + ' flex items-center gap-1 shrink-0'}><Eye className="w-3.5 h-3.5" />{ar ? 'فتح' : 'Open'}</button>
              </div>
            ))}
            {pageDists.length > 0 && pageDists.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0">
            <Pagination page={distPager.page} totalPages={distPager.totalPages} onPage={distPager.setPage} total={sortedDists.length} perPage={perPage} lang={lang} />
          </div>
        </>
      )}

      {tab === 'withdrawals' && (
        <>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {pageWithdrawals.length === 0 && (
              <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
                {ar ? 'لا توجد سحوبات بعد.' : 'No withdrawals yet.'}
              </div>
            )}
            {pageWithdrawals.map((w) => (
              <div key={w.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">
                    {w.withdrawal_number}
                    <span className="ms-2 text-[11px] font-mono text-slate-500">{w.partner_name_ar}</span>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {w.container_name_ar}
                    {w.journal_entry_number ? ` • ${ar ? 'قيد' : 'JE'} ${w.journal_entry_number}` : ''}
                    {w.status === 'REJECTED' && w.rejection_reason ? ` • ${ar ? 'سبب الرفض:' : 'Rejection:'} ${w.rejection_reason}` : ''}
                  </div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm text-rose-700">{fmtMoney(w.amount, w.currency || cur)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'سحب نقدي' : 'Cash out'}</div>
                </div>
                <Chip cls={DIST_STATUS_CLS[w.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{DIST_STATUS_AR[w.status] || w.status}</Chip>
              </div>
            ))}
            {pageWithdrawals.length > 0 && pageWithdrawals.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0">
            <Pagination page={wPager.page} totalPages={wPager.totalPages} onPage={wPager.setPage} total={sortedWithdrawals.length} perPage={perPage} lang={lang} />
          </div>
        </>
      )}

      {tab === 'partners' && (
        <div className="flex-1 min-h-0 flex flex-col gap-1.5">
          <div className="flex justify-between items-center shrink-0">
            <span className="text-xs text-slate-500">{ar ? 'النسب تُدار هنا — تغيير نسبة يُسجَّل في التاريخ والتدقيق، ولا يغيّر توزيعات سابقة (لقطة).' : 'Shares are managed here — a change is recorded in history and audit, and never changes past distributions (snapshot).'}</span>
            <button onClick={() => setPartnerModal({})} className={btnGold + ' flex items-center gap-1 shrink-0'}>
              <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة شريك' : 'Add partner'}
            </button>
          </div>
          {partners.length === 0 && (
            <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
              {ar ? 'لا يوجد شركاء بعد — أضف الشركاء ونسبهم (مجموع النشطين = 100٪) قبل أول توزيع.' : 'No partners yet — add partners and their shares (active total = 100%) before the first distribution.'}
            </div>
          )}
          {partners.map((p) => {
            const bal = overview?.partners.find((x) => x.id === p.id)?.balance;
            return (
              <div key={p.id} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">{p.name_ar} {p.name_en ? <span className="text-[11px] font-mono text-slate-500">{p.name_en}</span> : null}</div>
                  <div className="text-[11px] text-slate-500">
                    {ar ? 'موزَّع' : 'Distributed'} {fmtMoney(bal?.distributed ?? 0, cur)} • {ar ? 'مسحوب' : 'Withdrawn'} {fmtMoney(bal?.withdrawn ?? 0, cur)} • {ar ? 'متبقٍّ' : 'Remaining'} {fmtMoney(bal ? bal.distributed - bal.withdrawn : 0, cur)}
                    {bal && bal.pendingWithdrawal > 0 ? ` • ${ar ? 'معلّق' : 'Pending'} ${fmtMoney(bal.pendingWithdrawal, cur)}` : ''}
                  </div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm">{p.share_percent}٪</div>
                  <div className="text-[10px] text-slate-500">{p.is_active ? (ar ? 'نشط' : 'Active') : (ar ? 'موقوف' : 'Inactive')}</div>
                </div>
                <button onClick={() => setStatementPartner(p)} className={btnGhost + ' flex items-center gap-1 shrink-0'}><Printer className="w-3.5 h-3.5" />{ar ? 'كشف حساب' : 'Statement'}</button>
                <button onClick={() => setPartnerModal({ partner: p })} className={btnNavy + ' shrink-0'}>{ar ? 'تعديل' : 'Edit'}</button>
              </div>
            );
          })}
        </div>
      )}

      {tab === 'owner_report' && canOwnerReport && (
        <OwnerReportTab lang={lang} property={property} currency={cur} />
      )}

      {createOpen && (
        <CreateDistributionModal
          lang={lang} currency={cur}
          onClose={() => setCreateOpen(false)}
          onDone={(m, dist) => { setMsg(m); setCreateOpen(false); load(); if (dist) setSelected(dist); }}
        />
      )}
      {withdrawOpen && (
        <CreateWithdrawalModal
          lang={lang} currency={cur} partners={partners}
          onClose={() => setWithdrawOpen(false)}
          onDone={(m) => { setMsg(m); setWithdrawOpen(false); load(); }}
        />
      )}
      {partnerModal && (
        <PartnerModal
          lang={lang} partner={partnerModal.partner}
          onClose={() => setPartnerModal(null)}
          onDone={(m) => { setMsg(m); setPartnerModal(null); load(); }}
        />
      )}
      {statementPartner && (
        <PartnerStatementModal
          lang={lang} property={property} currency={cur} partner={statementPartner}
          onClose={() => setStatementPartner(null)}
        />
      )}
    </div>
  );
};

// ===== Distribution detail =====
function DistributionDetail({ lang, property, distribution, user, currency, onBack, onMsg }: {
  lang: Lang; property: HotelProperty | null; distribution: Distribution; user: UserSession; currency: string;
  onBack: () => void; onMsg: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [detail, setDetail] = useState<{ distribution: Distribution; lines: DistributionLine[] } | null>(null);
  const [report, setReport] = useState<Awaited<ReturnType<typeof fetchDistributionReport>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [d, r] = await Promise.all([fetchDistributionDetail(distribution.id), fetchDistributionReport(distribution.id)]);
      setDetail(d);
      setReport(r);
      setError('');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [distribution.id]);

  const act = async (fn: () => Promise<unknown>, okMsg: string) => {
    setBusy(true);
    try {
      await fn();
      onMsg(okMsg);
      load();
    } catch (e) {
      onMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const d = detail?.distribution || distribution;
  const lines = detail?.lines || [];
  const isDraft = d.status === 'DRAFT';
  const checks = report?.checks;
  const checksOk = checks ? checks.payable2305EqualsRemainingSum && checks.distributedEqualsJournalCredits : null;

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <button onClick={onBack} className={btnGhost + ' flex items-center gap-1'}><ChevronLeft className="w-3.5 h-3.5" />{ar ? 'كل التوزيعات' : 'All distributions'}</button>
        <h2 className="text-lg font-extrabold">{d.distribution_number}</h2>
        <span className="text-xs font-mono text-slate-500">{d.period_name}</span>
        <Chip cls={DIST_STATUS_CLS[d.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>{DIST_STATUS_AR[d.status] || d.status}</Chip>
        <div className="flex gap-1.5 ms-auto flex-wrap">
          {isDraft && (
            <>
              <button disabled={busy} onClick={() => act(() => deleteDistributionApi(d.id), ar ? 'تم حذف المسودة — لم يتحرك مال.' : 'Draft deleted — no money moved.')} className={btnDanger + ' flex items-center gap-1'}>
                <Trash2 className="w-3.5 h-3.5" />{ar ? 'حذف المسودة' : 'Delete draft'}
              </button>
              <button disabled={busy} onClick={() => act(() => submitDistributionApi(d.id), ar ? 'تم إرسال التوزيع لمركز الموافقات — الاعتماد يرحّل القيد (مدين 3102 / دائن 2305).' : 'Distribution submitted to the Approvals Center — approval posts the journal (Dr 3102 / Cr 2305).')} className={btnNavy + ' flex items-center gap-1'}>
                <Send className="w-3.5 h-3.5" />{ar ? 'إرسال للاعتماد' : 'Submit for approval'}
              </button>
            </>
          )}
          <button onClick={() => setPrintOpen(true)} className={btnGhost + ' flex items-center gap-1'}>
            <Printer className="w-3.5 h-3.5" />{ar ? 'طباعة التقرير' : 'Print report'}
          </button>
          <button onClick={load} className={btnGhost + ' flex items-center gap-1'}><RefreshCw className="w-3.5 h-3.5" />{ar ? 'تحديث' : 'Refresh'}</button>
        </div>
      </div>
      {error && <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{error}</div>}
      {d.status === 'REJECTED' && (
        <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">
          {ar ? `رُفض التوزيع${d.rejection_reason ? ` — السبب: ${d.rejection_reason}` : ''} — أنشئ توزيعًا جديدًا من الفترة نفسها بعد التصحيح.` : `Distribution was rejected${d.rejection_reason ? ` — Reason: ${d.rejection_reason}` : ''} — create a fresh distribution from the same period after correcting it.`}
        </div>
      )}
      {d.status === 'PENDING_APPROVAL' && (
        <div className="shrink-0 p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold">
          {ar ? 'التوزيع بانتظار قرار مدير الفندق في مركز الموافقات — الاعتماد يرحّل القيد فورًا، والرفض يبقيه مسجلًا بسبب مكتوب.' : 'Awaiting the hotel manager’s decision in the Approvals Center — approval posts the journal at once; rejection keeps it recorded with a written reason.'}
        </div>
      )}
      <div className="grid grid-cols-3 gap-2 shrink-0 text-center">
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'ربح الفترة' : 'Period profit'}</div>
          <div className="text-base font-black">{fmtMoney(d.total_profit, currency)}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'إجمالي الموزَّع' : 'Total distributed'}</div>
          <div className="text-base font-black text-emerald-700">{fmtMoney(d.total_distributed, currency)}</div>
        </div>
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
          <div className="text-[11px] font-bold text-slate-500">{ar ? 'قيد التوزيع' : 'Distribution journal'}</div>
          <div className="text-base font-black font-mono">{d.journal_entry_number || '—'}</div>
        </div>
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5">
        {lines.map((l) => (
          <div key={l.id} className="rounded-xl border bg-white dark:bg-slate-900 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-extrabold text-sm">{l.partner_name_ar} <span className="text-[11px] font-mono text-slate-500">{l.share_percent}٪</span></span>
              <span className="font-black text-sm text-emerald-700">{fmtMoney(l.amount, currency)}</span>
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {ar ? 'مسحوب من هذا التوزيع' : 'Withdrawn from this distribution'} {fmtMoney(l.withdrawn || 0, currency)} • {ar ? 'متبقٍّ منه' : 'Remaining from it'} {fmtMoney(l.remaining || 0, currency)}
            </div>
          </div>
        ))}
      </div>
      {checks && (
        <div className={`shrink-0 rounded-xl border p-3 text-xs font-bold ${checksOk ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 text-emerald-700 dark:text-emerald-200' : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 text-rose-700 dark:text-rose-200'}`}>
          {checksOk
            ? (ar ? `✓ التقرير مطابق للدفتر — رصيد 2305 (${fmtMoney(checks.payable2305, currency)}) = مجموع المتبقي لكل الشركاء (${fmtMoney(checks.remainingSum, currency)})، والموزَّع المعتمد = دائن 2305 من قيود التوزيع.` : `✓ Report matches the ledger — 2305 balance (${fmtMoney(checks.payable2305, currency)}) = sum of partners’ remaining (${fmtMoney(checks.remainingSum, currency)}); approved distributed = 2305 credits from distribution journals.`)
            : (ar ? `⚠ فرق بين التقرير والدفتر — رصيد 2305 ${fmtMoney(checks.payable2305, currency)} مقابل مجموع المتبقي ${fmtMoney(checks.remainingSum, currency)} — راجع القيود قبل أي توزيع جديد.` : `⚠ Report differs from the ledger — 2305 balance ${fmtMoney(checks.payable2305, currency)} vs remaining sum ${fmtMoney(checks.remainingSum, currency)} — review the journals before any new distribution.`)}
          <div className="mt-1 font-semibold text-slate-500">
            {ar ? `الأرباح المحتجزة المتبقية (3102): ${fmtMoney(checks.retained3102Credit, currency)}` : `Retained earnings remaining (3102): ${fmtMoney(checks.retained3102Credit, currency)}`}
          </div>
        </div>
      )}
      {printOpen && report && (
        <PrintModal open onClose={() => setPrintOpen(false)} title={ar ? `تقرير توزيع ${d.distribution_number}` : `Distribution report ${d.distribution_number}`} lang={lang} property={property}>
          <div className="space-y-3 text-sm">
            <div className="flex justify-between">
              <div><div className="font-extrabold text-base">{d.distribution_number}</div><div className="text-xs text-slate-500">{d.period_name} ({d.period_start} ← {d.period_end})</div></div>
              <div className="text-end text-xs"><div className="font-bold">{DIST_STATUS_AR[d.status] || d.status}</div><div className="font-mono text-slate-500">{d.journal_entry_number || ''}</div></div>
            </div>
            <div>
              {report.partners.map((p) => (
                <div key={p.partnerId} className="flex justify-between py-1 border-b border-slate-100 last:border-0">
                  <span>{p.nameAr} <span className="text-[11px] text-slate-500">{p.sharePercent}٪</span></span>
                  <span className="font-bold">{fmtMoney(p.amount, currency)}</span>
                </div>
              ))}
              <div className="flex justify-between py-1 font-black">
                <span>{ar ? 'الإجمالي' : 'Total'}</span>
                <span>{fmtMoney(d.total_distributed, currency)}</span>
              </div>
            </div>
            <div className="text-[11px] text-slate-500">
              {ar ? `ربح الفترة ${fmtMoney(d.total_profit, currency)} • موزَّع ${fmtMoney(d.total_distributed, currency)} • مستحق للشركاء (2305) ${fmtMoney(report.checks.payable2305, currency)} • أرباح محتجزة متبقية (3102) ${fmtMoney(report.checks.retained3102Credit, currency)}` : `Period profit ${fmtMoney(d.total_profit, currency)} • distributed ${fmtMoney(d.total_distributed, currency)} • payable to partners (2305) ${fmtMoney(report.checks.payable2305, currency)} • retained earnings remaining (3102) ${fmtMoney(report.checks.retained3102Credit, currency)}`}
            </div>
          </div>
        </PrintModal>
      )}
    </div>
  );
}

// ===== Create distribution modal =====
function CreateDistributionModal({ lang, currency, onClose, onDone }: {
  lang: Lang; currency: string; onClose: () => void; onDone: (m: string, dist?: Distribution) => void;
}) {
  const ar = lang === 'ar';
  const [periods, setPeriods] = useState<FiscalPeriodOption[]>([]);
  const [periodId, setPeriodId] = useState<number | null>(null);
  const [preview, setPreview] = useState<DistributionPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    fetchPeriods()
      .then((r) => {
        setPeriods(r.periods || []);
        setLoading(false);
        const firstClosed = (r.periods || []).find((p) => p.status === 'CLOSED' && p.remaining > 0 && !p.activeDistributionId);
        if (firstClosed) setPeriodId(firstClosed.id);
      })
      .catch((e) => { setErr(errMessage(e)); setLoading(false); });
  }, []);

  useEffect(() => {
    if (!periodId) { setPreview(null); return; }
    setErr('');
    previewDistributionApi(periodId)
      .then(setPreview)
      .catch((e) => { setPreview(null); setErr(errMessage(e)); });
  }, [periodId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!periodId || !preview) return;
    setBusy(true);
    try {
      const r = await createDistributionApi(periodId);
      onDone(ar ? `تم إنشاء توزيع ${r.distribution.distribution_number} كمسودة (${fmtMoney(r.distribution.total_distributed, currency)}) — أرسله للاعتماد من صفحة التوزيع.` : `Distribution ${r.distribution.distribution_number} created as draft (${fmtMoney(r.distribution.total_distributed, currency)}) — submit it for approval from the distribution page.`, r.distribution);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  const closedPeriods = periods.filter((p) => p.status === 'CLOSED');
  return (
    <ModalShell title={ar ? 'توزيع جديد من فترة مقفلة' : 'New distribution from a closed period'} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {loading && <div className="text-xs text-slate-500">{ar ? 'جاري تحميل الفترات…' : 'Loading periods…'}</div>}
        {!loading && closedPeriods.length === 0 && (
          <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 text-xs font-semibold">
            {ar ? 'لا توجد فترة مقفلة بعد — أَقفل فترة شهرية من صفحة الحسابات (دليل الحسابات والفترات) أولًا.' : 'No closed period yet — close a monthly period from the Accounting page (COA & Periods) first.'}
          </div>
        )}
        {field(ar ? 'الفترة المقفلة' : 'Closed period', (
          <select className={inputCls} value={periodId ?? ''} onChange={(e) => setPeriodId(e.target.value ? Number(e.target.value) : null)} required>
            <option value="">{ar ? '— اختر الفترة —' : '— Choose period —'}</option>
            {closedPeriods.map((p) => (
              <option key={p.id} value={p.id}>
                {p.period_name} — {ar ? 'ربح' : 'profit'} {fmtMoney(p.netIncome, currency)} • {ar ? 'موزَّع' : 'distributed'} {fmtMoney(p.distributed, currency)} • {ar ? 'متبقٍّ' : 'remaining'} {fmtMoney(p.remaining, currency)}
                {p.activeDistributionId ? ` • (${ar ? 'توزيع نشط' : 'active distribution'} ${p.activeDistributionNumber})` : ''}
              </option>
            ))}
          </select>
        ))}
        {preview && (
          <div className="rounded-xl border p-3 space-y-1.5">
            <div className="flex justify-between text-sm"><span className="text-slate-500">{ar ? 'ربح الفترة' : 'Period profit'}</span><b>{fmtMoney(preview.netIncome, currency)}</b></div>
            <div className="flex justify-between text-sm"><span className="text-slate-500">{ar ? 'موزَّع منها من قبل' : 'Already distributed'}</span><b>{fmtMoney(preview.distributed, currency)}</b></div>
            <div className="flex justify-between text-sm"><span className="text-slate-500">{ar ? 'المتبقي القابل للتوزيع' : 'Remaining distributable'}</span><b className="text-emerald-700">{fmtMoney(preview.remaining, currency)}</b></div>
            <div className="border-t pt-1.5 space-y-1">
              {preview.lines.map((l) => (
                <div key={l.partnerId} className="flex justify-between text-sm">
                  <span>{l.partnerNameAr} <span className="text-[11px] text-slate-500">{l.sharePercent}٪</span></span>
                  <b>{fmtMoney(l.amount, currency)}</b>
                </div>
              ))}
              <div className="flex justify-between font-black"><span>{ar ? 'الإجمالي' : 'Total'}</span><span>{fmtMoney(preview.total, currency)}</span></div>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'يُنشأ كمسودة أولًا — الاعتماد والترحيل يتمّان معًا في مركز الموافقات (مدين 3102 / دائن 2305).' : 'Created as a draft first — approval and posting happen together in the Approvals Center (Dr 3102 / Cr 2305).'}</p>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || !preview} className={btnGold}>{busy ? '…' : ar ? 'إنشاء المسودة' : 'Create draft'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Create withdrawal modal =====
function CreateWithdrawalModal({ lang, currency, partners, onClose, onDone }: {
  lang: Lang; currency: string; partners: Partner[]; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [partnerId, setPartnerId] = useState<number | null>(partners[0]?.id ?? null);
  const [containerId, setContainerId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewWithdrawalApi>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!partnerId) { setPreview(null); return; }
    previewWithdrawalApi(partnerId, containerId || undefined)
      .then(setPreview)
      .catch((e) => { setPreview(null); setErr(errMessage(e)); });
  }, [partnerId, containerId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!partnerId || !containerId || !amount) return;
    setBusy(true);
    try {
      const r = await createWithdrawalApi({ partnerId, amount: Number(amount), containerId, notes: notes.trim() || undefined });
      onDone(ar ? `تم إرسال سحب ${r.withdrawal.withdrawal_number} (${fmtMoney(r.withdrawal.amount, currency)}) لمركز الموافقات — الاعتماد يصرف النقد (مدين 2305 / دائن الحاوية). الرصيد المتاح بعد الحجز ${fmtMoney(r.availableAfter, currency)}.` : `Withdrawal ${r.withdrawal.withdrawal_number} (${fmtMoney(r.withdrawal.amount, currency)}) sent to the Approvals Center — approval pays the cash (Dr 2305 / Cr container). Available after reservation ${fmtMoney(r.availableAfter, currency)}.`);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  const avail = preview?.balance.available ?? 0;
  const portion = preview?.portionInMain;
  const amt = Number(amount || 0);
  const overBalance = amt > avail + 0.005;
  const overCash = portion != null && amt > portion + 0.005;

  return (
    <ModalShell title={ar ? 'سحب أرباح شريك' : 'Partner withdrawal'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {partners.length === 0 && (
          <div className="p-3 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold">{ar ? 'لا يوجد شركاء بعد — أضف شريكًا أولًا.' : 'No partners yet — add a partner first.'}</div>
        )}
        {field(ar ? 'الشريك' : 'Partner', (
          <select className={inputCls} value={partnerId ?? ''} onChange={(e) => setPartnerId(e.target.value ? Number(e.target.value) : null)} required>
            <option value="">{ar ? '— اختر الشريك —' : '— Choose partner —'}</option>
            {partners.map((p) => (
              <option key={p.id} value={p.id}>{p.name_ar} ({p.share_percent}٪)</option>
            ))}
          </select>
        ))}
        {preview && (
          <div className="rounded-xl border p-3 space-y-1 text-sm">
            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'الموزَّع للشريك' : 'Distributed to partner'}</span><b>{fmtMoney(preview.balance.distributed, currency)}</b></div>
            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'المسحوب' : 'Withdrawn'}</span><b>{fmtMoney(preview.balance.withdrawn, currency)}</b></div>
            {preview.balance.pendingWithdrawal > 0 && (
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'سحوبات معلّقة (محجوزة)' : 'Pending withdrawals (reserved)'}</span><b className="text-amber-600">{fmtMoney(preview.balance.pendingWithdrawal, currency)}</b></div>
            )}
            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'المتاح للسحب الآن' : 'Available to withdraw now'}</span><b className="text-emerald-700">{fmtMoney(avail, currency)}</b></div>
          </div>
        )}
        <ContainerSelect lang={lang} currency={currency} value={containerId} onChange={setContainerId} label={ar ? 'الحاوية (يخرج منها النقد)' : 'Container (cash leaves it)'} />
        {preview?.container && portion != null && (
          <div className="text-[11px] text-slate-500">
            {ar ? `الحصة المتاحة من حاوية ${preview.container.name_ar} في ${preview.mainBoxName || 'الخزينة الرئيسية'}: ` : `Available portion of ${preview.container.name_ar} in ${preview.mainBoxName || 'main box'}: `}
            <b className={portion < amt ? 'text-rose-600' : ''}>{fmtMoney(portion, currency)}</b>
            {portion < amt && <span className="text-rose-600"> — {ar ? 'المبلغ أكبر من الحصة المتاحة' : 'amount exceeds the available portion'}</span>}
          </div>
        )}
        {field(ar ? `المبلغ (${currency})` : `Amount (${currency})`, (
          <input type="number" min={0.01} step="0.01" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} required />
        ))}
        {amt > 0 && overBalance && (
          <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">
            {ar ? `المبلغ ${fmtMoney(amt, currency)} أكبر من المتاح للشريك ${fmtMoney(avail, currency)} — سيُرفض السحب.` : `Amount ${fmtMoney(amt, currency)} exceeds the partner’s available ${fmtMoney(avail, currency)} — the withdrawal will be refused.`}
          </div>
        )}
        {amt > 0 && !overBalance && overCash && (
          <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">
            {ar ? 'المبلغ أكبر من حصة الحاوية في الخزينة الرئيسية — اختر حاوية أخرى فيها نقد كافٍ.' : 'Amount exceeds the container’s portion in the main box — choose another container with enough cash.'}
          </div>
        )}
        {field(ar ? 'ملاحظات (اختياري)' : 'Notes (optional)', (
          <input className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} />
        ))}
        <p className="text-[11px] text-slate-500">{ar ? 'السحب يُسجَّل معلّقًا ويحجز المبلغ فورًا من المتاح — الاعتماد في مركز الموافقات يصرف النقد، والرفض يحرّر الحجز.' : 'The withdrawal is recorded pending and reserves the amount at once — approval in the Approvals Center pays the cash; rejection releases the reservation.'}</p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy || !partnerId || !containerId || !amount || overBalance || overCash} className={btnGreen}>{busy ? '…' : ar ? 'إرسال للاعتماد' : 'Submit for approval'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Partner add/edit modal =====
function PartnerModal({ lang, partner, onClose, onDone }: {
  lang: Lang; partner?: Partner; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [nameAr, setNameAr] = useState(partner?.name_ar || '');
  const [nameEn, setNameEn] = useState(partner?.name_en || '');
  const [share, setShare] = useState(partner ? String(partner.share_percent) : '');
  const [isActive, setIsActive] = useState(partner ? partner.is_active === 1 : true);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const shareNum = Number(share);
    if (!nameAr.trim() || !(shareNum > 0) || shareNum > 100) { setErr(ar ? 'الاسم والنسبة (أكبر من صفر حتى 100٪) مطلوبان.' : 'Name and share (over 0 up to 100%) are required.'); return; }
    setBusy(true);
    try {
      if (partner) {
        await updatePartnerApi(partner.id, { nameAr: nameAr.trim(), nameEn: nameEn.trim(), sharePercent: shareNum, isActive: isActive ? 1 : 0, reason: reason.trim() || undefined });
        onDone(ar ? `تم تحديث الشريك ${nameAr.trim()} — مجموع النسب النشطة يجب أن يساوي 100٪ عند إنشاء توزيع.` : `Partner ${nameAr.trim()} updated — active shares must total 100% when creating a distribution.`);
      } else {
        await createPartnerApi({ nameAr: nameAr.trim(), nameEn: nameEn.trim() || undefined, sharePercent: shareNum });
        onDone(ar ? `تمت إضافة الشريك ${nameAr.trim()} بنسبة ${shareNum}٪.` : `Partner ${nameAr.trim()} added at ${shareNum}%.`);
      }
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title={partner ? (ar ? `تعديل الشريك — ${partner.name_ar}` : `Edit partner — ${partner.name_ar}`) : (ar ? 'إضافة شريك' : 'Add partner')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {field(ar ? 'الاسم بالعربية' : 'Arabic name', <input className={inputCls} value={nameAr} onChange={(e) => setNameAr(e.target.value)} required />)}
        {field(ar ? 'الاسم بالإنجليزية (اختياري)' : 'English name (optional)', <input className={inputCls} value={nameEn} onChange={(e) => setNameEn(e.target.value)} />)}
        {field(ar ? 'النسبة ٪' : 'Share %', <input type="number" min={0.01} max={100} step="0.01" className={inputCls} value={share} onChange={(e) => setShare(e.target.value)} required />)}
        {partner && (
          <>
            <label className="flex items-center gap-2 text-xs font-bold">
              <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
              {ar ? 'شريك نشط (الإيقاف يمنع توزيعات جديدة عليه فقط — مستحقه القائم لا يُمسّ)' : 'Active partner (stopping blocks new distributions only — existing payable stays)'}
            </label>
            {field(ar ? 'سبب تغيير النسبة (يُسجَّل في التدقيق)' : 'Share-change reason (audit-logged)', <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} />)}
          </>
        )}
        <p className="text-[11px] text-slate-500">{ar ? 'مجموع نسب الشركاء النشطين يجب أن يساوي 100.00٪ بالضبط عند إنشاء أي توزيع — وإلا رُفض التوزيع.' : 'Active partners’ shares must total exactly 100.00% when any distribution is created — otherwise the distribution is refused.'}</p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : ar ? 'حفظ' : 'Save'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Partner statement modal (printable) =====
function PartnerStatementModal({ lang, property, currency, partner, onClose }: {
  lang: Lang; property: HotelProperty | null; currency: string; partner: Partner; onClose: () => void;
}) {
  const ar = lang === 'ar';
  const [data, setData] = useState<Awaited<ReturnType<typeof fetchPartnerStatement>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    fetchPartnerStatement(partner.id)
      .then((r) => { if (alive) { setData(r); setLoading(false); } })
      .catch(() => { if (alive) { setFailed(true); setLoading(false); } });
    return () => { alive = false; };
  }, [partner.id]);

  const row = (label: string, value: string, bold = false) => (
    <div className="flex justify-between py-1 border-b border-slate-100 last:border-0">
      <span className="text-slate-600">{label}</span>
      <span className={bold ? 'font-black' : 'font-bold'}>{value}</span>
    </div>
  );

  return (
    <PrintModal open onClose={onClose} title={ar ? `كشف حساب الشريك — ${partner.name_ar}` : `Partner statement — ${partner.name_ar}`} lang={lang} property={property}>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري تحميل كشف الحساب…' : 'Loading statement…'}</div>}
      {!loading && data && (
        <div className="space-y-3 text-sm">
          {failed && <div className="text-[11px] text-amber-700">{ar ? 'تعذّر تحميل التفاصيل من الخادم.' : 'Could not load details from the server.'}</div>}
          <div>
            {row(ar ? 'الموزَّع (إجمالي)' : 'Distributed (total)', fmtMoney(data.balance.distributed, currency))}
            {row(ar ? 'المسحوب (إجمالي)' : 'Withdrawn (total)', fmtMoney(data.balance.withdrawn, currency))}
            {data.balance.pendingWithdrawal > 0 && row(ar ? 'سحوبات معلّقة (محجوزة)' : 'Pending withdrawals (reserved)', fmtMoney(data.balance.pendingWithdrawal, currency))}
            {row(ar ? 'المتبقي المستحق' : 'Remaining payable', fmtMoney(data.balance.distributed - data.balance.withdrawn, currency), true)}
            <div className="text-[11px] text-slate-500 pt-1">{ar ? 'كل رقم من الدفتر نفسه (حساب 2305 — مستحقات شركاء) لا من جدول موازٍ.' : 'Every figure comes from the ledger itself (account 2305 — partner payables), not a parallel table.'}</div>
          </div>
          <div>
            <div className="font-extrabold text-xs text-slate-500 mb-1">{ar ? 'التوزيعات' : 'Distributions'}</div>
            {data.distributions.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توزيعات بعد.' : 'No distributions yet.'}</div>}
            {data.distributions.map((d, i) => (
              <div key={i} className="flex justify-between py-1 border-b border-slate-100 last:border-0">
                <span>{d.distribution_number} <span className="text-[11px] text-slate-500">({d.share_percent}٪ • {d.status})</span></span>
                <span className="font-bold">{fmtMoney(d.amount, currency)}</span>
              </div>
            ))}
          </div>
          <div>
            <div className="font-extrabold text-xs text-slate-500 mb-1">{ar ? 'السحوبات' : 'Withdrawals'}</div>
            {data.withdrawals.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا سحوبات بعد.' : 'No withdrawals yet.'}</div>}
            {data.withdrawals.map((w) => (
              <div key={w.id} className="flex justify-between py-1 border-b border-slate-100 last:border-0">
                <span>{w.withdrawal_number} <span className="text-[11px] text-slate-500">({DIST_STATUS_AR[w.status] || w.status})</span></span>
                <span className="font-bold">− {fmtMoney(w.amount, currency)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </PrintModal>
  );
}
