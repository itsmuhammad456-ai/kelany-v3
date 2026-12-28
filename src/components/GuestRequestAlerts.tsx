import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BellRing, ConciergeBell, Siren, Volume2, VolumeX } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { guestAlertsStore, useGuestAlerts, type GuestAlert } from '../lib/guestAlerts';
import { relativeTime } from '../lib/notifications';
import {
  defaultDeviceName,
  detectDeviceType,
  isPushSupported,
  pushPermission,
  subscribeCurrentDevice
} from '../lib/pushClient';

/**
 * Guest-request alert window — «الموظف لازم يعرف فورًا وبصوت».
 *
 * Polls /api/guest-portal/alerts every 10 s (Vercel has no socket
 * server, so this is the near-real-time path; locally the same poll
 * is harmless). The server scopes alerts to the user's own
 * department, so a towel request rings housekeeping + managers, not
 * the whole hotel. The window floats above every page; SOS is red
 * and never auto-hides or snoozes. Receiving a request removes it
 * server-side, so the sound/window stop on every device at the next
 * poll (and immediately on this one).
 *
 * Sound: normal requests get a gentle two-tone beep repeated every
 * 15 s up to 40 times. SOS is an emergency siren: maximum browser
 * volume, continuous, never auto-stops, never snoozed and the mute
 * toggle cannot silence it — only a staff member receiving the
 * request stops it, on every device.
 * Browsers block audio before the first interaction, so the context
 * is unlocked on the first pointer/key press and the window shows a
 * clear Arabic «فعّل الصوت» button while audio is still blocked.
 * Mute is per device (localStorage).
 */

const POLL_MS = 10_000;
const REPEAT_MS = 15_000;
// SOS siren: continuous maximum-volume alarm until received.
let sirenNodes: { osc: OscillatorNode; lfo: OscillatorNode; gain: GainNode } | null = null;
function startSiren(): boolean {
  const ctx = ensureAudio();
  if (!ctx || ctx.state !== 'running') return false;
  if (sirenNodes) return true;
  const osc = ctx.createOscillator();
  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  const gain = ctx.createGain();
  osc.type = 'square';
  osc.frequency.value = 1050;
  lfo.type = 'sine';
  lfo.frequency.value = 1.4; // wail up/down ~ every 0.7 s
  lfoGain.gain.value = 380;
  lfo.connect(lfoGain).connect(osc.frequency);
  gain.gain.setValueAtTime(0.0001, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(1.0, ctx.currentTime + 0.05);
  osc.connect(gain).connect(ctx.destination);
  osc.start(); lfo.start();
  sirenNodes = { osc, lfo, gain };
  return true;
}
function stopSiren(): void {
  if (!sirenNodes || !audioCtx) { sirenNodes = null; return; }
  const { osc, lfo, gain } = sirenNodes;
  sirenNodes = null;
  try {
    gain.gain.cancelScheduledValues(audioCtx.currentTime);
    gain.gain.setValueAtTime(gain.gain.value, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.05);
    osc.stop(audioCtx.currentTime + 0.08);
    lfo.stop(audioCtx.currentTime + 0.08);
  } catch { /* already stopped */ }
}
const MAX_REPEATS = 40;
const SNOOZE_MS = 5 * 60_000;
const MUTE_KEY = 'kelany_guest_alert_muted';

let audioCtx: AudioContext | null = null;

function ensureAudio(): AudioContext | null {
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    return audioCtx;
  } catch {
    return null;
  }
}

function beep(sos: boolean): boolean {
  const ctx = ensureAudio();
  if (!ctx || ctx.state !== 'running') return false;
  const tones = sos ? [880, 880, 1174] : [784, 1046];
  tones.forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const start = ctx.currentTime + i * 0.22;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(sos ? 0.35 : 0.22, start + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.2);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.22);
  });
  return true;
}

interface Props {
  lang: Lang;
  user: UserSession;
  onNavigate: (r: RouteKey) => void;
}

