import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ConciergeBell, Siren, AlarmClockCheck, ClipboardList, QrCode, Copy, MessageCircle,
  Printer, Ban, RefreshCw, CheckCircle2, Play, Inbox, XCircle, Settings2, BedDouble,
  Plus, Pencil, Trash2, ArrowUp, ArrowDown, Power, LayoutGrid
} from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { HelpTip } from '../components/HelpTip';
import {
  departmentLabel, isOpenStatus, statusLabel, statusTone,
  portalServiceIcon, portalServiceColor,
  PORTAL_ICON_OPTIONS, PORTAL_COLOR_OPTIONS, PORTAL_DEPARTMENT_OPTIONS,
  GUEST_PORTAL_HELP_AR, GUEST_PORTAL_HELP_EN,
  type IssuedPortalLink, type PortalGuide, type PortalService, type PortalStay,
  type StaffGuestRequest
} from '../lib/guestPortal';

/**
 * Staff board for the guest services portal (طلبات النزلاء).
 * - guest_portal.view: live request board + counters + filters.
 * - guest_portal.issue: per-stay QR links (issue / WhatsApp / print / revoke).
 * - admin.settings: guide settings (Wi-Fi, buffet times, phone, info)
 *   shown and saved only for managers.
 * - guest_portal.catalog: the dynamic service catalog the guest sees
 *   (add / edit / activate / delete-or-archive / reorder, card form,
 *   no dropdowns). Special kinds (SOS/DND/manager/buffet menu) carry
 *   a «أساسية» badge, keep their department, and cannot be deleted.
 * Guest-typed text renders as text nodes only — never markup.
 */

const EMPTY_GUIDE: PortalGuide = {
  wifiName: '', wifiPassword: '', buffetTimes: '', frontDeskPhone: '', infoAr: '', infoEn: ''
};

interface ServiceForm {
  kind: string;
  nameAr: string; nameEn: string;
  descriptionAr: string; descriptionEn: string;
  icon: string; color: string; department: string;
  isPaid: boolean; price: string;
  needsTime: boolean; needsLocation: boolean; needsNote: boolean;
  maxQuantity: string; isActive: boolean;
}

const EMPTY_SERVICE_FORM: ServiceForm = {
  kind: 'STANDARD', nameAr: '', nameEn: '', descriptionAr: '', descriptionEn: '',
  icon: 'concierge', color: 'amber', department: 'FRONT_DESK',
  isPaid: false, price: '', needsTime: false, needsLocation: false,
  needsNote: false, maxQuantity: '', isActive: true
};

const fmtWhen = (iso: string | null, ar: boolean): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(ar ? 'ar-EG' : 'en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  });
};

const fmtAge = (minutes: number, ar: boolean): string => {
  const m = Math.max(0, Math.round(minutes || 0));
  if (m < 60) return ar ? `منذ ${m} دقيقة` : `${m} min ago`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return ar
    ? `منذ ${h} ساعة${rest ? ` و${rest} دقيقة` : ''}`
    : `${h}h${rest ? ` ${rest}m` : ''} ago`;
};

