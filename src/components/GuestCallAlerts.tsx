import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Phone, PhoneIncoming, PhoneOff } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import {
  createCallPeer, formatCallDuration, getMicStream, micErrorMessage, stopStream,
  type CallSignal, type CallState, type PeerHandle
} from '../lib/guestCall';

/**
 * Incoming guest-call window for reception (مكالمة نزيل واردة).
 *
 * Polls /api/guest-portal/calls/ringing every 3 s (Vercel has no
 * socket server — same near-real-time path as guest-request alerts,
 * faster because a call rings for 45 s). Only front-desk-facing
 * roles with guest_portal.manage see/hear it (the server scopes it
 * the same way). Ringing = popup + repeating ringtone until a
 * colleague answers/rejects or the guest cancels — then it stops
 * everywhere at the next poll. Answering asks for the microphone
 * (clear Arabic on refusal) and connects WebRTC audio.
 */

const POLL_MS = 3_000;
const ANSWER_ROLES = ['RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'];

let audioCtx: AudioContext | null = null;
function ringtone(): boolean {
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return false;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    if (audioCtx.state !== 'running') return false;
    // Classic two-tone ring, loud enough for a desk, not a siren.
    [0, 0.35].forEach((offset) => {
      const osc = audioCtx!.createOscillator();
      const gain = audioCtx!.createGain();
      osc.type = 'sine';
      osc.frequency.value = 1046;
      const start = audioCtx!.currentTime + offset;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.3, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
      osc.connect(gain).connect(audioCtx!.destination);
      osc.start(start);
      osc.stop(start + 0.32);
    });
    return true;
  } catch {
    return false;
  }
}

interface RingingCall { id: number; roomNumber: string; startedAt: string; ringTimeoutSec: number }
type Phase = 'idle' | 'answering' | 'connecting' | 'active';

