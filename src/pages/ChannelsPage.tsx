import React, { useCallback, useEffect, useState } from 'react';
import {
  Globe, RefreshCw, AlertTriangle, CheckCircle2, XCircle, Plus, Copy, RotateCcw,
  Link2, CalendarClock, Wallet, ChevronLeft, ChevronRight, X, Info, Ban, Eye
} from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, apiUrl } from '../lib/api';
import { fmtMoney } from '../i18n';
import { errMessage } from '../lib/errors';
import { statusLabel } from '../lib/statusAr';
import { cairoToday } from '../lib/dates';

// ─── Channels & Sync (Booking.com + Airbnb, iCal step (a)) ──────────────────
// One screen, no scrolling: summary strip + tabs + paginated tables.
// The one-line conflict rule is shown verbatim — it is a safety invariant,
// not a preference.

interface Channel {
  id: number; code: string; name_ar: string; name_en: string;
  commission_rate: number; settlement_mode: 'MONTHLY' | 'PER_RESERVATION';
  default_collection_mode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
  payout_container_id: number | null; payout_container_name_ar: string | null;
  is_active: number; listings_count: number;
}
interface ChannelRate { id: number; channel_id: number; room_type_id: number; nightly_rate: number; currency: string; valid_from: string | null; valid_to: string | null }
interface Listing {
  id: number; channel_id: number; channel_code: string; channel_name_ar: string;
  room_id: number | null; suite_id: number | null; room_number: string | null; suite_name_ar: string | null;
  external_listing_id: string; external_listing_name: string; feed_import_url: string;
  export_token: string; last_import_at: string | null; last_import_status: string; last_error: string;
  is_active: number; active_blocks: number;
}
interface Block {
  id: number; channel_code: string; channel_name_ar: string; room_number: string;
  external_uid: string; start_date: string; end_date: string; kind: string;
  indistinguishable: number; summary: string; status: string;
}
interface Conflict {
  id: number; channel_code: string; channel_name_ar: string; room_number: string;
  booking_number: string; check_in_date: string; check_out_date: string;
  overlap_start: string; overlap_end: string; block_start: string; block_end: string;
  status: string; detected_at: string; resolution_note: string;
}
interface SyncRun {
  id: number; trigger: string; started_at: string; finished_at: string | null; status: string;
  http_status: number | null; events_seen: number; events_new: number; events_updated: number;
  events_released: number; conflicts_new: number; error_text: string;
  channel_name_ar: string | null; room_number: string | null; suite_name_ar: string | null;
}
interface Settlement {
  id: number; channel_id: number; channel_code: string; channel_name_ar: string;
  settlement_mode: string; period_month: string; stay_id: number | null; status: string;
  gross_total: number; commission_total: number; net_expected: number;
  received_total: number; variance: number; lines_count: number;
}
interface SettlementLine {
  id: number; stay_id: number; booking_id: number; booking_number: string; room_number: string;
  check_in_date: string; check_out_date: string; gross: number; commission_rate: number;
  commission: number; net_expected: number; received: number; variance: number; status: string; currency: string;
}
interface Payout { id: number; amount: number; currency: string; reference: string; received_date: string; container_name_ar: string | null; note: string }
interface Summary {
  openConflicts: number; neverSynced: number; openVariance: number;
  failingFeeds: Array<{ id: number; channel_name_ar: string; room_number: string | null; last_error: string }>;
  receivable: { total: number; booking_com: number; airbnb: number };
}

type Tab = 'channels' | 'sync' | 'conflicts' | 'settlements' | 'blocks';

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className={`bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90dvh] flex flex-col overflow-hidden`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-[#0d2a45] text-white">
          <h3 className="font-bold text-sm">{title}</h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-white/10 cursor-pointer"><X size={16} /></button>
        </div>
        <div className="p-4 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="flex items-center justify-center gap-1 py-2">
      <button disabled={page <= 1} onClick={() => onPage(page - 1)} className="btn-xs btn-secondary disabled:opacity-40"><ChevronRight size={13} /></button>
      <span className="text-xs font-bold text-slate-600 dark:text-slate-300 px-2">{page} / {pages}</span>
      <button disabled={page >= pages} onClick={() => onPage(page + 1)} className="btn-xs btn-secondary disabled:opacity-40"><ChevronLeft size={13} /></button>
    </div>
  );
}