export const GuestRequestAlerts: React.FC<Props> = ({ lang, user, onNavigate }) => {
  const ar = lang === 'ar';
  const { alerts } = useGuestAlerts();
  const [muted, setMuted] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [snoozed, setSnoozed] = useState<Record<number, number>>({});
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [pushState, setPushState] = useState<'unknown' | 'on' | 'off' | 'busy'>('unknown');
  const [pushMsg, setPushMsg] = useState('');
  const repeatsRef = useRef(0);
  const seenIdsRef = useRef<Set<number>>(new Set());

  const canView = (user.permissions || []).includes('guest_portal.view');
  const canManage = (user.permissions || []).includes('guest_portal.manage');

  // Poll: immediate on mount (requests missed while the page was
  // closed appear at once), then every 10 s while visible.
  useEffect(() => {
    if (!canView) return;
    void guestAlertsStore.resync();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void guestAlertsStore.resync();
    }, POLL_MS);
    const onFocus = () => void guestAlertsStore.resync();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [canView]);

  // Unlock audio on the first interaction anywhere (browser policy).
  useEffect(() => {
    const unlock = () => {
      const ctx = ensureAudio();
      if (ctx && ctx.state === 'running') setAudioBlocked(false);
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  const now = Date.now();
  const visible = alerts.filter((a) => a.isSos || !(snoozed[a.id] && snoozed[a.id] > now));
  const current: GuestAlert | undefined = visible[0];
  const hasSos = visible.some((a) => a.isSos);

  // Sound: beep when a new alert appears, then repeat gently until
  // received/snoozed/muted, capped so it never rings forever.
  useEffect(() => {
    if (hasSos) {
      // Emergency: continuous loud siren, mute does not apply, no cap.
      const tryStart = () => setAudioBlocked(!startSiren());
      tryStart();
      const retry = window.setInterval(tryStart, 1_000);
      return () => { window.clearInterval(retry); stopSiren(); };
    }
    stopSiren();
    if (!current || muted) return;
    const isNew = visible.some((a) => !seenIdsRef.current.has(a.id));
    visible.forEach((a) => seenIdsRef.current.add(a.id));
    if (isNew) repeatsRef.current = 0;
    const play = () => {
      if (repeatsRef.current >= MAX_REPEATS) return;
      repeatsRef.current += 1;
      const ok = beep(false);
      setAudioBlocked(!ok);
    };
    play();
    const timer = window.setInterval(play, REPEAT_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, visible.length, muted, hasSos]);

  // Push activation state for this device (phone notifications).
  useEffect(() => {
    if (!canView) return;
    if (!isPushSupported()) {
      setPushState('off');
      return;
    }
    setPushState(pushPermission() === 'granted' ? 'on' : 'off');
  }, [canView]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      try {
        localStorage.setItem(MUTE_KEY, m ? '0' : '1');
      } catch {
        /* per-device nicety */
      }
      return !m;
    });
  }, []);

  const receive = useCallback(async (alert: GuestAlert) => {
    setBusyId(alert.id);
    setError('');
    try {
      await apiFetch(`/api/guest-portal/requests/${alert.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'RECEIVED' })
      });
      guestAlertsStore.removeLocal(alert.id);
      void guestAlertsStore.resync();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّر استلام الطلب — حاول تاني');
    } finally {
      setBusyId(null);
    }
  }, []);

  const enablePush = useCallback(async () => {
    setPushState('busy');
    setPushMsg('');
    try {
      await subscribeCurrentDevice(defaultDeviceName(detectDeviceType()));
      setPushState('on');
      setPushMsg(ar ? 'تم تفعيل إشعارات الموبايل على الجهاز ده' : 'Phone notifications enabled on this device');
    } catch (e) {
      setPushState('off');
      setPushMsg(e instanceof Error ? e.message : 'تعذّر تفعيل الإشعارات');
    }
  }, [ar]);

  if (!canView) return null;

  const showPushChip = pushState === 'off' && isPushSupported();

  if (!current) {
    // No open alert: only the one-time push activation hint, small.
    if (!showPushChip && !pushMsg) return null;
    return (
      <div className="no-print fixed bottom-3 start-3 z-[90] max-w-xs rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/60 dark:border-amber-800 shadow-lg px-3 py-2 text-xs">
        {showPushChip && (
          <button onClick={enablePush} className="flex items-center gap-1.5 font-bold text-amber-900 dark:text-amber-200">
            <BellRing className="w-4 h-4 shrink-0" />
            {ar
              ? 'فعّل إشعارات طلبات النزلاء على الجهاز ده عشان توصلك حتى والصفحة مقفولة'
              : 'Enable guest-request notifications on this device'}
          </button>
        )}
        {pushMsg && <div className="mt-1 text-amber-900 dark:text-amber-200">{pushMsg}</div>}
      </div>
    );
  }

  const sos = current.isSos;
  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      className={`no-print fixed z-[95] inset-x-3 top-16 sm:inset-x-auto sm:end-4 sm:top-16 sm:w-96 rounded-2xl shadow-2xl border-2 overflow-hidden ${
        sos
          ? 'bg-rose-600 border-rose-800 text-white animate-pulse'
          : 'bg-white dark:bg-slate-900 border-amber-400 text-slate-900 dark:text-slate-100'
      }`}
    >
      <div className="px-4 py-3">
        <div className="flex items-start gap-2.5">
          {sos ? (
            <Siren className="w-7 h-7 shrink-0" />
          ) : (
            <ConciergeBell className="w-7 h-7 shrink-0 text-amber-500" />
          )}
          <div className="min-w-0 flex-1">
            <div className="font-black text-base leading-snug">
              {sos
                ? ar
                  ? `طوارئ SOS — غرفة ${current.roomNumber}`
                  : `SOS emergency — room ${current.roomNumber}`
                : ar
                  ? `طلب نزيل جديد — غرفة ${current.roomNumber}`
                  : `New guest request — room ${current.roomNumber}`}
            </div>
            <div className={`text-sm font-bold mt-0.5 ${sos ? 'text-rose-50' : 'text-slate-700 dark:text-slate-200'}`}>
              {ar ? current.titleAr : current.titleEn || current.titleAr}
              {current.details ? ` — ${current.details}` : ''}
            </div>
            <div className={`text-[11px] mt-0.5 ${sos ? 'text-rose-100' : 'text-slate-500'}`}>
              {relativeTime(current.createdAt, lang)}
              {visible.length > 1 &&
                (ar ? ` • وفيه ${visible.length - 1} طلب تاني مستني` : ` • ${visible.length - 1} more waiting`)}
            </div>
          </div>
          {!sos && (<button
            onClick={toggleMute}
            title={muted ? (ar ? 'تشغيل صوت التنبيه' : 'Unmute alert sound') : ar ? 'كتم صوت التنبيه على الجهاز ده' : 'Mute alert sound on this device'}
            className={`p-1.5 rounded-lg shrink-0 ${sos ? 'hover:bg-white/20' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}
          >
            {muted ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
          </button>)}
        </div>

        {(audioBlocked && (!muted || sos)) && (
          <button
            onClick={() => {
              const ok = sos ? startSiren() : beep(false);
              setAudioBlocked(!ok);
            }}
            className={`mt-2 w-full text-xs font-bold rounded-lg px-2 py-1.5 ${
              sos ? 'bg-white text-rose-700' : 'bg-amber-100 text-amber-900'
            }`}
          >
            {sos ? (ar ? '⚠ إنذار طوارئ — دوس هنا فورًا لتفعيل الصوت العالي' : '⚠ Emergency — tap now to enable the loud alarm') : ar ? 'المتصفح حاجب الصوت — دوس هنا لتفعيل صوت التنبيه' : 'Browser blocked sound — tap to enable alert sound'}
          </button>
        )}
        {muted && !sos && (
          <div className={`mt-2 text-[11px] font-bold ${sos ? 'text-rose-100' : 'text-slate-500'}`}>
            {ar ? 'صوت التنبيه مكتوم على الجهاز ده' : 'Alert sound is muted on this device'}
          </div>
        )}
        {sos && !audioBlocked && (
          <div className="mt-2 text-xs font-black bg-white/20 rounded-lg px-2 py-1.5">
            {ar ? 'إنذار صوتي مستمر بأعلى صوت — مش هيقف غير لما موظف يستلم الطلب' : 'Continuous maximum-volume alarm — stops only when staff receive it'}
          </div>
        )}
        {error && <div className="mt-2 text-xs font-bold text-rose-200 bg-rose-900/40 rounded-lg px-2 py-1">{error}</div>}

        <div className="mt-3 flex flex-wrap gap-2">
          {canManage && (
            <button
              onClick={() => void receive(current)}
              disabled={busyId === current.id}
              className={`${sos ? 'px-8 py-3.5 text-lg' : 'px-4 py-2 text-sm'} rounded-xl font-black disabled:opacity-60 ${
                sos ? 'bg-white text-rose-700' : 'bg-[#0d2a45] text-white'
              }`}
            >
              {busyId === current.id ? (ar ? 'جاري الاستلام…' : 'Receiving…') : ar ? 'استلام' : 'Receive'}
            </button>
          )}
          <button
            onClick={() => onNavigate('guest_requests')}
            className={`px-4 py-2 rounded-xl text-sm font-bold border ${
              sos ? 'border-white/60 text-white' : 'border-slate-300 dark:border-slate-700'
            }`}
          >
            {ar ? 'فتح الطلبات' : 'Open requests'}
          </button>
          {!sos && (
            <button
              onClick={() => setSnoozed((s) => ({ ...s, [current.id]: Date.now() + SNOOZE_MS }))}
              className="px-3 py-2 rounded-xl text-sm font-bold text-slate-500 dark:text-slate-400"
            >
              {ar ? 'إخفاء مؤقت 5 دقائق' : 'Snooze 5 min'}
            </button>
          )}
        </div>

        {showPushChip && (
          <button
            onClick={enablePush}
            className={`mt-2 flex items-center gap-1.5 text-[11px] font-bold ${sos ? 'text-rose-50' : 'text-amber-700 dark:text-amber-300'}`}
          >
            <BellRing className="w-3.5 h-3.5" />
            {ar ? 'فعّل إشعارات الموبايل عشان توصلك والصفحة مقفولة' : 'Enable phone notifications for when the page is closed'}
          </button>
        )}
        {pushMsg && <div className="mt-1 text-[11px] font-bold">{pushMsg}</div>}
      </div>
    </div>
  );
};