export const GuestCallAlerts: React.FC<{ lang: Lang; user: UserSession }> = ({ lang, user }) => {
  const ar = lang === 'ar';
  const canAnswer = ANSWER_ROLES.includes(user.roleCode || '') &&
    (user.permissions || []).includes('guest_portal.manage');

  const [ringing, setRinging] = useState<RingingCall[]>([]);
  const [phase, setPhase] = useState<Phase>('idle');
  const [activeRoom, setActiveRoom] = useState('');
  const [muted, setMuted] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const callIdRef = useRef<number | null>(null);
  const peerRef = useRef<PeerHandle | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pollRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const afterRef = useRef(0);
  const phaseRef = useRef<Phase>('idle');
  phaseRef.current = phase;

  const cleanupCall = useCallback(() => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    if (timerRef.current) window.clearInterval(timerRef.current);
    pollRef.current = null;
    timerRef.current = null;
    peerRef.current?.close();
    peerRef.current = null;
    stopStream(streamRef.current);
    streamRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    callIdRef.current = null;
    afterRef.current = 0;
    setPhase('idle');
    setMuted(false);
    setSeconds(0);
  }, []);

  useEffect(() => cleanupCall, [cleanupCall]);

  // Ringing poll (paused while in a call — one desk, one call).
  useEffect(() => {
    if (!canAnswer) return;
    let stopped = false;
    const tick = async () => {
      if (document.visibilityState !== 'visible' || phaseRef.current !== 'idle') return;
      try {
        const r = await apiFetch<{ calls: RingingCall[] }>('/api/guest-portal/calls/ringing');
        if (!stopped) setRinging(r.calls || []);
      } catch { /* next tick retries */ }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, POLL_MS);
    const onFocus = () => { void tick(); };
    window.addEventListener('focus', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [canAnswer]);

  const current = phase === 'idle' ? ringing[0] : undefined;

  // Ringtone while a call rings unanswered.
  useEffect(() => {
    if (!current) return;
    const play = () => setAudioBlocked(!ringtone());
    play();
    const timer = window.setInterval(play, 2_000);
    return () => window.clearInterval(timer);
  }, [current?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const postSignal = useCallback(async (callId: number, kind: string, payload: unknown) => {
    try {
      await apiFetch(`/api/guest-portal/calls/${callId}/signal`, {
        method: 'POST',
        body: JSON.stringify({ kind, payload })
      });
    } catch { /* lost ICE is not fatal */ }
  }, []);

  const pollCall = useCallback(async () => {
    const callId = callIdRef.current;
    if (!callId) return;
    try {
      const r = await apiFetch<{ call: CallState; signals: CallSignal[] }>(
        `/api/guest-portal/calls/${callId}?after=${afterRef.current}`
      );
      for (const sig of r.signals) {
        afterRef.current = Math.max(afterRef.current, sig.id);
        if (sig.kind === 'OFFER' && peerRef.current) {
          await peerRef.current.setRemote(sig.payload as RTCSessionDescriptionInit);
          const answer = await peerRef.current.pc.createAnswer();
          await peerRef.current.pc.setLocalDescription(answer);
          await postSignal(callId, 'ANSWER', { type: answer.type, sdp: answer.sdp });
        } else if (sig.kind === 'ICE' && peerRef.current) {
          await peerRef.current.addIce(sig.payload as RTCIceCandidateInit);
        }
      }
      if (['ENDED', 'CANCELLED', 'REJECTED', 'MISSED'].includes(r.call.status)) {
        setError(ar ? 'النزيل قفل المكالمة.' : 'The guest ended the call.');
        cleanupCall();
      }
    } catch { /* next tick retries */ }
  }, [ar, cleanupCall, postSignal]);

  const answer = async (call: RingingCall) => {
    setError('');
    setBusyId(call.id);
    setPhase('answering');
    let stream: MediaStream;
    try {
      stream = await getMicStream();
    } catch (e) {
      setPhase('idle');
      setBusyId(null);
      setError(micErrorMessage(e, ar));
      return;
    }
    streamRef.current = stream;
    try {
      await apiFetch(`/api/guest-portal/calls/${call.id}/answer`, { method: 'POST', body: JSON.stringify({}) });
    } catch (e) {
      stopStream(stream);
      streamRef.current = null;
      setPhase('idle');
      setBusyId(null);
      setRinging((prev) => prev.filter((c) => c.id !== call.id));
      setError(e instanceof Error ? e.message : (ar ? 'تعذّر الرد على المكالمة' : 'Could not answer'));
      return;
    }
    callIdRef.current = call.id;
    setActiveRoom(call.roomNumber);
    setRinging((prev) => prev.filter((c) => c.id !== call.id));
    const peer = createCallPeer({
      localStream: stream,
      onIce: (candidate) => { void postSignal(call.id, 'ICE', candidate); },
      onRemoteStream: (remote) => {
        if (audioRef.current) {
          audioRef.current.srcObject = remote;
          void audioRef.current.play().catch(() => { /* gesture already happened */ });
        }
      },
      onConnectionState: (state) => {
        if (state === 'connected') {
          setPhase('active');
          setSeconds(0);
          if (timerRef.current) window.clearInterval(timerRef.current);
          timerRef.current = window.setInterval(() => setSeconds((s) => s + 1), 1000);
        } else if (state === 'failed') {
          setError(ar
            ? 'الصوت ما وصلش بين شبكة النزيل وشبكة الفندق — المكالمة اتقفلت، النزيل يقدر يبعت طلب من البوابة.'
            : 'Audio could not connect — call closed; the guest can send a portal request.');
          void apiFetch(`/api/guest-portal/calls/${call.id}/end`, { method: 'POST', body: JSON.stringify({}) })
            .catch(() => { /* closing anyway */ });
          cleanupCall();
        }
      }
    });
    peerRef.current = peer;
    setPhase('connecting');
    setBusyId(null);
    void pollCall();
    pollRef.current = window.setInterval(() => { void pollCall(); }, 1000);
  };

  const reject = async (call: RingingCall) => {
    setBusyId(call.id);
    setError('');
    try {
      await apiFetch(`/api/guest-portal/calls/${call.id}/reject`, { method: 'POST', body: JSON.stringify({}) });
      setRinging((prev) => prev.filter((c) => c.id !== call.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : (ar ? 'تعذّر رفض المكالمة' : 'Could not reject'));
    } finally {
      setBusyId(null);
    }
  };

  const endCall = async () => {
    const callId = callIdRef.current;
    if (callId) {
      try {
        await apiFetch(`/api/guest-portal/calls/${callId}/end`, { method: 'POST', body: JSON.stringify({}) });
      } catch { /* closing locally regardless */ }
    }
    setError('');
    cleanupCall();
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
  };

  if (!canAnswer) return null;
  if (!current && phase === 'idle' && !error) return null;

  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      className="no-print fixed z-[96] inset-x-3 top-16 sm:inset-x-auto sm:start-4 sm:top-16 sm:w-96 rounded-2xl shadow-2xl border-2 border-emerald-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 overflow-hidden"
    >
      <audio ref={audioRef} autoPlay playsInline />
      <div className="px-4 py-3">
        {current && phase === 'idle' && (
          <>
            <div className="flex items-start gap-2.5">
              <span className="relative flex shrink-0">
                <PhoneIncoming className="w-8 h-8 text-emerald-600 animate-bounce" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-black text-base leading-snug">
                  {ar ? `مكالمة نزيل — غرفة ${current.roomNumber}` : `Guest call — room ${current.roomNumber}`}
                </div>
                <div className="text-sm font-bold text-slate-600 dark:text-slate-300">
                  {ar ? 'بيتصل من بوابة النزيل — رد عليه صوتيًا من هنا' : 'Calling from the guest portal — answer by voice here'}
                  {ringing.length > 1 && (ar ? ` • وفيه ${ringing.length - 1} مكالمة تانية مستنية` : ` • ${ringing.length - 1} more waiting`)}
                </div>
              </div>
            </div>
            {audioBlocked && (
              <button
                onClick={() => setAudioBlocked(!ringtone())}
                className="mt-2 w-full text-xs font-bold rounded-lg px-2 py-1.5 bg-amber-100 text-amber-900"
              >
                {ar ? 'المتصفح حاجب صوت الرنين — دوس هنا لتفعيله' : 'Browser blocked the ringtone — tap to enable'}
              </button>
            )}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={() => { void answer(current); }}
                disabled={busyId === current.id}
                className="flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black py-3 disabled:opacity-50"
              >
                <Phone className="w-5 h-5" />
                {busyId === current.id ? (ar ? 'جارٍ الرد…' : 'Answering…') : (ar ? 'رد' : 'Answer')}
              </button>
              <button
                onClick={() => { void reject(current); }}
                disabled={busyId === current.id}
                className="flex items-center justify-center gap-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black py-3 disabled:opacity-50"
              >
                <PhoneOff className="w-5 h-5" />
                {ar ? 'رفض' : 'Reject'}
              </button>
            </div>
          </>
        )}
        {phase !== 'idle' && (
          <>
            <div className="font-black text-base">
              {phase === 'answering' && (ar ? 'جارٍ الرد — اسمح بالميكروفون لو المتصفح سألك…' : 'Answering — allow the microphone if asked…')}
              {phase === 'connecting' && (ar ? `جارٍ توصيل الصوت مع غرفة ${activeRoom}…` : `Connecting audio with room ${activeRoom}…`)}
              {phase === 'active' && (
                <>
                  {ar ? `مكالمة مع غرفة ${activeRoom}` : `Call with room ${activeRoom}`}
                  <span className="block text-2xl tabular-nums" dir="ltr">{formatCallDuration(seconds)}</span>
                </>
              )}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={toggleMute}
                disabled={phase !== 'active'}
                className="flex items-center justify-center gap-2 rounded-xl border-2 border-slate-300 dark:border-slate-600 font-extrabold py-3 disabled:opacity-40"
              >
                {muted ? <MicOff className="w-5 h-5 text-rose-600" /> : <Mic className="w-5 h-5" />}
                {muted ? (ar ? 'مكتوم — شغّل' : 'Muted — unmute') : (ar ? 'كتم الميكروفون' : 'Mute')}
              </button>
              <button
                onClick={() => { void endCall(); }}
                className="flex items-center justify-center gap-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black py-3"
              >
                <PhoneOff className="w-5 h-5" />
                {ar ? 'إنهاء المكالمة' : 'End call'}
              </button>
            </div>
          </>
        )}
        {error && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-rose-50 dark:bg-rose-950 px-2.5 py-2 text-sm font-bold text-rose-700 dark:text-rose-300">
            <span>{error}</span>
            <button onClick={() => setError('')} className="shrink-0 font-black" aria-label={ar ? 'إغلاق' : 'Close'}>×</button>
          </div>
        )}
      </div>
    </div>
  );
};