export const ChannelsPage: React.FC<{
  lang: Lang;
  property?: HotelProperty | null;
  refreshSignal: number;
}> = ({ lang, property, refreshSignal }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [tab, setTab] = useState<Tab>('channels');
  const [channels, setChannels] = useState<Channel[]>([]);
  const [rates, setRates] = useState<ChannelRate[]>([]);
  const [listings, setListings] = useState<Listing[]>([]);
  const [rooms, setRooms] = useState<Array<{ id: number; room_number: string; room_type_id: number }>>([]);
  const [suites, setSuites] = useState<Array<{ id: number; name_ar: string }>>([]);
  const [containers, setContainers] = useState<Array<{ id: number; name_ar: string; currency: string }>>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [blocksPage, setBlocksPage] = useState(1);
  const [blocksPages, setBlocksPages] = useState(1);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [conflictsPage, setConflictsPage] = useState(1);
  const [conflictsPages, setConflictsPages] = useState(1);
  const [runs, setRuns] = useState<SyncRun[]>([]);
  const [runsPage, setRunsPage] = useState(1);
  const [runsPages, setRunsPages] = useState(1);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [settlementFilterMonth, setSettlementFilterMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [settlementDetail, setSettlementDetail] = useState<{ settlement: Settlement; lines: SettlementLine[]; payouts: Payout[] } | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');

  // Modals
  const [channelEdit, setChannelEdit] = useState<Channel | null>(null);
  const [listingModal, setListingModal] = useState(false);
  const [resolveModal, setResolveModal] = useState<Conflict | null>(null);
  const [payoutModal, setPayoutModal] = useState<Settlement | null>(null);
  const [blockModal, setBlockModal] = useState<Block | null>(null);
  const [rateModal, setRateModal] = useState(false);

  // Forms
  const [editRate, setEditRate] = useState('');
  const [editMode, setEditMode] = useState<'MONTHLY' | 'PER_RESERVATION'>('MONTHLY');
  const [editColl, setEditColl] = useState<'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED'>('CHANNEL_COLLECTED');
  const [editContainer, setEditContainer] = useState('');
  const [newListing, setNewListing] = useState({ channelId: '', roomId: '', suiteId: '', externalId: '', externalName: '', feedUrl: '' });
  const [newRate, setNewRate] = useState({ channelId: '', roomTypeId: '', nightlyRate: '' });
  const [resolution, setResolution] = useState<'KEEP_KELANY' | 'CANCEL_KELANY' | 'MOVED'>('KEEP_KELANY');
  const [resolutionNote, setResolutionNote] = useState('');
  const [releaseReason, setReleaseReason] = useState('');
  const [payoutForm, setPayoutForm] = useState({ amount: '', reference: '', receivedDate: cairoToday(), containerId: '', note: '' });

  const load = useCallback(async () => {
    try {
      const [ch, li, sum] = await Promise.all([
        apiFetch<{ channels: Channel[]; rates: ChannelRate[] }>('/api/channels'),
        apiFetch<{ listings: Listing[]; rooms: Array<{ id: number; room_number: string; room_type_id: number }>; suites: Array<{ id: number; name_ar: string }>; containers: Array<{ id: number; name_ar: string; currency: string }> }>('/api/channels/listings'),
        apiFetch<Summary>('/api/channels/summary')
      ]);
      setChannels(ch.channels || []);
      setRates(ch.rates || []);
      setListings(li.listings || []);
      setRooms(li.rooms || []);
      setSuites(li.suites || []);
      setContainers(li.containers || []);
      setSummary(sum);
    } catch (e) {
      setFeedback({ type: 'err', text: errMessage(e) });
    }
  }, []);

  const loadBlocks = useCallback(async (page: number) => {
    const r = await apiFetch<{ blocks: Block[]; page: number; pages: number }>(`/api/channels/blocks?limit=10&page=${page}`);
    setBlocks(r.blocks || []); setBlocksPage(r.page); setBlocksPages(r.pages);
  }, []);
  const loadConflicts = useCallback(async (page: number) => {
    const r = await apiFetch<{ conflicts: Conflict[]; page: number; pages: number }>(`/api/channels/conflicts?status=OPEN&limit=10&page=${page}`);
    setConflicts(r.conflicts || []); setConflictsPage(r.page); setConflictsPages(r.pages);
  }, []);
  const loadRuns = useCallback(async (page: number) => {
    const r = await apiFetch<{ runs: SyncRun[]; page: number; pages: number }>(`/api/channels/sync-runs?limit=10&page=${page}`);
    setRuns(r.runs || []); setRunsPage(r.page); setRunsPages(r.pages);
  }, []);
  const loadSettlements = useCallback(async () => {
    const r = await apiFetch<{ settlements: Settlement[] }>('/api/channels/settlements');
    setSettlements(r.settlements || []);
  }, []);

  useEffect(() => { load(); }, [load, refreshSignal]);
  useEffect(() => { if (tab === 'blocks') loadBlocks(blocksPage).catch(() => undefined); }, [tab, blocksPage, loadBlocks]);
  useEffect(() => { if (tab === 'conflicts') loadConflicts(conflictsPage).catch(() => undefined); }, [tab, conflictsPage, loadConflicts]);
  useEffect(() => { if (tab === 'sync') loadRuns(runsPage).catch(() => undefined); }, [tab, runsPage, loadRuns]);
  useEffect(() => { if (tab === 'settlements') loadSettlements().catch(() => undefined); }, [tab, loadSettlements]);

  const ok = (text: string) => { setFeedback({ type: 'ok', text }); load(); };
  const fail = (e: unknown) => setFeedback({ type: 'err', text: errMessage(e) });

  const copyText = async (text: string, key: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied(''), 1500); } catch { /* clipboard unavailable */ }
  };
  const exportUrl = (token: string) => apiUrl(`/api/channels/ical/${token}.ics`);

  const syncListing = async (id: number) => {
    setBusy(true);
    try {
      const r = await apiFetch<{ status: string; eventsNew: number; eventsReleased: number; conflictsNew: number; error?: string }>(`/api/channels/listings/${id}/sync`, { method: 'POST', body: '{}' });
      if (r.status === 'FAILED') setFeedback({ type: 'err', text: r.error || (ar ? 'فشلت المزامنة — الحجوزات المحظورة القديمة ما زالت سارية' : 'Sync failed — old blocks stay in force') });
      else ok(ar ? `تمت المزامنة: ${r.eventsNew} جديد • ${r.eventsReleased} أُلغي • ${r.conflictsNew} تعارض` : `Synced: ${r.eventsNew} new • ${r.eventsReleased} released • ${r.conflictsNew} conflicts`);
      loadRuns(1);
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const syncAll = async () => {
    setBusy(true);
    try {
      const r = await apiFetch<{ results: Array<{ listingId: number; status: string; error?: string }> }>('/api/channels/sync-all', { method: 'POST', body: '{}' });
      const failed = r.results.filter((x) => x.status === 'FAILED').length;
      if (failed > 0) setFeedback({ type: 'err', text: ar ? `اكتملت المزامنة مع ${failed} فشل — الحجوزات المحظورة القديمة ما زالت سارية` : `Sync finished with ${failed} failures — old blocks stay in force` });
      else ok(ar ? 'تمت مزامنة كل القنوات' : 'All channels synced');
      load();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const saveChannel = async () => {
    if (!channelEdit) return;
    try {
      await apiFetch(`/api/channels/${channelEdit.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          commissionRate: Number(editRate),
          settlementMode: editMode,
          defaultCollectionMode: editColl,
          payoutContainerId: editContainer ? Number(editContainer) : null
        })
      });
      setChannelEdit(null);
      ok(ar ? 'تم حفظ إعدادات القناة' : 'Channel settings saved');
    } catch (e) { fail(e); }
  };

  const saveListing = async () => {
    try {
      await apiFetch('/api/channels/listings', {
        method: 'POST',
        body: JSON.stringify({
          channelId: Number(newListing.channelId),
          roomId: newListing.roomId ? Number(newListing.roomId) : null,
          suiteId: newListing.suiteId ? Number(newListing.suiteId) : null,
          externalListingId: newListing.externalId,
          externalListingName: newListing.externalName,
          feedImportUrl: newListing.feedUrl
        })
      });
      setListingModal(false);
      setNewListing({ channelId: '', roomId: '', suiteId: '', externalId: '', externalName: '', feedUrl: '' });
      ok(ar ? 'تم إنشاء الربط — انسخ رابط التصدير والصقه في القناة' : 'Listing created — copy the export URL into the channel');
    } catch (e) { fail(e); }
  };

  const saveRate = async () => {
    try {
      await apiFetch('/api/channels/rates', {
        method: 'POST',
        body: JSON.stringify({ channelId: Number(newRate.channelId), roomTypeId: Number(newRate.roomTypeId), nightlyRate: Number(newRate.nightlyRate), currency: cur })
      });
      setRateModal(false);
      setNewRate({ channelId: '', roomTypeId: '', nightlyRate: '' });
      ok(ar ? 'تم حفظ سعر القناة — يسري على الحجوزات الجديدة فقط' : 'Channel rate saved — applies to new bookings only');
    } catch (e) { fail(e); }
  };

  const resolveConflict = async () => {
    if (!resolveModal) return;
    try {
      await apiFetch(`/api/channels/conflicts/${resolveModal.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ resolution, note: resolutionNote })
      });
      setResolveModal(null); setResolutionNote('');
      ok(ar ? 'تم حل التعارض وسُجّل القرار' : 'Conflict resolved and recorded');
      loadConflicts(1); load();
    } catch (e) { fail(e); }
  };

  const releaseBlock = async () => {
    if (!blockModal) return;
    try {
      await apiFetch(`/api/channels/blocks/${blockModal.id}/release`, { method: 'POST', body: JSON.stringify({ reason: releaseReason }) });
      setBlockModal(null); setReleaseReason('');
      ok(ar ? 'تم تحرير الحظر يدوياً' : 'Block released manually');
      loadBlocks(blocksPage); load();
    } catch (e) { fail(e); }
  };

  const generateSettlement = async (channelId: number) => {
    try {
      const r = await apiFetch<{ settlementId: number }>('/api/channels/settlements/generate', {
        method: 'POST',
        body: JSON.stringify({ channelId, periodMonth: settlementFilterMonth })
      });
      ok(ar ? 'تم إنشاء / تحديث التسوية' : 'Settlement generated / refreshed');
      await loadSettlements();
      openSettlement(r.settlementId);
    } catch (e) { fail(e); }
  };

  const openSettlement = async (id: number) => {
    try {
      const r = await apiFetch<{ settlement: Settlement; lines: SettlementLine[]; payouts: Payout[] }>(`/api/channels/settlements/${id}`);
      setSettlementDetail(r);
    } catch (e) { fail(e); }
  };

  const recordPayout = async () => {
    if (!payoutModal) return;
    try {
      await apiFetch(`/api/channels/settlements/${payoutModal.id}/payouts`, {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(payoutForm.amount),
          currency: cur,
          reference: payoutForm.reference,
          receivedDate: payoutForm.receivedDate,
          containerId: Number(payoutForm.containerId),
          note: payoutForm.note
        })
      });
      setPayoutModal(null);
      setPayoutForm({ amount: '', reference: '', receivedDate: cairoToday(), containerId: '', note: '' });
      ok(ar ? 'تم تسجيل الدفعة — المستحق انخفض بقيمتها' : 'Payout recorded — receivable reduced');
      await loadSettlements();
      await openSettlement(payoutModal.id);
      load();
    } catch (e) { fail(e); }
  };

  const tabs: Array<{ key: Tab; labelAr: string; labelEn: string; badge?: number }> = [
    { key: 'channels', labelAr: 'القنوات', labelEn: 'Channels' },
    { key: 'sync', labelAr: 'المزامنة', labelEn: 'Sync log' },
    { key: 'conflicts', labelAr: 'التعارضات', labelEn: 'Conflicts', badge: summary?.openConflicts || 0 },
    { key: 'settlements', labelAr: 'التسويات والدفعات', labelEn: 'Settlements' },
    { key: 'blocks', labelAr: 'الليالي المحظورة', labelEn: 'Blocked nights' }
  ];

  const statusPill = (s: string) => {
    const map: Record<string, string> = {
      SUCCESS: 'bg-emerald-100 text-emerald-700', PARTIAL: 'bg-amber-100 text-amber-700', FAILED: 'bg-rose-100 text-rose-700',
      ACTIVE: 'bg-sky-100 text-sky-700', CONFLICT: 'bg-rose-100 text-rose-700', RELEASED: 'bg-slate-100 text-slate-500',
      OPEN: 'bg-rose-100 text-rose-700', SETTLED: 'bg-emerald-100 text-emerald-700', ISSUED: 'bg-sky-100 text-sky-700',
      PARTIALLY_RECEIVED: 'bg-amber-100 text-amber-700', VARIANCE_OPEN: 'bg-rose-100 text-rose-700', DRAFT: 'bg-slate-100 text-slate-600',
      EXPECTED: 'bg-slate-100 text-slate-600', RECEIVED: 'bg-emerald-100 text-emerald-700', VARIANCE: 'bg-rose-100 text-rose-700'
    };
    return `px-2 py-0.5 rounded-full text-[11px] font-bold ${map[s] || 'bg-slate-100 text-slate-600'}`;
  };

  return (
    <div className="h-full flex flex-col overflow-hidden gap-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-lg font-bold text-[#0d2a45] dark:text-white flex items-center gap-2">
            <Globe className="w-5 h-5 text-[#c9a227]" /> {ar ? 'القنوات والربط — بوكينج وإير بي إن بي' : 'Channels & Sync — Booking.com & Airbnb'}
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            {ar
              ? 'قاعدة الأمان: حجوزات كيلاني لا تُلغى ولا تُنقل أبداً بسبب قناة خارجية — الحظر الخارجي يحجز الليالي الحرة فقط، وأي تداخل يُعرض على المدير ليقرر.'
              : 'Safety rule: Kelany stays are never cancelled or moved by any external feed — an external block only blocks free dates, and any overlap is flagged for the manager to decide.'}
          </p>
        </div>
        <button onClick={syncAll} disabled={busy} className="btn-primary flex items-center gap-1.5 shrink-0">
          <RefreshCw size={15} className={busy ? 'animate-spin' : ''} /> {ar ? 'مزامنة الكل الآن' : 'Sync all now'}
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-4 gap-3 shrink-0">
        <div className="card p-3">
          <div className="text-xs text-slate-500">{ar ? 'تعارضات مفتوحة' : 'Open conflicts'}</div>
          <div className={`text-xl font-bold ${summary?.openConflicts ? 'text-rose-600' : 'text-emerald-600'}`}>{summary?.openConflicts ?? '—'}</div>
        </div>
        <div className="card p-3">
          <div className="text-xs text-slate-500">{ar ? 'مستحق من القنوات (لم يصل بعد)' : 'Channel receivables (not received)'}</div>
          <div className="text-xl font-bold text-[#0d2a45] dark:text-white">{summary ? fmtMoney(summary.receivable.total, cur) : '—'}</div>
          <div className="text-[11px] text-slate-500">{ar ? `بوكينج ${fmtMoney(summary?.receivable.booking_com || 0, cur)} • إير بي إن بي ${fmtMoney(summary?.receivable.airbnb || 0, cur)}` : `Booking.com ${fmtMoney(summary?.receivable.booking_com || 0, cur)} • Airbnb ${fmtMoney(summary?.receivable.airbnb || 0, cur)}`}</div>
        </div>
        <div className="card p-3">
          <div className="text-xs text-slate-500">{ar ? 'فروقات تسوية مفتوحة' : 'Open settlement variance'}</div>
          <div className={`text-xl font-bold ${(summary?.openVariance || 0) !== 0 ? 'text-amber-600' : 'text-emerald-600'}`}>{summary ? fmtMoney(summary.openVariance, cur) : '—'}</div>
        </div>
        <div className="card p-3">
          <div className="text-xs text-slate-500">{ar ? 'قنوات فشل جلبها' : 'Feeds failing'}</div>
          <div className={`text-xl font-bold ${(summary?.failingFeeds.length || 0) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{summary?.failingFeeds.length ?? '—'}</div>
          <div className="text-[11px] text-slate-500">{ar ? 'الفشل لا يحرّر أي حظر أبداً' : 'A failed fetch never releases a block'}</div>
        </div>
      </div>

      {feedback && (
        <div className={`shrink-0 px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-2 ${feedback.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
          {feedback.type === 'ok' ? <CheckCircle2 size={14} /> : <XCircle size={14} />} {feedback.text}
          <button onClick={() => setFeedback(null)} className="ms-auto cursor-pointer"><X size={13} /></button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-1 shrink-0 border-b border-slate-200 dark:border-slate-700">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-3 py-2 text-xs font-bold rounded-t-lg cursor-pointer flex items-center gap-1.5 ${tab === t.key ? 'bg-[#0d2a45] text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}
          >
            {ar ? t.labelAr : t.labelEn}
            {t.badge ? <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px]">{t.badge}</span> : null}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {tab === 'channels' && (
          <div className="h-full overflow-y-auto lg:overflow-hidden space-y-3 pb-2 lg:pb-0 lg:grid lg:grid-cols-5 lg:gap-3 lg:space-y-0">
            <div className="space-y-3 lg:col-span-2 lg:min-h-0 lg:overflow-hidden">
            <div className="grid grid-cols-2 lg:grid-cols-1 gap-3">
              {channels.map((c) => (
                <div key={c.id} className="card p-3">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="font-bold text-[#0d2a45] dark:text-white">{ar ? c.name_ar : c.name_en}</div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {c.settlement_mode === 'MONTHLY' ? (ar ? 'تسوية شهرية' : 'Monthly settlement') : (ar ? 'دفعة لكل حجز' : 'Per-reservation payout')}
                        {' • '}
                        {c.default_collection_mode === 'CHANNEL_COLLECTED' ? (ar ? 'تحصيل القناة' : 'Channel-collected') : (ar ? 'دفع في الفندق' : 'Pay at property')}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${c.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                      {c.is_active ? (ar ? 'مفعّلة' : 'Active') : (ar ? 'متوقفة' : 'Paused')}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 mt-3 text-xs">
                    <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2">
                      <div className="text-slate-500">{ar ? 'العمولة' : 'Commission'}</div>
                      <div className="font-bold text-base text-[#c9a227]">{c.commission_rate}٪</div>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2">
                      <div className="text-slate-500">{ar ? 'حاوية الدفعات' : 'Payout container'}</div>
                      <div className="font-bold truncate">{c.payout_container_name_ar || '—'}</div>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2">
                      <div className="text-slate-500">{ar ? 'روابط' : 'Listings'}</div>
                      <div className="font-bold text-base">{c.listings_count}</div>
                    </div>
                  </div>
                  <button
                    onClick={() => { setChannelEdit(c); setEditRate(String(c.commission_rate)); setEditMode(c.settlement_mode); setEditColl(c.default_collection_mode); setEditContainer(c.payout_container_id ? String(c.payout_container_id) : ''); }}
                    className="btn-secondary text-xs mt-3"
                  >
                    {ar ? 'تعديل إعدادات القناة' : 'Edit channel settings'}
                  </button>
                </div>
              ))}
            </div>
            </div>

            <div className="space-y-3 lg:col-span-3 lg:min-h-0 lg:overflow-hidden">
            <div className="card p-3">
              <div className="flex items-center justify-between mb-2">
                <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white flex items-center gap-1.5"><Link2 size={15} className="text-[#c9a227]" /> {ar ? 'ربط الغرف والقوائم' : 'Room ↔ listing mappings'}</h2>
                <div className="flex gap-2">
                  <button onClick={() => setRateModal(true)} className="btn-secondary text-xs">{ar ? 'سعر قناة لغرفة' : 'Channel room rate'}</button>
                  <button onClick={() => setListingModal(true)} className="btn-primary text-xs flex items-center gap-1"><Plus size={13} /> {ar ? 'إضافة ربط' : 'Add mapping'}</button>
                </div>
              </div>
              {listings.length === 0 ? (
                <p className="text-xs text-slate-500 py-3 text-center">{ar ? 'لا توجد روابط بعد — أضف أول ربط: اختر القناة والغرفة، والصق رابط تقويم القناة (.ics)، ثم انسخ رابط تصدير كيلاني إلى القناة.' : 'No mappings yet — add the first one: pick the channel and room, paste the channel calendar (.ics) link, then copy Kelany’s export URL into the channel.'}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                        <th className="text-start py-1.5 px-2">{ar ? 'القناة' : 'Channel'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'الغرفة / السويت' : 'Room / Suite'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'آخر مزامنة' : 'Last sync'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'ليالٍ محظورة' : 'Blocked nights'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'إجراءات' : 'Actions'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {listings.map((l) => (
                        <tr key={l.id} className="border-b border-slate-50 dark:border-slate-800/60">
                          <td className="py-2 px-2 font-bold">{ar ? l.channel_name_ar : l.channel_code}</td>
                          <td className="py-2 px-2">{l.room_number ? `#${l.room_number}` : l.suite_name_ar} <span className="text-slate-400">({l.external_listing_name || l.external_listing_id || '—'})</span></td>
                          <td className="py-2 px-2">
                            <span className={statusPill(l.last_import_status === 'OK' ? 'SUCCESS' : l.last_import_status === 'FAILED' ? 'FAILED' : 'DRAFT')}>
                              {l.last_import_status === 'OK' ? (ar ? 'ناجحة' : 'OK') : l.last_import_status === 'FAILED' ? (ar ? 'فاشلة' : 'Failed') : (ar ? 'لم تُزامن' : 'Never')}
                            </span>
                            <div className="text-[11px] text-slate-400 mt-0.5">{l.last_import_at || ''}</div>
                            {l.last_error && <div className="text-[11px] text-rose-600 truncate max-w-[220px]" title={l.last_error}>{l.last_error}</div>}
                          </td>
                          <td className="py-2 px-2 font-bold">{l.active_blocks}</td>
                          <td className="py-2 px-2">
                            <div className="flex flex-wrap gap-1">
                              <button onClick={() => syncListing(l.id)} disabled={busy} className="btn-xs btn-secondary flex items-center gap-1"><RefreshCw size={11} /> {ar ? 'مزامنة' : 'Sync'}</button>
                              <button onClick={() => copyText(exportUrl(l.export_token), `exp-${l.id}`)} className="btn-xs btn-secondary flex items-center gap-1"><Copy size={11} /> {copied === `exp-${l.id}` ? (ar ? 'نُسخ ✓' : 'Copied ✓') : (ar ? 'رابط التصدير' : 'Export URL')}</button>
                              <button
                                onClick={async () => { try { await apiFetch(`/api/channels/listings/${l.id}`, { method: 'PATCH', body: JSON.stringify({ rotateToken: true }) }); ok(ar ? 'تم تدوير الرابط — الرابط القديم لم يعد يعمل' : 'Token rotated — the old URL no longer works'); } catch (e) { fail(e); } }}
                                className="btn-xs btn-secondary flex items-center gap-1"
                                title={ar ? 'إبطال الرابط القديم' : 'Revoke the old URL'}
                              >
                                <RotateCcw size={11} /> {ar ? 'تدوير' : 'Rotate'}
                              </button>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-1 truncate max-w-[260px]" dir="ltr" title={l.feed_import_url}>{l.feed_import_url || (ar ? 'لا يوجد رابط استيراد' : 'No import URL')}</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card p-3">
              <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white mb-2">{ar ? 'أسعار القنوات (سعر لكل قناة — ليس سعر الحجز المباشر)' : 'Channel prices (a price per channel — not the direct price)'}</h2>
              {rates.length === 0 ? (
                <p className="text-xs text-slate-500">{ar ? 'لم تُضبط أسعار قنوات بعد — حجوزات القناة تُسعَّر بسعر الغرفة المباشر حتى تضبط سعر القناة.' : 'No channel rates set yet — channel bookings price at the direct room rate until a channel rate is set.'}</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {rates.map((r) => {
                    const ch = channels.find((c) => c.id === r.channel_id);
                    const rt = rooms.find((x) => x.room_type_id === r.room_type_id);
                    return (
                      <span key={r.id} className="px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 text-xs font-bold">
                        {ar ? ch?.name_ar : ch?.code} • {ar ? `نوع ${r.room_type_id}` : `type ${r.room_type_id}`} • {fmtMoney(r.nightly_rate, r.currency)}{ar ? '/ليلة' : '/night'}
                        {rt ? '' : ''}
                      </span>
                    );
                  })}
                </div>
              )}
              <p className="text-[11px] text-slate-400 mt-2 flex items-center gap-1"><Info size={12} /> {ar ? 'تغيير السعر يسري على الحجوزات الجديدة فقط — الحجوزات القائمة تحتفظ بسعرها.' : 'A price change applies to new bookings only — existing bookings keep their price.'}</p>
            </div>
            </div>
          </div>
        )}

        {tab === 'sync' && (
          <div className="h-full flex flex-col overflow-hidden">
            <div className="card p-3 flex-1 min-h-0 overflow-y-auto">
              <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white mb-2 flex items-center gap-1.5"><CalendarClock size={15} className="text-[#c9a227]" /> {ar ? 'سجل المزامنة' : 'Sync log'}</h2>
              {runs.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">{ar ? 'لا توجد عمليات مزامنة بعد.' : 'No sync runs yet.'}</p>
              ) : (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                      <th className="text-start py-1.5 px-2">{ar ? 'الوقت' : 'Time'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'القائمة' : 'Listing'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'المصدر' : 'Trigger'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'النتيجة' : 'Result'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'أحداث / جديد / أُلغي' : 'Seen / new / released'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'خطأ' : 'Error'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => (
                      <tr key={r.id} className="border-b border-slate-50 dark:border-slate-800/60">
                        <td className="py-2 px-2 whitespace-nowrap">{r.started_at}</td>
                        <td className="py-2 px-2">{r.channel_name_ar || '—'} {r.room_number ? `#${r.room_number}` : r.suite_name_ar || ''}</td>
                        <td className="py-2 px-2">{r.trigger}</td>
                        <td className="py-2 px-2"><span className={statusPill(r.status)}>{statusLabel(r.status, ar)}</span></td>
                        <td className="py-2 px-2">{r.events_seen} / {r.events_new} / {r.events_released}{r.conflicts_new > 0 ? ` • ⚠ ${r.conflicts_new}` : ''}</td>
                        <td className="py-2 px-2 text-rose-600 truncate max-w-[220px]" title={r.error_text}>{r.error_text || ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <Pager page={runsPage} pages={runsPages} onPage={setRunsPage} />
          </div>
        )}

        {tab === 'conflicts' && (
          <div className="h-full flex flex-col overflow-hidden">
            <div className="card p-3 flex-1 min-h-0 overflow-y-auto">
              <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white mb-1 flex items-center gap-1.5"><AlertTriangle size={15} className="text-rose-500" /> {ar ? 'تعارضات القنوات — القرار للمدير فقط' : 'Channel conflicts — manager decision only'}</h2>
              <p className="text-[11px] text-slate-500 mb-2">{ar ? 'لا يُلغى حجز كيلاني ولا يُنقل تلقائياً أبداً. اختر: إبقاء حجز كيلاني (يُنقل ضيف القناة)، أو إلغاء حجز كيلاني (بالرسوم العادية)، أو نقل ضيف كيلاني لغرفة أخرى.' : 'A Kelany stay is never auto-cancelled or moved. Choose: keep the Kelany stay (the channel guest is relocated), cancel the Kelany stay (normal fee rules), or move the Kelany guest to another room.'}</p>
              {conflicts.length === 0 ? (
                <p className="text-xs text-emerald-600 py-4 text-center font-bold">{ar ? 'لا توجد تعارضات مفتوحة ✓' : 'No open conflicts ✓'}</p>
              ) : (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                      <th className="text-start py-1.5 px-2">{ar ? 'القناة' : 'Channel'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'الغرفة' : 'Room'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'حجز كيلاني' : 'Kelany booking'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'التداخل' : 'Overlap'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'اكتُشف' : 'Detected'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'إجراء' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {conflicts.map((c) => (
                      <tr key={c.id} className="border-b border-slate-50 dark:border-slate-800/60">
                        <td className="py-2 px-2 font-bold">{ar ? c.channel_name_ar : c.channel_code}</td>
                        <td className="py-2 px-2">#{c.room_number}</td>
                        <td className="py-2 px-2 font-mono">{c.booking_number}<div className="text-[11px] text-slate-400">{c.check_in_date} → {c.check_out_date}</div></td>
                        <td className="py-2 px-2 text-rose-600 font-bold">{c.overlap_start} → {c.overlap_end}</td>
                        <td className="py-2 px-2 whitespace-nowrap">{c.detected_at}</td>
                        <td className="py-2 px-2"><button onClick={() => { setResolveModal(c); setResolution('KEEP_KELANY'); }} className="btn-xs btn-primary">{ar ? 'حل التعارض' : 'Resolve'}</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <Pager page={conflictsPage} pages={conflictsPages} onPage={setConflictsPage} />
          </div>
        )}

        {tab === 'settlements' && (
          <div className="h-full flex gap-3 overflow-hidden">
            <div className="card p-3 w-[380px] shrink-0 flex flex-col overflow-hidden">
              <div className="flex items-center gap-2 mb-2">
                <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white flex items-center gap-1.5"><Wallet size={15} className="text-[#c9a227]" /> {ar ? 'التسويات' : 'Settlements'}</h2>
                <input type="month" value={settlementFilterMonth} onChange={(e) => setSettlementFilterMonth(e.target.value)} className="input !w-[130px] !py-1 text-xs" />
              </div>
              <div className="flex gap-2 mb-2">
                {channels.map((c) => (
                  <button key={c.id} onClick={() => generateSettlement(c.id)} className="btn-secondary text-xs">
                    {ar ? `إنشاء تسوية ${c.name_ar} — ${settlementFilterMonth}` : `Generate ${c.name_en} — ${settlementFilterMonth}`}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 mb-2">{ar ? 'تسوية بوكينج تُجمَّع حسب شهر المغادرة. تسوية إير بي إن بي تُنشأ لكل حجز على حدة.' : 'Booking.com statements group by check-out month. Airbnb settlements are per reservation.'}</p>
              <div className="flex-1 min-h-0 overflow-y-auto space-y-2">
                {settlements.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">{ar ? 'لا توجد تسويات بعد — أنشئ أول تسوية من الأزرار أعلاه.' : 'No settlements yet — generate the first one above.'}</p>
                ) : settlements.map((s) => (
                  <button key={s.id} onClick={() => openSettlement(s.id)} className={`w-full text-start rounded-xl border p-2.5 cursor-pointer ${settlementDetail?.settlement.id === s.id ? 'border-[#c9a227] bg-amber-50/50 dark:bg-amber-900/10' : 'border-slate-100 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-xs">{ar ? s.channel_name_ar : s.channel_code} • {s.period_month}{s.stay_id ? ` • ${ar ? 'حجز واحد' : 'one stay'}` : ''}</span>
                      <span className={statusPill(s.status)}>{statusLabel(s.status, ar)}</span>
                    </div>
                    <div className="text-xs text-slate-500 mt-1">
                      {ar ? `إجمالي ${fmtMoney(s.gross_total, cur)} • عمولة ${fmtMoney(s.commission_total, cur)} • صافي متوقع ${fmtMoney(s.net_expected, cur)}` : `Gross ${fmtMoney(s.gross_total, cur)} • commission ${fmtMoney(s.commission_total, cur)} • net ${fmtMoney(s.net_expected, cur)}`}
                    </div>
                    <div className="text-xs mt-0.5 font-bold">
                      {ar ? `وصل ${fmtMoney(s.received_total, cur)} • متبقٍ ${fmtMoney(s.variance, cur)}` : `Received ${fmtMoney(s.received_total, cur)} • remaining ${fmtMoney(s.variance, cur)}`}
                      {s.variance !== 0 && <span className="text-amber-600 ms-1">⚠ {ar ? 'فرق مفتوح' : 'open variance'}</span>}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="card p-3 flex-1 min-w-0 overflow-y-auto">
              {!settlementDetail ? (
                <p className="text-xs text-slate-500 py-8 text-center">{ar ? 'اختر تسوية من القائمة لعرض تفاصيلها وتسجيل دفعة.' : 'Pick a settlement to see its lines and record a payout.'}</p>
              ) : (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="font-bold text-sm text-[#0d2a45] dark:text-white">
                        {ar ? settlementDetail.settlement.channel_name_ar : settlementDetail.settlement.channel_code} • {settlementDetail.settlement.period_month}
                      </h3>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {ar ? `إجمالي ${fmtMoney(settlementDetail.settlement.gross_total, cur)} • عمولة ${fmtMoney(settlementDetail.settlement.commission_total, cur)} • صافي متوقع ${fmtMoney(settlementDetail.settlement.net_expected, cur)} • وصل ${fmtMoney(settlementDetail.settlement.received_total, cur)} • فرق ${fmtMoney(settlementDetail.settlement.variance, cur)}` : `Gross ${fmtMoney(settlementDetail.settlement.gross_total, cur)} • commission ${fmtMoney(settlementDetail.settlement.commission_total, cur)} • net ${fmtMoney(settlementDetail.settlement.net_expected, cur)} • received ${fmtMoney(settlementDetail.settlement.received_total, cur)} • variance ${fmtMoney(settlementDetail.settlement.variance, cur)}`}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={statusPill(settlementDetail.settlement.status)}>{statusLabel(settlementDetail.settlement.status, ar)}</span>
                      <button onClick={() => { setPayoutModal(settlementDetail.settlement); setPayoutForm({ amount: String(settlementDetail.settlement.variance || ''), reference: '', receivedDate: cairoToday(), containerId: '', note: '' }); }} className="btn-primary text-xs" disabled={settlementDetail.settlement.status === 'SETTLED'}>
                        {ar ? 'تسجيل دفعة' : 'Record payout'}
                      </button>
                    </div>
                  </div>
                  <table className="w-full text-xs mt-3">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                        <th className="text-start py-1.5 px-2">{ar ? 'الحجز' : 'Booking'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'الغرفة' : 'Room'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'المغادرة' : 'Check-out'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'الإجمالي' : 'Gross'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'العمولة' : 'Commission'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'الصافي' : 'Net'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'وصل' : 'Received'}</th>
                        <th className="text-start py-1.5 px-2">{ar ? 'الحالة' : 'Status'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {settlementDetail.lines.map((l) => (
                        <tr key={l.id} className="border-b border-slate-50 dark:border-slate-800/60">
                          <td className="py-2 px-2 font-mono">{l.booking_number}</td>
                          <td className="py-2 px-2">#{l.room_number}</td>
                          <td className="py-2 px-2">{l.check_out_date}</td>
                          <td className="py-2 px-2">{fmtMoney(l.gross, l.currency)}</td>
                          <td className="py-2 px-2">{fmtMoney(l.commission, l.currency)} <span className="text-slate-400">({l.commission_rate}٪)</span></td>
                          <td className="py-2 px-2 font-bold">{fmtMoney(l.net_expected, l.currency)}</td>
                          <td className="py-2 px-2">{fmtMoney(l.received, l.currency)}</td>
                          <td className="py-2 px-2"><span className={statusPill(l.status)}>{statusLabel(l.status, ar)}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <h4 className="font-bold text-xs mt-3 mb-1">{ar ? 'الدفعات المسجلة' : 'Recorded payouts'}</h4>
                  {settlementDetail.payouts.length === 0 ? (
                    <p className="text-xs text-slate-500">{ar ? 'لم تصل أي دفعة بعد — الحجز يبقى «مستحق من القناة» حتى تُسجَّل الدفعة.' : 'No payout received yet — the booking stays “receivable from the channel” until a payout is recorded.'}</p>
                  ) : (
                    <div className="space-y-1">
                      {settlementDetail.payouts.map((p) => (
                        <div key={p.id} className="flex items-center justify-between text-xs bg-slate-50 dark:bg-slate-800 rounded-lg px-2 py-1.5">
                          <span className="font-bold">{fmtMoney(p.amount, p.currency)} • {p.received_date}</span>
                          <span className="text-slate-500">{ar ? `مرجع ${p.reference}` : `Ref ${p.reference}`} • {p.container_name_ar || ''}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="text-[11px] text-slate-400 mt-3 flex items-center gap-1"><Ban size={12} /> {ar ? 'لا يوجد زر «تحصيل» قبل وصول الدفعة — التحصيل يتم فقط بتسجيل دفعة فعلية بمرجع وتاريخ وحاوية.' : 'There is no “mark as collected” before the payout arrives — collection happens only by recording an actual payout with reference, date and container.'}</p>
                </>
              )}
            </div>
          </div>
        )}

        {tab === 'blocks' && (
          <div className="h-full flex flex-col overflow-hidden">
            <div className="card p-3 flex-1 min-h-0 overflow-y-auto">
              <h2 className="font-bold text-sm text-[#0d2a45] dark:text-white mb-2">{ar ? 'الليالي المحظورة من القنوات' : 'Channel-blocked nights'}</h2>
              {blocks.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">{ar ? 'لا توجد حجوزات محظورة حالياً.' : 'No active channel blocks.'}</p>
              ) : (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-slate-500 border-b border-slate-100 dark:border-slate-800">
                      <th className="text-start py-1.5 px-2">{ar ? 'القناة' : 'Channel'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'الغرفة' : 'Room'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'الليالي' : 'Nights'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'النوع' : 'Kind'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'الحالة' : 'Status'}</th>
                      <th className="text-start py-1.5 px-2">{ar ? 'إجراء' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {blocks.map((b) => (
                      <tr key={b.id} className="border-b border-slate-50 dark:border-slate-800/60">
                        <td className="py-2 px-2 font-bold">{ar ? b.channel_name_ar : b.channel_code}</td>
                        <td className="py-2 px-2">#{b.room_number}</td>
                        <td className="py-2 px-2">{b.start_date} → {b.end_date}</td>
                        <td className="py-2 px-2">{b.kind === 'BLOCK' ? (ar ? 'حظر يدوي' : 'Manual block') : (ar ? 'حجز' : 'Reservation')}{b.indistinguishable ? ` • ${ar ? 'لا يُميَّز' : 'indistinguishable'}` : ''}</td>
                        <td className="py-2 px-2"><span className={statusPill(b.status)}>{statusLabel(b.status, ar)}</span></td>
                        <td className="py-2 px-2">
                          <div className="flex gap-1">
                            <button onClick={() => setBlockModal(b)} className="btn-xs btn-secondary flex items-center gap-1"><Eye size={11} /> {ar ? 'تفاصيل' : 'Details'}</button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <Pager page={blocksPage} pages={blocksPages} onPage={setBlocksPage} />
          </div>
        )}
      </div>

      {/* ── Modals ── */}
      {channelEdit && (
        <Modal title={ar ? `إعدادات ${channelEdit.name_ar}` : `${channelEdit.name_en} settings`} onClose={() => setChannelEdit(null)}>
          <div className="space-y-3 text-sm">
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'نسبة العمولة ٪ (من الإعدادات — ليست ثابتة في الكود)' : 'Commission % (from settings — never hard-coded)'}</span>
              <input type="number" min={0} max={100} step={0.1} value={editRate} onChange={(e) => setEditRate(e.target.value)} className="input w-full mt-1" />
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'نمط التسوية' : 'Settlement mode'}</span>
              <select value={editMode} onChange={(e) => setEditMode(e.target.value as 'MONTHLY' | 'PER_RESERVATION')} className="input w-full mt-1">
                <option value="MONTHLY">{ar ? 'شهرية (بوكينج)' : 'Monthly (Booking.com)'}</option>
                <option value="PER_RESERVATION">{ar ? 'لكل حجز (إير بي إن بي)' : 'Per reservation (Airbnb)'}</option>
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'وضع التحصيل الافتراضي' : 'Default collection mode'}</span>
              <select value={editColl} onChange={(e) => setEditColl(e.target.value as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED')} className="input w-full mt-1">
                <option value="CHANNEL_COLLECTED">{ar ? 'تحصيل القناة (القناة تجمع من الضيف وتدفع شهرياً)' : 'Channel-collected'}</option>
                <option value="PROPERTY_COLLECTED">{ar ? 'دفع في الفندق (pay at property)' : 'Pay at property'}</option>
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'حاوية استلام الدفعات' : 'Payout container'}</span>
              <select value={editContainer} onChange={(e) => setEditContainer(e.target.value)} className="input w-full mt-1">
                <option value="">{ar ? '— بدون تحديد —' : '— none —'}</option>
                {containers.map((c) => <option key={c.id} value={c.id}>{c.name_ar} ({c.currency})</option>)}
              </select>
            </label>
            <div className="flex gap-2 pt-1">
              <button onClick={saveChannel} className="btn-primary flex-1">{ar ? 'حفظ' : 'Save'}</button>
              <button onClick={() => setChannelEdit(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </Modal>
      )}

      {listingModal && (
        <Modal title={ar ? 'إضافة ربط غرفة / سويت بقناة' : 'Add room / suite channel mapping'} onClose={() => setListingModal(false)}>
          <div className="space-y-3 text-sm">
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'القناة' : 'Channel'}</span>
              <select value={newListing.channelId} onChange={(e) => setNewListing({ ...newListing, channelId: e.target.value })} className="input w-full mt-1">
                <option value="">{ar ? 'اختر…' : 'Choose…'}</option>
                {channels.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'الغرفة' : 'Room'}</span>
                <select value={newListing.roomId} onChange={(e) => setNewListing({ ...newListing, roomId: e.target.value, suiteId: '' })} className="input w-full mt-1">
                  <option value="">{ar ? '—' : '—'}</option>
                  {rooms.map((r) => <option key={r.id} value={r.id}>#{r.room_number}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'أو السويت كاملاً' : 'Or whole suite'}</span>
                <select value={newListing.suiteId} onChange={(e) => setNewListing({ ...newListing, suiteId: e.target.value, roomId: '' })} className="input w-full mt-1">
                  <option value="">{ar ? '—' : '—'}</option>
                  {suites.map((s) => <option key={s.id} value={s.id}>{s.name_ar}</option>)}
                </select>
              </label>
            </div>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'رابط تقويم القناة (.ics) — يُلصق من القناة' : 'Channel calendar link (.ics) — pasted from the channel'}</span>
              <input value={newListing.feedUrl} onChange={(e) => setNewListing({ ...newListing, feedUrl: e.target.value })} className="input w-full mt-1" dir="ltr" placeholder="https://…/calendar.ics" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'معرّف القائمة في القناة' : 'Channel listing id'}</span>
                <input value={newListing.externalId} onChange={(e) => setNewListing({ ...newListing, externalId: e.target.value })} className="input w-full mt-1" />
              </label>
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'اسم القائمة' : 'Listing name'}</span>
                <input value={newListing.externalName} onChange={(e) => setNewListing({ ...newListing, externalName: e.target.value })} className="input w-full mt-1" />
              </label>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'بعد الحفظ: انسخ «رابط التصدير» من الجدول والصقه في القناة (بوكينج: مزامنة التقويم — إير بي إن بي: ربط التقويمات). لبوكينج اختر «تواريخ الحجز فقط».' : 'After saving: copy the “Export URL” from the table and paste it into the channel (Booking.com: Sync calendars — Airbnb: Connect calendars). For Booking.com choose “Booked dates only”.'}</p>
            <div className="flex gap-2 pt-1">
              <button onClick={saveListing} disabled={!newListing.channelId || (!newListing.roomId && !newListing.suiteId)} className="btn-primary flex-1 disabled:opacity-40">{ar ? 'حفظ الربط' : 'Save mapping'}</button>
              <button onClick={() => setListingModal(false)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </Modal>
      )}

      {rateModal && (
        <Modal title={ar ? 'سعر قناة لنوع غرفة' : 'Channel rate for a room type'} onClose={() => setRateModal(false)}>
          <div className="space-y-3 text-sm">
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'القناة' : 'Channel'}</span>
              <select value={newRate.channelId} onChange={(e) => setNewRate({ ...newRate, channelId: e.target.value })} className="input w-full mt-1">
                <option value="">{ar ? 'اختر…' : 'Choose…'}</option>
                {channels.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'نوع الغرفة' : 'Room type'}</span>
              <select value={newRate.roomTypeId} onChange={(e) => setNewRate({ ...newRate, roomTypeId: e.target.value })} className="input w-full mt-1">
                <option value="">{ar ? 'اختر…' : 'Choose…'}</option>
                {[...new Map(rooms.map((r) => [r.room_type_id, r.room_type_id])).keys()].map((rt) => <option key={rt} value={rt}>{ar ? `نوع ${rt}` : `Type ${rt}`}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? `سعر الليلة (${cur})` : `Nightly rate (${cur})`}</span>
              <input type="number" min={0} value={newRate.nightlyRate} onChange={(e) => setNewRate({ ...newRate, nightlyRate: e.target.value })} className="input w-full mt-1" />
            </label>
            <div className="flex gap-2 pt-1">
              <button onClick={saveRate} disabled={!newRate.channelId || !newRate.roomTypeId || !newRate.nightlyRate} className="btn-primary flex-1 disabled:opacity-40">{ar ? 'حفظ السعر' : 'Save rate'}</button>
              <button onClick={() => setRateModal(false)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </Modal>
      )}

      {resolveModal && (
        <Modal title={ar ? `حل تعارض — غرفة #${resolveModal.room_number}` : `Resolve conflict — room #${resolveModal.room_number}`} onClose={() => setResolveModal(null)}>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-slate-600 dark:text-slate-300">
              {ar ? `حجز كيلاني ${resolveModal.booking_number} (${resolveModal.check_in_date} → ${resolveModal.check_out_date}) يتداخل مع حظر ${resolveModal.channel_name_ar} (${resolveModal.overlap_start} → ${resolveModal.overlap_end}).` : `Kelany booking ${resolveModal.booking_number} (${resolveModal.check_in_date} → ${resolveModal.check_out_date}) overlaps a ${resolveModal.channel_name_ar} block (${resolveModal.overlap_start} → ${resolveModal.overlap_end}).`}
            </p>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'القرار (يُسجَّل باسمك)' : 'Decision (recorded under your name)'}</span>
              <select value={resolution} onChange={(e) => setResolution(e.target.value as 'KEEP_KELANY' | 'CANCEL_KELANY' | 'MOVED')} className="input w-full mt-1">
                <option value="KEEP_KELANY">{ar ? 'إبقاء حجز كيلاني — يُنقَل ضيف القناة' : 'Keep Kelany stay — channel guest is relocated'}</option>
                <option value="CANCEL_KELANY">{ar ? 'إلغاء حجز كيلاني — بالرسوم العادية' : 'Cancel Kelany stay — normal fee rules'}</option>
                <option value="MOVED">{ar ? 'نقل ضيف كيلاني لغرفة أخرى' : 'Move Kelany guest to another room'}</option>
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'ملاحظة' : 'Note'}</span>
              <input value={resolutionNote} onChange={(e) => setResolutionNote(e.target.value)} className="input w-full mt-1" />
            </label>
            <div className="flex gap-2 pt-1">
              <button onClick={resolveConflict} className="btn-primary flex-1">{ar ? 'تأكيد القرار' : 'Confirm decision'}</button>
              <button onClick={() => setResolveModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </Modal>
      )}

      {blockModal && (
        <Modal title={ar ? `حظر قناة — غرفة #${blockModal.room_number}` : `Channel block — room #${blockModal.room_number}`} onClose={() => setBlockModal(null)}>
          <div className="space-y-3 text-sm">
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2"><div className="text-slate-500">{ar ? 'القناة' : 'Channel'}</div><div className="font-bold">{ar ? blockModal.channel_name_ar : blockModal.channel_code}</div></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2"><div className="text-slate-500">{ar ? 'النوع' : 'Kind'}</div><div className="font-bold">{blockModal.kind}{blockModal.indistinguishable ? (ar ? ' (لا يُميَّز عن إغلاق يدوي)' : ' (indistinguishable)') : ''}</div></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2"><div className="text-slate-500">{ar ? 'الليالي' : 'Nights'}</div><div className="font-bold">{blockModal.start_date} → {blockModal.end_date}</div></div>
              <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-2"><div className="text-slate-500">{ar ? 'الحالة' : 'Status'}</div><div className="font-bold">{statusLabel(blockModal.status, ar)}</div></div>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'التحرير اليدوي للمدير فقط، ويُسجَّل بسبب. الحظر يُحرَّر تلقائياً عندما يختفي الحدث من تقويم القناة.' : 'Manual release is manager-only and logged with a reason. A block is released automatically when its event disappears from the channel calendar.'}</p>
            {(blockModal.status === 'ACTIVE' || blockModal.status === 'CONFLICT') && (
              <>
                <label className="block">
                  <span className="text-xs font-bold text-slate-500">{ar ? 'سبب التحرير اليدوي' : 'Reason for manual release'}</span>
                  <input value={releaseReason} onChange={(e) => setReleaseReason(e.target.value)} className="input w-full mt-1" />
                </label>
                <button onClick={releaseBlock} disabled={releaseReason.trim().length < 3} className="btn-primary w-full disabled:opacity-40">{ar ? 'تحرير الحظر' : 'Release block'}</button>
              </>
            )}
          </div>
        </Modal>
      )}

      {payoutModal && (
        <Modal title={ar ? `تسجيل دفعة — ${payoutModal.channel_code} ${payoutModal.period_month}` : `Record payout — ${payoutModal.channel_code} ${payoutModal.period_month}`} onClose={() => setPayoutModal(null)}>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-slate-600 dark:text-slate-300">
              {ar ? `الصافي المتوقع ${fmtMoney(payoutModal.net_expected, cur)} • وصل ${fmtMoney(payoutModal.received_total, cur)} • المتبقي ${fmtMoney(payoutModal.variance, cur)}. الدفعة تُرحَّل: مدين الحاوية / دائن مستحق القناة — ليست إيراداً جديداً.` : `Net expected ${fmtMoney(payoutModal.net_expected, cur)} • received ${fmtMoney(payoutModal.received_total, cur)} • remaining ${fmtMoney(payoutModal.variance, cur)}. The payout posts: Dr container / Cr channel receivable — never new revenue.`}
            </p>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? `المبلغ (${cur})` : `Amount (${cur})`}</span>
              <input type="number" min={0} step={0.01} value={payoutForm.amount} onChange={(e) => setPayoutForm({ ...payoutForm, amount: e.target.value })} className="input w-full mt-1" />
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'المرجع (إلزامي — مرجع دفعة القناة / التحويل البنكي)' : 'Reference (mandatory — channel payout / bank transfer reference)'}</span>
              <input value={payoutForm.reference} onChange={(e) => setPayoutForm({ ...payoutForm, reference: e.target.value })} className="input w-full mt-1" dir="ltr" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'تاريخ الاستلام' : 'Received date'}</span>
                <input type="date" value={payoutForm.receivedDate} onChange={(e) => setPayoutForm({ ...payoutForm, receivedDate: e.target.value })} className="input w-full mt-1" />
              </label>
              <label className="block">
                <span className="text-xs font-bold text-slate-500">{ar ? 'الحاوية المستلمة' : 'Receiving container'}</span>
                <select value={payoutForm.containerId} onChange={(e) => setPayoutForm({ ...payoutForm, containerId: e.target.value })} className="input w-full mt-1">
                  <option value="">{ar ? 'اختر…' : 'Choose…'}</option>
                  {containers.filter((c) => c.currency === cur).map((c) => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
                </select>
              </label>
            </div>
            <label className="block">
              <span className="text-xs font-bold text-slate-500">{ar ? 'ملاحظة' : 'Note'}</span>
              <input value={payoutForm.note} onChange={(e) => setPayoutForm({ ...payoutForm, note: e.target.value })} className="input w-full mt-1" />
            </label>
            <div className="flex gap-2 pt-1">
              <button onClick={recordPayout} disabled={!payoutForm.amount || !payoutForm.reference.trim() || !payoutForm.containerId} className="btn-primary flex-1 disabled:opacity-40">{ar ? 'تأكيد تسجيل الدفعة' : 'Confirm payout'}</button>
              <button onClick={() => setPayoutModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};