export const GuestRequestsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  refreshSignal: number;
}> = ({ lang, user, refreshSignal }) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions || []);
  const canView = perms.has('guest_portal.view');
  const canIssue = perms.has('guest_portal.issue');
  const canSettings = perms.has('admin.settings');
  const canCatalog = perms.has('guest_portal.catalog');

  const [requests, setRequests] = useState<StaffGuestRequest[]>([]);
  const [counts, setCounts] = useState({ open: 0, sos: 0, overdue: 0 });
  const [statusFilter, setStatusFilter] = useState<'open' | 'all'>('open');
  const [deptFilter, setDeptFilter] = useState('');
  const [departments, setDepartments] = useState<string[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [stays, setStays] = useState<PortalStay[]>([]);
  const [share, setShare] = useState<IssuedPortalLink | null>(null);
  const [guide, setGuide] = useState<PortalGuide>(EMPTY_GUIDE);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [okMsg, setOkMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const [services, setServices] = useState<PortalService[]>([]);
  const [catLoading, setCatLoading] = useState(false);
  const [catLoadError, setCatLoadError] = useState('');
  const [catBusy, setCatBusy] = useState('');
  const [catFeedback, setCatFeedback] = useState<{ key: string; ok: boolean; text: string } | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<ServiceForm>(EMPTY_SERVICE_FORM);
  const [formError, setFormError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const firstLoad = useRef(true);

  const loadRequests = useCallback(async () => {
    if (!canView) return;
    const qs = new URLSearchParams({ status: statusFilter });
    if (deptFilter) qs.set('department', deptFilter);
    try {
      const r = await apiFetch<{ requests: StaffGuestRequest[]; counts: { open: number; sos: number; overdue: number } }>(
        `/api/guest-portal/requests?${qs.toString()}`
      );
      setRequests(r.requests || []);
      if (r.counts) setCounts(r.counts);
      // Department filter cards come from the unfiltered board, so the
      // server's own department keys are what get sent back as filters.
      if (!deptFilter) {
        setDepartments((prev) => {
          const seen = new Set(prev);
          (r.requests || []).forEach((x) => { if (x.department) seen.add(x.department); });
          return [...seen];
        });
      }
      if (firstLoad.current) setMsg('');
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل طلبات النزلاء' : 'Could not load guest requests'));
    } finally {
      firstLoad.current = false;
    }
  }, [canView, statusFilter, deptFilter, ar]);

  const loadStays = useCallback(async () => {
    if (!canIssue) return;
    try {
      const r = await apiFetch<{ stays: PortalStay[] }>('/api/guest-portal/stays');
      setStays(r.stays || []);
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل الإقامات الحالية' : 'Could not load current stays'));
    }
  }, [canIssue, ar]);

  useEffect(() => { loadRequests(); }, [loadRequests, refreshSignal]);
  useEffect(() => { loadStays(); }, [loadStays, refreshSignal]);
  const loadServices = useCallback(async () => {
    if (!canCatalog) return;
    setCatLoading(true);
    try {
      const r = await apiFetch<{ services: PortalService[] }>('/api/guest-portal/services');
      setServices(r.services || []);
      setCatLoadError('');
    } catch (e) {
      setCatLoadError((e as ApiError).message || (ar ? 'تعذّر تحميل خدمات البوابة' : 'Could not load portal services'));
    } finally {
      setCatLoading(false);
    }
  }, [canCatalog, ar]);

  useEffect(() => { loadServices(); }, [loadServices, refreshSignal]);

  const openAddService = () => {
    setEditingId(null);
    setForm(EMPTY_SERVICE_FORM);
    setFormError('');
    setCatFeedback(null);
    setFormOpen(true);
  };

  const openEditService = (svc: PortalService) => {
    setEditingId(svc.id);
    setForm({
      kind: svc.kind,
      nameAr: svc.nameAr, nameEn: svc.nameEn,
      descriptionAr: svc.descriptionAr, descriptionEn: svc.descriptionEn,
      icon: svc.icon, color: svc.color, department: svc.department,
      isPaid: svc.isPaid, price: svc.isPaid ? String(svc.price) : '',
      needsTime: svc.needsTime, needsLocation: svc.needsLocation, needsNote: svc.needsNote,
      maxQuantity: svc.maxQuantity != null ? String(svc.maxQuantity) : '',
      isActive: svc.isActive
    });
    setFormError('');
    setCatFeedback(null);
    setFormOpen(true);
  };

  const saveService = async () => {
    const special = form.kind !== 'STANDARD';
    if (!form.nameAr.trim()) {
      setFormError(ar ? 'اكتب اسم الخدمة بالعربي الأول — هو ده اللي النزيل بيشوفه' : 'Write the Arabic service name first — that is what the guest sees');
      return;
    }
    const price = Number(form.price);
    if (!special && form.isPaid && (!Number.isFinite(price) || price <= 0)) {
      setFormError(ar ? 'الخدمة المدفوعة لازم سعرها يكون أكبر من صفر' : 'A paid service needs a price above zero');
      return;
    }
    let maxQuantity: number | null = null;
    if (form.maxQuantity.trim() !== '') {
      maxQuantity = Number(form.maxQuantity);
      if (!Number.isInteger(maxQuantity) || maxQuantity < 1 || maxQuantity > 99) {
        setFormError(ar ? 'الحد الأقصى للكمية لازم يكون رقمًا من 1 إلى 99 أو سيبه فاضي' : 'Max quantity must be 1–99, or leave it empty');
        return;
      }
    }
    setCatBusy('save');
    setFormError('');
    try {
      const body = {
        nameAr: form.nameAr.trim(), nameEn: form.nameEn.trim(),
        descriptionAr: form.descriptionAr.trim(), descriptionEn: form.descriptionEn.trim(),
        icon: form.icon, color: form.color, department: form.department,
        isPaid: special ? false : form.isPaid,
        price: !special && form.isPaid ? price : 0,
        needsTime: form.needsTime, needsLocation: form.needsLocation, needsNote: form.needsNote,
        maxQuantity, isActive: form.isActive
      };
      const r = editingId == null
        ? await apiFetch<{ services: PortalService[] }>('/api/guest-portal/services', {
            method: 'POST', body: JSON.stringify(body)
          })
        : await apiFetch<{ services: PortalService[] }>(`/api/guest-portal/services/${editingId}`, {
            method: 'PUT', body: JSON.stringify(body)
          });
      if (r.services) setServices(r.services);
      setFormOpen(false);
      setCatFeedback({
        key: 'catalog', ok: true,
        text: editingId == null
          ? (ar ? `اتضافت خدمة «${body.nameAr}» — النزلاء شايفينها دلوقتي في صفحة الخدمات` : `Service “${body.nameAr}” added — guests see it now`)
          : (ar ? `اتحفظت تعديلات «${body.nameAr}» — النزلاء شايفينها دلوقتي` : `Changes to “${body.nameAr}” saved — guests see them now`)
      });
    } catch (e) {
      setFormError((e as ApiError).message || (ar ? 'تعذّر حفظ الخدمة — حاول تاني' : 'Could not save the service — retry'));
    } finally {
      setCatBusy('');
    }
  };

  const toggleServiceActive = async (svc: PortalService) => {
    const key = `svc-${svc.id}`;
    setCatBusy(`toggle-${svc.id}`);
    setCatFeedback(null);
    try {
      const r = await apiFetch<{ services: PortalService[] }>(`/api/guest-portal/services/${svc.id}`, {
        method: 'PUT', body: JSON.stringify({ isActive: !svc.isActive })
      });
      if (r.services) setServices(r.services);
      setCatFeedback({
        key, ok: true,
        text: svc.isActive
          ? (ar ? `اتوقفت خدمة «${svc.nameAr}» — مش هتظهر للنزيل` : `“${svc.nameAr}” deactivated — guests no longer see it`)
          : (ar ? `اتفعّلت خدمة «${svc.nameAr}» — النزلاء شايفينها دلوقتي` : `“${svc.nameAr}” activated — guests see it now`)
      });
    } catch (e) {
      setCatFeedback({
        key, ok: false,
        text: (e as ApiError).message || (ar ? 'تعذّر تغيير حالة الخدمة — حاول تاني' : 'Could not change the service state — retry')
      });
    } finally {
      setCatBusy('');
    }
  };

  const deleteService = async (svc: PortalService) => {
    setCatBusy(`delete-${svc.id}`);
    setCatFeedback(null);
    try {
      const r = await apiFetch<{ deleted: boolean; archived: boolean; services: PortalService[] }>(
        `/api/guest-portal/services/${svc.id}`, { method: 'DELETE' });
      if (r.services) setServices(r.services);
      setConfirmDeleteId(null);
      setCatFeedback({
        key: 'catalog', ok: true,
        text: r.archived
          ? (ar
              ? `خدمة «${svc.nameAr}» لها طلبات سابقة فاتأرشفت بدل ما تتحذف — مش هتظهر للنزيل وطلباتها القديمة محفوظة، وتقدر تفعّلها تاني في أي وقت`
              : `“${svc.nameAr}” has past requests, so it was archived instead of deleted — hidden from guests, old requests kept, and you can reactivate it any time`)
          : (ar ? `اتحذفت خدمة «${svc.nameAr}» نهائيًا` : `“${svc.nameAr}” deleted for good`)
      });
    } catch (e) {
      setCatFeedback({
        key: `svc-${svc.id}`, ok: false,
        text: (e as ApiError).message || (ar ? 'تعذّر حذف الخدمة — حاول تاني' : 'Could not delete the service — retry')
      });
    } finally {
      setCatBusy('');
    }
  };

  const moveService = async (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= services.length || catBusy === 'order') return;
    const svc = services[index];
    const previous = services;
    const next = [...services];
    [next[index], next[target]] = [next[target], next[index]];
    setServices(next);
    setCatBusy('order');
    setCatFeedback(null);
    try {
      const r = await apiFetch<{ services: PortalService[] }>('/api/guest-portal/services/order', {
        method: 'PUT', body: JSON.stringify({ ids: next.map((x) => x.id) })
      });
      if (r.services) setServices(r.services);
      setCatFeedback({
        key: `svc-${svc.id}`, ok: true,
        text: ar
          ? `اتنقلت «${svc.nameAr}» ${dir < 0 ? 'فوق' : 'تحت'} واتحفظ الترتيب — النزيل شايفه كده دلوقتي`
          : `“${svc.nameAr}” moved ${dir < 0 ? 'up' : 'down'} and the order is saved`
      });
    } catch (e) {
      setServices(previous);
      setCatFeedback({
        key: `svc-${svc.id}`, ok: false,
        text: (e as ApiError).message || (ar ? 'تعذّر حفظ الترتيب — رجع زي ما كان، حاول تاني' : 'Could not save the order — reverted, retry')
      });
    } finally {
      setCatBusy('');
    }
  };


  // Light polling: a guest SOS must surface even without a live event.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') loadRequests();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [loadRequests]);

  const setStatus = async (id: number, status: 'RECEIVED' | 'IN_PROGRESS' | 'DONE' | 'REJECTED') => {
    setBusy(`status-${id}`);
    setMsg('');
    setOkMsg('');
    try {
      const note = (notes[id] || '').trim();
      await apiFetch(`/api/guest-portal/requests/${id}/status`, {
        method: 'POST',
        body: JSON.stringify(note ? { status, note } : { status })
      });
      setNotes((n) => ({ ...n, [id]: '' }));
      setOkMsg(ar ? 'اتحدّثت حالة الطلب — النزيل شايفها على موبايله' : 'Request updated — the guest sees it on their phone');
      loadRequests();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحديث حالة الطلب' : 'Could not update the request'));
    } finally {
      setBusy('');
    }
  };

  const issueLink = async (stayId: number) => {
    setBusy(`issue-${stayId}`);
    setMsg('');
    setOkMsg('');
    setCopied(false);
    try {
      const r = await apiFetch<IssuedPortalLink>('/api/guest-portal/tokens', {
        method: 'POST',
        body: JSON.stringify({ stayId, origin: window.location.origin })
      });
      setShare(r);
      loadStays();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر توليد رابط الخدمات' : 'Could not issue the services link'));
    } finally {
      setBusy('');
    }
  };

  const revokeLink = async (stayId: number) => {
    setBusy(`revoke-${stayId}`);
    setMsg('');
    setOkMsg('');
    try {
      await apiFetch(`/api/guest-portal/tokens/${stayId}/revoke`, { method: 'POST', body: '{}' });
      setShare(null);
      setOkMsg(ar ? 'اتلغى رابط الخدمات — الـ QR القديم مش هيشتغل' : 'Services link revoked — the old QR no longer works');
      loadStays();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر إلغاء الرابط' : 'Could not revoke the link'));
    } finally {
      setBusy('');
    }
  };

  const copyLink = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.link);
      setCopied(true);
    } catch {
      setMsg(ar ? 'تعذّر النسخ التلقائي — انسخ الرابط يدويًا من الخانة' : 'Auto-copy failed — copy the link manually');
    }
  };

  const printQr = () => {
    if (!share) return;
    const w = window.open('', '_blank', 'width=480,height=640');
    if (!w) {
      setMsg(ar ? 'المتصفح منع نافذة الطباعة — اسمح بالنوافذ المنبثقة وحاول تاني' : 'Popup blocked — allow popups and retry printing');
      return;
    }
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    w.document.write(
      `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>خدمات النزيل — غرفة ${esc(share.roomNumber)}</title>` +
      `<style>body{font-family:sans-serif;text-align:center;padding:24px}img{width:320px;height:320px}h1{font-size:22px}p{font-size:14px;word-break:break-all}</style></head><body>` +
      `<h1>خدمات النزيل — غرفة ${esc(share.roomNumber)}</h1>` +
      `<p>امسح الرمز لطلب أي خدمة من موبايلك<br>Scan for guest services</p>` +
      `<img src="${esc(share.qrDataUrl)}" alt="QR"><p dir="ltr">${esc(share.link)}</p>` +
      `<script>window.onload=function(){window.print()}<\/script></body></html>`
    );
    w.document.close();
  };

  const openGuide = async () => {
    setGuideOpen(true);
    setMsg('');
    try {
      const r = await apiFetch<{ settings: PortalGuide }>('/api/guest-portal/guide-settings');
      setGuide({ ...EMPTY_GUIDE, ...(r.settings || {}) });
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل إعدادات الدليل' : 'Could not load guide settings'));
    }
  };

  const saveGuide = async () => {
    setBusy('guide');
    setMsg('');
    setOkMsg('');
    try {
      const r = await apiFetch<{ settings: PortalGuide }>('/api/guest-portal/guide-settings', {
        method: 'PUT',
        body: JSON.stringify(guide)
      });
      if (r.settings) setGuide({ ...EMPTY_GUIDE, ...r.settings });
      setOkMsg(ar ? 'اتحفظت إعدادات الدليل — النزلاء شايفينها دلوقتي' : 'Guide settings saved — guests see them now');
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر حفظ إعدادات الدليل' : 'Could not save guide settings'));
    } finally {
      setBusy('');
    }
  };

  const filterCard = (active: boolean) =>
    `px-3 py-2 rounded-xl border-2 text-sm font-extrabold transition ${
      active
        ? 'border-[#0d2a45] bg-[#0d2a45] text-white'
        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
    }`;
  const inputCls = 'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent p-2.5 text-sm';

  const actionBtn = (tone: string) =>
    `flex items-center gap-1 px-3 py-2 rounded-lg text-sm font-extrabold disabled:opacity-50 ${tone}`;

  const catFeedbackLine = (key: string) =>
    catFeedback && catFeedback.key === key ? (
      <div
        role="status"
        className={`mt-2 flex items-start gap-1.5 rounded-lg p-2.5 text-sm font-bold ${
          catFeedback.ok
            ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
            : 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
        }`}
      >
        {catFeedback.ok ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" /> : <XCircle className="w-4 h-4 mt-0.5 shrink-0" />}
        <span>{catFeedback.text}</span>
      </div>
    ) : null;

  const pickCard = (active: boolean) =>
    `px-3 py-2.5 rounded-xl border-2 text-sm font-extrabold transition flex items-center justify-center gap-1.5 ${
      active
        ? 'border-[#0d2a45] bg-[#0d2a45] text-white'
        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
    }`;

  /** Switch card for the form's boolean fields — no dropdowns, no checkboxes. */
  const toggleCard = (label: string, hint: string, value: boolean, onToggle: () => void) => (
    <button
      type="button" aria-pressed={value} onClick={onToggle}
      className={`flex items-center gap-2 rounded-xl border-2 p-3 text-start transition ${
        value
          ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/50'
          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
      }`}
    >
      <span className={`flex w-11 h-6 shrink-0 items-center rounded-full p-0.5 transition ${value ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-700'}`}>
        <span className={`w-5 h-5 rounded-full bg-white shadow transition-all ${value ? 'ms-auto' : ''}`} />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-extrabold">{label}</span>
        <span className="block text-xs text-slate-500">{hint}</span>
      </span>
    </button>
  );

  return (
    <div className="h-full flex flex-col gap-3 overflow-y-auto p-1">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <h1 className="text-lg font-extrabold flex items-center gap-2">
          <ConciergeBell className="w-5 h-5 text-amber-600" />
          {ar ? 'طلبات النزلاء' : 'Guest Requests'}
        </h1>
        <HelpTip text={ar ? GUEST_PORTAL_HELP_AR : GUEST_PORTAL_HELP_EN} label={ar ? 'شرح: طلبات النزلاء' : 'About guest requests'} />
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => { loadRequests(); loadStays(); loadServices(); }}
          className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1"
        >
          <RefreshCw className="w-4 h-4" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
        {canSettings && (
          <button type="button" onClick={() => (guideOpen ? setGuideOpen(false) : openGuide())} className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1">
            <Settings2 className="w-4 h-4" /> {ar ? 'إعدادات الدليل' : 'Guide settings'}
          </button>
        )}
      </div>

      {msg && <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-sm font-bold shrink-0">{msg}</div>}
      {okMsg && <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-sm font-bold shrink-0">{okMsg}</div>}

      {!canView && !canIssue && !canCatalog && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-300 text-sm font-bold">
          {ar ? 'معندكش صلاحية بوابة خدمات النزيل — اطلبها من المدير.' : 'You do not have guest-portal permission — ask your manager.'}
        </div>
      )}

      {/* Guide settings — managers only (admin.settings) */}
      {canSettings && guideOpen && (
        <section className="rounded-2xl border bg-white dark:bg-slate-900 p-3 shrink-0">
          <h2 className="font-extrabold mb-1">{ar ? 'دليل الإقامة اللي بيشوفه النزيل' : 'Stay guide guests see'}</h2>
          <p className="text-xs text-slate-500 mb-3">
            {ar ? 'سيب أي خانة فاضية وهتختفي من صفحة النزيل.' : 'Leave a field empty and it disappears from the guest page.'}
          </p>
          <div className="grid sm:grid-cols-2 gap-2">
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'اسم شبكة الواي فاي' : 'Wi-Fi network name'}</span>
              <input value={guide.wifiName} onChange={(e) => setGuide({ ...guide, wifiName: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'كلمة سر الواي فاي' : 'Wi-Fi password'}</span>
              <input value={guide.wifiPassword} onChange={(e) => setGuide({ ...guide, wifiPassword: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'تليفون الاستقبال' : 'Front-desk phone'}</span>
              <input value={guide.frontDeskPhone} onChange={(e) => setGuide({ ...guide, frontDeskPhone: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'مواعيد البوفيه' : 'Buffet times'}</span>
              <input value={guide.buffetTimes} onChange={(e) => setGuide({ ...guide, buffetTimes: e.target.value })} className={inputCls} placeholder={ar ? 'فطار 7–10، عشا 7–10' : 'Breakfast 7–10, dinner 7–10'} />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'معلومات إضافية (عربي)' : 'Extra info (Arabic)'}</span>
              <textarea value={guide.infoAr} onChange={(e) => setGuide({ ...guide, infoAr: e.target.value })} rows={3} className={inputCls} />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'معلومات إضافية (إنجليزي)' : 'Extra info (English)'}</span>
              <textarea value={guide.infoEn} onChange={(e) => setGuide({ ...guide, infoEn: e.target.value })} rows={3} className={inputCls} dir="ltr" />
            </label>
          </div>
          <button
            type="button" disabled={busy === 'guide'} onClick={saveGuide}
            className="mt-3 px-5 py-2.5 rounded-xl bg-[#0d2a45] hover:bg-[#123a5e] disabled:opacity-50 text-white font-extrabold"
          >
            {busy === 'guide' ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : ar ? 'حفظ الدليل' : 'Save guide'}
          </button>
        </section>
      )}

      {canView && (
        <>
          {/* Counters */}
          <div className="grid grid-cols-3 gap-2 shrink-0">
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
              <ClipboardList className="w-5 h-5 mx-auto text-amber-600" />
              <div className="text-2xl font-black">{counts.open}</div>
              <div className="text-xs font-bold text-slate-500">{ar ? 'طلبات مفتوحة' : 'Open requests'}</div>
            </div>
            <div className={`rounded-xl border p-3 text-center ${counts.sos > 0 ? 'bg-rose-600 text-white border-rose-600' : 'bg-white dark:bg-slate-900'}`}>
              <Siren className={`w-5 h-5 mx-auto ${counts.sos > 0 ? 'text-white' : 'text-rose-600'}`} />
              <div className="text-2xl font-black">{counts.sos}</div>
              <div className={`text-xs font-bold ${counts.sos > 0 ? 'text-rose-100' : 'text-slate-500'}`}>SOS</div>
            </div>
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
              <AlarmClockCheck className="w-5 h-5 mx-auto text-orange-600" />
              <div className="text-2xl font-black">{counts.overdue}</div>
              <div className="text-xs font-bold text-slate-500">{ar ? 'متأخرة' : 'Overdue'}</div>
            </div>
          </div>

          {/* Filters — cards, no dropdowns */}
          <div className="flex flex-wrap gap-2 shrink-0">
            <button type="button" onClick={() => setStatusFilter('open')} className={filterCard(statusFilter === 'open')}>
              {ar ? 'المفتوحة' : 'Open'}
            </button>
            <button type="button" onClick={() => setStatusFilter('all')} className={filterCard(statusFilter === 'all')}>
              {ar ? 'الكل' : 'All'}
            </button>
            <span className="w-px bg-slate-300 dark:bg-slate-700 mx-1" aria-hidden="true" />
            <button type="button" onClick={() => setDeptFilter('')} className={filterCard(deptFilter === '')}>
              {ar ? 'كل الأقسام' : 'All departments'}
            </button>
            {departments.map((d) => (
              <button key={d} type="button" onClick={() => setDeptFilter(d)} className={filterCard(deptFilter === d)}>
                {departmentLabel(d, ar)}
              </button>
            ))}
          </div>

          {/* Requests */}
          {requests.length === 0 ? (
            <div className="p-4 rounded-xl border bg-white dark:bg-slate-900 text-sm font-bold text-slate-500 text-center">
              {statusFilter === 'open'
                ? ar ? 'مفيش طلبات مفتوحة — كله تمام.' : 'No open requests — all clear.'
                : ar ? 'مفيش طلبات لسه.' : 'No requests yet.'}
            </div>
          ) : (
            <div className="space-y-2">
              {requests.map((r) => {
                const open = isOpenStatus(r.status);
                const sos = r.type === 'SOS';
                return (
                  <article
                    key={r.id}
                    className={`rounded-2xl border-2 bg-white dark:bg-slate-900 p-3 ${
                      sos && open ? 'border-rose-500' : r.overdue && open ? 'border-orange-400' : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white font-black text-sm">
                        {ar ? `غرفة ${r.roomNumber}` : `Room ${r.roomNumber}`}
                      </span>
                      <span className="font-bold text-sm">{r.guestName}</span>
                      <span className={`font-extrabold ${sos ? 'text-rose-600' : ''}`}>
                        {sos && <Siren className="w-4 h-4 inline-block me-1 -mt-0.5" />}
                        {r.titleAr}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-bold">
                        {departmentLabel(r.department, ar)}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full text-xs font-extrabold ${statusTone(r.status)}`}>
                        {statusLabel(r.status, ar)}
                      </span>
                      {r.overdue && open && (
                        <span className="px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300 text-xs font-extrabold">
                          {ar ? 'متأخر' : 'Overdue'}
                        </span>
                      )}
                      <span className="flex-1" />
                      <span className="text-xs font-bold text-slate-500" title={fmtWhen(r.createdAt, ar)}>
                        {fmtAge(r.ageMinutes, ar)}
                      </span>
                    </div>
                    {r.scheduledAt && (
                      <div className="text-sm font-bold mt-1.5">
                        {ar ? 'الميعاد المطلوب' : 'Requested time'}: {fmtWhen(r.scheduledAt, ar)}
                      </div>
                    )}
                    {r.details && <p className="text-sm text-slate-700 dark:text-slate-200 mt-1 whitespace-pre-line">{r.details}</p>}
                    {r.amount != null && Number(r.amount) > 0 && (
                      <div className="text-sm font-extrabold mt-1">
                        {ar ? 'على حساب الغرفة' : 'On room account'}: {Number(r.amount).toLocaleString(ar ? 'ar-EG' : 'en-US')}
                      </div>
                    )}
                    {open && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <input
                          value={notes[r.id] || ''}
                          onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value.slice(0, 300) }))}
                          placeholder={ar ? 'ملحوظة للنزيل (اختياري)…' : 'Note to guest (optional)…'}
                          className="flex-1 min-w-[180px] rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-2 text-sm"
                        />
                        {(r.status === 'NEW' || r.status === 'PENDING') && (
                          <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'RECEIVED')}
                            className={actionBtn('bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200')}>
                            <Inbox className="w-4 h-4" /> {ar ? 'استلام' : 'Receive'}
                          </button>
                        )}
                        {r.status !== 'IN_PROGRESS' && (
                          <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'IN_PROGRESS')}
                            className={actionBtn('bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200')}>
                            <Play className="w-4 h-4" /> {ar ? 'بدء التنفيذ' : 'Start'}
                          </button>
                        )}
                        <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'DONE')}
                          className={actionBtn('bg-emerald-600 text-white hover:bg-emerald-700')}>
                          <CheckCircle2 className="w-4 h-4" /> {ar ? 'إتمام' : 'Done'}
                        </button>
                        <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'REJECTED')}
                          className={actionBtn('bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300 border border-rose-200 dark:border-rose-800')}>
                          <XCircle className="w-4 h-4" /> {ar ? 'رفض' : 'Decline'}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Current stays → QR issuing */}
      {canIssue && (
        <section className="rounded-2xl border bg-white dark:bg-slate-900 p-3 shrink-0">
          <h2 className="font-extrabold flex items-center gap-2 mb-1">
            <QrCode className="w-5 h-5 text-amber-600" />
            {ar ? 'الإقامات الحالية — رابط خدمات لكل نزيل' : 'Current stays — a services link per guest'}
          </h2>
          <p className="text-xs text-slate-500 mb-3">
            {ar
              ? 'ولّد الرابط وابعه واتساب للنزيل أو اطبع الـ QR وحطه في الغرفة. توليد رابط جديد بيلغي القديم.'
              : 'Issue the link and WhatsApp it to the guest, or print the QR for the room. Issuing a new link cancels the old one.'}
          </p>

          {share && (
            <div className="mb-3 rounded-2xl border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/40 p-3 flex flex-col sm:flex-row items-center gap-3">
              <img src={share.qrDataUrl} alt={ar ? 'رمز QR لخدمات النزيل' : 'Guest services QR'} className="w-40 h-40 rounded-xl bg-white p-1" />
              <div className="flex-1 w-full space-y-2">
                <div className="font-extrabold">
                  {ar ? `غرفة ${share.roomNumber}` : `Room ${share.roomNumber}`} — {share.guestName}
                </div>
                <input readOnly value={share.link} dir="ltr" onFocus={(e) => e.target.select()} className={inputCls} />
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={copyLink} className={actionBtn('bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600')}>
                    <Copy className="w-4 h-4" /> {copied ? (ar ? 'اتنسخ ✓' : 'Copied ✓') : ar ? 'نسخ الرابط' : 'Copy link'}
                  </button>
                  {share.whatsappUrl && (
                    <a href={share.whatsappUrl} target="_blank" rel="noreferrer" className={actionBtn('bg-emerald-600 text-white hover:bg-emerald-700')}>
                      <MessageCircle className="w-4 h-4" /> {ar ? 'ابعت واتساب' : 'Send WhatsApp'}
                    </a>
                  )}
                  <button type="button" onClick={printQr} className={actionBtn('bg-[#0d2a45] text-white hover:bg-[#123a5e]')}>
                    <Printer className="w-4 h-4" /> {ar ? 'طباعة QR' : 'Print QR'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {stays.length === 0 ? (
            <p className="text-sm font-bold text-slate-500">{ar ? 'مفيش إقامات حالية.' : 'No current stays.'}</p>
          ) : (
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {stays.map((s) => (
                <div key={s.stayId} className="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                  <div className="flex items-center gap-2">
                    <BedDouble className="w-5 h-5 text-sky-600 shrink-0" />
                    <span className="font-black">{ar ? `غرفة ${s.roomNumber}` : `Room ${s.roomNumber}`}</span>
                    {s.hasToken && (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 text-xs font-extrabold">
                        {ar ? 'الرابط شغّال' : 'Link active'}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold mt-1 truncate">{s.guestName}</div>
                  <div className="text-xs text-slate-500">
                    {ar ? 'المغادرة' : 'Check-out'}: {s.checkOutDate}
                  </div>
                  <div className="flex flex-wrap gap-2 mt-2.5">
                    <button
                      type="button" disabled={busy === `issue-${s.stayId}`} onClick={() => issueLink(s.stayId)}
                      className={actionBtn('bg-amber-500 text-slate-950 hover:bg-amber-600')}
                    >
                      <QrCode className="w-4 h-4" />
                      {busy === `issue-${s.stayId}`
                        ? ar ? 'جارٍ التوليد…' : 'Issuing…'
                        : s.hasToken ? (ar ? 'رابط جديد' : 'New link') : ar ? 'توليد QR' : 'Issue QR'}
                    </button>
                    {s.hasToken && (
                      <button
                        type="button" disabled={busy === `revoke-${s.stayId}`} onClick={() => revokeLink(s.stayId)}
                        className={actionBtn('bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300 border border-rose-200 dark:border-rose-800')}
                      >
                        <Ban className="w-4 h-4" />
                        {busy === `revoke-${s.stayId}` ? (ar ? 'جارٍ الإلغاء…' : 'Revoking…') : ar ? 'إلغاء الرابط' : 'Revoke'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {/* Service catalog — manager only (guest_portal.catalog) */}
      {canCatalog && (
        <section className="rounded-2xl border bg-white dark:bg-slate-900 p-3 shrink-0">
          <div className="flex flex-wrap items-center gap-2 mb-1">
            <h2 className="font-extrabold flex items-center gap-2">
              <LayoutGrid className="w-5 h-5 text-amber-600" />
              {ar ? 'خدمات البوابة' : 'Portal Services'}
            </h2>
            <span className="flex-1" />
            <button
              type="button" onClick={openAddService}
              className="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 text-sm font-extrabold flex items-center gap-1"
            >
              <Plus className="w-4 h-4" /> {ar ? 'إضافة خدمة' : 'Add service'}
            </button>
          </div>
          <p className="text-xs text-slate-500 mb-2">
            {ar
              ? 'دي الخدمات اللي النزيل بيشوفها كروت في صفحة QR، بنفس الترتيب ده. ضيف وعدّل ووقّف ورتّب بالأسهم — أي تغيير بيظهر للنزيل على طول. الخدمة المدفوعة بتتضاف على حساب الغرفة.'
              : 'These are the service cards guests see on the QR page, in this order. Add, edit, deactivate and reorder with the arrows — changes reach guests immediately. Paid services go on the room account.'}
          </p>
          {catFeedbackLine('catalog')}

          {catLoadError && (
            <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-rose-50 dark:bg-rose-950 p-2.5 text-sm font-bold text-rose-700 dark:text-rose-300">
              <span className="flex-1">{catLoadError}</span>
              <button type="button" onClick={loadServices} className="px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 font-extrabold">
                {ar ? 'حاول تاني' : 'Retry'}
              </button>
            </div>
          )}

          {/* Add / edit form — cards everywhere, no dropdowns */}
          {formOpen && (
            <div className="mb-3 rounded-2xl border-2 border-amber-400 bg-amber-50/50 dark:bg-amber-950/20 p-3 space-y-3">
              <h3 className="font-extrabold flex items-center gap-2 flex-wrap">
                {editingId == null
                  ? ar ? 'خدمة جديدة' : 'New service'
                  : ar ? `تعديل «${form.nameAr}»` : `Edit “${form.nameAr}”`}
                {form.kind !== 'STANDARD' && (
                  <span className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300 text-xs font-extrabold">
                    {ar ? 'أساسية' : 'Built-in'}
                  </span>
                )}
              </h3>
              {form.kind !== 'STANDARD' && (
                <p className="text-xs font-bold text-slate-500">
                  {ar
                    ? 'دي خدمة أساسية: تقدر تغيّر اسمها ووصفها وأيقونتها ولونها وتوقفها، لكن قسمها ثابت ومش بتتحذف.'
                    : 'Built-in service: rename, re-describe, re-icon, recolor or deactivate it — its department is fixed and it cannot be deleted.'}
                </p>
              )}

              <div className="grid sm:grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-xs font-bold">{ar ? 'اسم الخدمة (عربي) *' : 'Service name (Arabic) *'}</span>
                  <input
                    value={form.nameAr} maxLength={80}
                    onChange={(e) => setForm({ ...form, nameAr: e.target.value })}
                    placeholder={ar ? 'مثال: غسيل وكي' : 'e.g. Laundry'}
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-bold">{ar ? 'الاسم بالإنجليزي (اختياري)' : 'English name (optional)'}</span>
                  <input
                    value={form.nameEn} maxLength={80} dir="ltr"
                    onChange={(e) => setForm({ ...form, nameEn: e.target.value })}
                    placeholder="Laundry"
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-bold">{ar ? 'وصف قصير يظهر تحت الاسم (اختياري)' : 'Short description under the name (optional)'}</span>
                  <input
                    value={form.descriptionAr} maxLength={300}
                    onChange={(e) => setForm({ ...form, descriptionAr: e.target.value })}
                    placeholder={ar ? 'مثال: بنرجعها لك في نفس اليوم' : 'e.g. Back the same day'}
                    className={inputCls}
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-bold">{ar ? 'الوصف بالإنجليزي (اختياري)' : 'English description (optional)'}</span>
                  <input
                    value={form.descriptionEn} maxLength={300} dir="ltr"
                    onChange={(e) => setForm({ ...form, descriptionEn: e.target.value })}
                    className={inputCls}
                  />
                </label>
              </div>

              <div>
                <div className="text-xs font-bold mb-1.5">{ar ? 'الأيقونة' : 'Icon'}</div>
                <div className="grid grid-cols-6 sm:grid-cols-8 lg:grid-cols-12 gap-1.5">
                  {PORTAL_ICON_OPTIONS.map((o) => (
                    <button
                      key={o.key} type="button" aria-pressed={form.icon === o.key}
                      onClick={() => setForm({ ...form, icon: o.key })}
                      className={`flex flex-col items-center gap-0.5 rounded-xl border-2 px-1 py-2 transition ${
                        form.icon === o.key
                          ? 'border-[#0d2a45] bg-[#0d2a45] text-white'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
                      }`}
                    >
                      <o.Icon className="w-5 h-5" />
                      <span className="text-[10px] font-bold leading-tight">{ar ? o.labelAr : o.labelEn}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="text-xs font-bold mb-1.5">{ar ? 'اللون' : 'Color'}</div>
                <div className="flex flex-wrap gap-1.5">
                  {PORTAL_COLOR_OPTIONS.map((o) => (
                    <button
                      key={o.key} type="button" aria-pressed={form.color === o.key}
                      onClick={() => setForm({ ...form, color: o.key })}
                      className={`flex items-center gap-1.5 rounded-xl border-2 px-2.5 py-2 text-sm font-extrabold transition ${
                        form.color === o.key
                          ? `${o.border} ${o.softBg}`
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
                      }`}
                    >
                      <span className={`w-4 h-4 rounded-full ${o.swatch}`} />
                      {ar ? o.labelAr : o.labelEn}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="text-xs font-bold mb-1.5">
                  {ar ? 'القسم اللي بيستلم الطلب' : 'Department that receives the request'}
                  {form.kind !== 'STANDARD' && (
                    <span className="text-slate-500 font-semibold">
                      {' '}— {ar ? 'ثابت للخدمات الأساسية' : 'fixed for built-in services'}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PORTAL_DEPARTMENT_OPTIONS.map((o) => {
                    const fixed = form.kind !== 'STANDARD';
                    return (
                      <button
                        key={o.key} type="button" aria-pressed={form.department === o.key}
                        disabled={fixed && form.department !== o.key}
                        onClick={() => setForm({ ...form, department: o.key })}
                        className={`${pickCard(form.department === o.key)} disabled:opacity-40`}
                      >
                        {ar ? o.labelAr : o.labelEn}
                      </button>
                    );
                  })}
                </div>
              </div>

              {form.kind === 'STANDARD' && (
                <>
                  <div>
                    <div className="text-xs font-bold mb-1.5">{ar ? 'السعر' : 'Price'}</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" aria-pressed={!form.isPaid}
                        onClick={() => setForm({ ...form, isPaid: false })} className={pickCard(!form.isPaid)}>
                        {ar ? 'مجانية' : 'Free'}
                      </button>
                      <button type="button" aria-pressed={form.isPaid}
                        onClick={() => setForm({ ...form, isPaid: true })} className={pickCard(form.isPaid)}>
                        {ar ? 'مدفوعة — على حساب الغرفة' : 'Paid — room account'}
                      </button>
                      {form.isPaid && (
                        <label className="flex items-center gap-1.5">
                          <input
                            type="number" min="0" step="any" inputMode="decimal"
                            value={form.price}
                            onChange={(e) => setForm({ ...form, price: e.target.value })}
                            placeholder="0"
                            className="w-32 rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent p-2.5 text-sm font-extrabold"
                          />
                          <span className="text-xs font-bold text-slate-500">
                            {ar ? 'بعملة الفندق الأساسية' : 'in the hotel base currency'}
                          </span>
                        </label>
                      )}
                    </div>
                  </div>

                  <div className="grid sm:grid-cols-3 gap-2">
                    {toggleCard(
                      ar ? 'يحتاج وقت' : 'Needs a time',
                      ar ? 'النزيل يختار ميعاد التنفيذ' : 'Guest picks when',
                      form.needsTime, () => setForm({ ...form, needsTime: !form.needsTime }))}
                    {toggleCard(
                      ar ? 'يحتاج مكان' : 'Needs a location',
                      ar ? 'النزيل يكتب المكان (وجهة التاكسي مثلًا)' : 'Guest writes where (e.g. taxi destination)',
                      form.needsLocation, () => setForm({ ...form, needsLocation: !form.needsLocation }))}
                    {toggleCard(
                      ar ? 'يحتاج ملحوظة' : 'Needs a note',
                      ar ? 'النزيل يكتب تفاصيل الطلب' : 'Guest writes the details',
                      form.needsNote, () => setForm({ ...form, needsNote: !form.needsNote }))}
                  </div>

                  <label className="block max-w-xs">
                    <span className="text-xs font-bold">
                      {ar ? 'الحد الأقصى للكمية (اختياري)' : 'Max quantity (optional)'}
                    </span>
                    <input
                      type="number" min="1" max="99" step="1" inputMode="numeric"
                      value={form.maxQuantity}
                      onChange={(e) => setForm({ ...form, maxQuantity: e.target.value })}
                      placeholder={ar ? 'سيبه فاضي = من غير كمية' : 'Empty = no quantity'}
                      className={inputCls}
                    />
                    <span className="text-xs text-slate-500">
                      {ar ? 'لو كتبت رقم أكبر من 1 النزيل هيختار الكمية لحد الرقم ده.' : 'Above 1, the guest picks a quantity up to it.'}
                    </span>
                  </label>
                </>
              )}

              <div className="grid sm:grid-cols-3 gap-2">
                {toggleCard(
                  ar ? 'مفعّلة' : 'Active',
                  ar ? 'ظاهرة للنزيل في صفحة الخدمات' : 'Visible to guests',
                  form.isActive, () => setForm({ ...form, isActive: !form.isActive }))}
              </div>

              {formError && (
                <div role="status" className="flex items-start gap-1.5 rounded-lg bg-rose-50 dark:bg-rose-950 p-2.5 text-sm font-bold text-rose-700 dark:text-rose-300">
                  <XCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button" disabled={catBusy === 'save'} onClick={saveService}
                  className="px-5 py-2.5 rounded-xl bg-[#0d2a45] hover:bg-[#123a5e] disabled:opacity-50 text-white font-extrabold"
                >
                  {catBusy === 'save'
                    ? ar ? 'جارٍ الحفظ…' : 'Saving…'
                    : editingId == null
                      ? ar ? 'ضيف الخدمة' : 'Add service'
                      : ar ? 'احفظ التعديلات' : 'Save changes'}
                </button>
                <button
                  type="button" disabled={catBusy === 'save'}
                  onClick={() => { setFormOpen(false); setFormError(''); }}
                  className="px-5 py-2.5 rounded-xl border-2 border-slate-300 dark:border-slate-600 font-extrabold disabled:opacity-50"
                >
                  {ar ? 'إلغاء' : 'Cancel'}
                </button>
              </div>
            </div>
          )}

          {/* Catalog list, in guest-visible order */}
          {catLoading && services.length === 0 ? (
            <p className="text-sm font-bold text-slate-500">{ar ? 'جارٍ تحميل خدمات البوابة…' : 'Loading portal services…'}</p>
          ) : services.length === 0 ? (
            <p className="text-sm font-bold text-slate-500">
              {ar ? 'مفيش خدمات لسه — ضيف أول خدمة من زر «إضافة خدمة» فوق.' : 'No services yet — add the first one above.'}
            </p>
          ) : (
            <div className="space-y-2">
              {services.map((svc, index) => {
                const Icon = portalServiceIcon(svc.icon);
                const color = portalServiceColor(svc.color);
                const special = svc.kind !== 'STANDARD';
                const needs = [
                  svc.needsTime ? (ar ? 'وقت' : 'time') : '',
                  svc.needsLocation ? (ar ? 'مكان' : 'location') : '',
                  svc.needsNote ? (ar ? 'ملحوظة' : 'note') : '',
                  svc.maxQuantity != null && svc.maxQuantity > 1
                    ? (ar ? `كمية حتى ${svc.maxQuantity}` : `qty up to ${svc.maxQuantity}`) : ''
                ].filter(Boolean);
                return (
                  <article
                    key={svc.id}
                    className={`rounded-2xl border-2 border-slate-200 dark:border-slate-800 p-3 ${
                      svc.isActive ? '' : 'opacity-60'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`w-11 h-11 shrink-0 rounded-xl flex items-center justify-center ${color.softBg}`}>
                        <Icon className={`w-6 h-6 ${color.text}`} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-extrabold">{svc.nameAr}</span>
                          {svc.nameEn && <span className="text-xs font-bold text-slate-500" dir="ltr">{svc.nameEn}</span>}
                          {special && (
                            <span className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300 text-xs font-extrabold">
                              {ar ? 'أساسية' : 'Built-in'}
                            </span>
                          )}
                          {!svc.isActive && (
                            <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300 text-xs font-extrabold">
                              {svc.archivedAt ? (ar ? 'مؤرشفة' : 'Archived') : ar ? 'موقوفة' : 'Inactive'}
                            </span>
                          )}
                          {svc.isPaid ? (
                            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 text-xs font-extrabold">
                              {ar ? `مدفوعة ${svc.price.toLocaleString('ar-EG')}` : `Paid ${svc.price.toLocaleString('en-US')}`}
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 text-xs font-extrabold">
                              {ar ? 'مجانية' : 'Free'}
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-bold text-slate-500 mt-0.5">
                          {departmentLabel(svc.department, ar)}
                          {needs.length > 0 && ` • ${ar ? 'يحتاج' : 'needs'}: ${needs.join(' + ')}`}
                          {svc.requestCount != null && svc.requestCount > 0 &&
                            ` • ${ar ? `${svc.requestCount} طلب سابق` : `${svc.requestCount} past requests`}`}
                          {svc.descriptionAr && ` • ${svc.descriptionAr}`}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button" aria-label={ar ? 'نقل لفوق' : 'Move up'}
                          disabled={index === 0 || catBusy === 'order'}
                          onClick={() => moveService(index, -1)}
                          className="w-9 h-9 rounded-lg border border-slate-300 dark:border-slate-600 flex items-center justify-center disabled:opacity-30"
                        >
                          <ArrowUp className="w-4 h-4" />
                        </button>
                        <button
                          type="button" aria-label={ar ? 'نقل لتحت' : 'Move down'}
                          disabled={index === services.length - 1 || catBusy === 'order'}
                          onClick={() => moveService(index, 1)}
                          className="w-9 h-9 rounded-lg border border-slate-300 dark:border-slate-600 flex items-center justify-center disabled:opacity-30"
                        >
                          <ArrowDown className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <button type="button" onClick={() => openEditService(svc)}
                        className={actionBtn('bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200')}>
                        <Pencil className="w-4 h-4" /> {ar ? 'تعديل' : 'Edit'}
                      </button>
                      <button
                        type="button" disabled={catBusy === `toggle-${svc.id}`}
                        onClick={() => toggleServiceActive(svc)}
                        className={actionBtn(svc.isActive
                          ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                          : 'bg-emerald-600 text-white hover:bg-emerald-700')}
                      >
                        <Power className="w-4 h-4" />
                        {catBusy === `toggle-${svc.id}`
                          ? ar ? 'جارٍ التنفيذ…' : 'Working…'
                          : svc.isActive ? ar ? 'إيقاف' : 'Deactivate' : ar ? 'تفعيل' : 'Activate'}
                      </button>
                      {!special && !svc.archivedAt && confirmDeleteId !== svc.id && (
                        <button type="button" onClick={() => setConfirmDeleteId(svc.id)}
                          className={actionBtn('bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300 border border-rose-200 dark:border-rose-800')}>
                          <Trash2 className="w-4 h-4" /> {ar ? 'حذف' : 'Delete'}
                        </button>
                      )}
                      {!special && confirmDeleteId === svc.id && (
                        <>
                          <span className="text-sm font-extrabold text-rose-700 dark:text-rose-300">
                            {ar ? `متأكد من حذف «${svc.nameAr}»؟` : `Delete “${svc.nameAr}” for sure?`}
                          </span>
                          <button
                            type="button" disabled={catBusy === `delete-${svc.id}`}
                            onClick={() => deleteService(svc)}
                            className={actionBtn('bg-rose-600 text-white hover:bg-rose-700')}
                          >
                            <Trash2 className="w-4 h-4" />
                            {catBusy === `delete-${svc.id}` ? ar ? 'جارٍ الحذف…' : 'Deleting…' : ar ? 'أيوه، احذف' : 'Yes, delete'}
                          </button>
                          <button type="button" disabled={catBusy === `delete-${svc.id}`}
                            onClick={() => setConfirmDeleteId(null)}
                            className={actionBtn('border border-slate-300 dark:border-slate-600')}>
                            {ar ? 'لا، إلغاء' : 'No, cancel'}
                          </button>
                        </>
                      )}
                    </div>
                    {catFeedbackLine(`svc-${svc.id}`)}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
