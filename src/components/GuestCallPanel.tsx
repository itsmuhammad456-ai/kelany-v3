import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Phone, PhoneOff } from 'lucide-react';
import { apiFetch, ApiError } from '../lib/api';
import {
  createCallPeer, formatCallDuration, getMicStream, micErrorMessage, stopStream,
  type CallSignal, type CallState, type PeerHandle
} from '../lib/guestCall';

/**
 * «اتصال بالريسبشن» — guest voice call from the portal (WebRTC,
 * no phone number). Flow: tap → microphone permission (clear Arabic
 * on refusal) → server rings reception → answer connects audio
 * peer-to-peer. Mute / end / cancel, call timer, and every failure
 * (busy, rejected, no answer, network path blocked) is a clear
 * Arabic line beside the button — never silent.
 */

type Phase = 'idle' | 'starting' | 'ringing' | 'connecting' | 'active' | 'ended';

export const GuestCallPanel: React.FC<{ token: string; ar: boolean }> = ({ token, ar }) => {
  const [phase, setPhase] = useState<Phase>('idle');
  const [muted, setMuted] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [seconds, setSeconds] = useState(0);

  const callIdRef = useRef<number | null>(null);
  const peerRef = useRef<PeerHandle | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pollRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const afterRef = useRef(0);
  const phaseRef = useRef<Phase>('idle');
  phaseRef.current = phase;

  const cleanup = useCallback(() => {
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
  }, []);

  useEffect(() => cleanup, [cleanup]);

  const finish = useCallback((text: string, isError: boolean) => {
    cleanup();
    setPhase('ended');
    setMuted(false);
    if (isError) { setError(text); setMessage(''); }
    else { setMessage(text); setError(''); }
  }, [cleanup]);

  const postSignal = useCallback(async (callId: number, kind: string, payload: unknown) => {
    try {
      await apiFetch(`/api/public/guest-portal/call/${callId}/signal`, {
        method: 'POST',
        body: JSON.stringify({ token, kind, payload })
      });
    } catch { /* a lost ICE candidate is not fatal; SDP loss shows as no-connect */ }
  }, [token]);

  const poll = useCallback(async () => {
    const callId = callIdRef.current;
    if (!callId) return;
    try {
      const r = await apiFetch<{ call: CallState; signals: CallSignal[] }>(
        `/api/public/guest-portal/call/${callId}?token=${encodeURIComponent(token)}&after=${afterRef.current}`
      );
      for (const sig of r.signals) {
        afterRef.current = Math.max(afterRef.current, sig.id);
        if (sig.kind === 'ANSWER' && peerRef.current) {
          setPhase('connecting');
          await peerRef.current.setRemote(sig.payload as RTCSessionDescriptionInit);
        } else if (sig.kind === 'ICE' && peerRef.current) {
          await peerRef.current.addIce(sig.payload as RTCIceCandidateInit);
        }
      }
      const st = r.call.status;
      if (st === 'REJECTED') {
        finish(ar
          ? 'الريسبشن مش قادر يرد دلوقتي — حاول تاني بعد شوية، أو ابعت طلب من البوابة وهنرد عليك.'
          : 'Reception cannot answer right now — try again shortly, or send a request from the portal.', true);
      } else if (st === 'MISSED') {
        finish(ar
          ? 'محدش رد من الريسبشن — حاول تاني، أو ابعت طلب من البوابة وهنرد عليك على طول.'
          : 'No answer from reception — try again, or send a request from the portal.', true);
      } else if (st === 'ENDED' || st === 'CANCELLED') {
        if (phaseRef.current === 'active' || phaseRef.current === 'connecting') {
          finish(ar ? 'انتهت المكالمة — شكرًا لاتصالك بالريسبشن.' : 'Call ended — thank you for calling reception.', false);
        }
      }
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'PORTAL_LINK_EXPIRED' || err.code === 'PORTAL_LINK_INVALID') {
        finish(ar ? 'انتهت صلاحية رابط البوابة — المكالمة اتقفلت.' : 'Portal link expired — call closed.', true);
      }
      // Transient poll failure: next tick retries.
    }
  }, [token, ar, finish]);

  const startCall = async () => {
    setError('');
    setMessage('');
    setPhase('starting');
    let stream: MediaStream;
    try {
      stream = await getMicStream();
    } catch (e) {
      setPhase('idle');
      setError(micErrorMessage(e, ar));
      return;
    }
    streamRef.current = stream;
    let callId: number;
    try {
      const r = await apiFetch<{ call: CallState }>('/api/public/guest-portal/call', {
        method: 'POST',
        body: JSON.stringify({ token })
      });
      callId = r.call.id;
    } catch (e) {
      stopStream(stream);
      streamRef.current = null;
      setPhase('idle');
      const err = e as ApiError;
      setError(err.message || (ar
        ? 'تعذّر بدء المكالمة — تأكد من الاتصال وحاول تاني.'
        : 'Could not start the call — check your connection and retry.'));
      return;
    }
    callIdRef.current = callId;
    const peer = createCallPeer({
      localStream: stream,
      onIce: (candidate) => { void postSignal(callId, 'ICE', candidate); },
      onRemoteStream: (remote) => {
        if (audioRef.current) {
          audioRef.current.srcObject = remote;
          void audioRef.current.play().catch(() => { /* user gesture already happened */ });
        }
      },
      onConnectionState: (state) => {
        if (state === 'connected') {
          setPhase('active');
          setSeconds(0);
          if (timerRef.current) window.clearInterval(timerRef.current);
          timerRef.current = window.setInterval(() => setSeconds((s) => s + 1), 1000);
        } else if (state === 'failed') {
          // STUN-only path blocked (strict NAT): say so honestly.
          void apiFetch(`/api/public/guest-portal/call/${callId}/end`, {
            method: 'POST', body: JSON.stringify({ token })
          }).catch(() => { /* already closing */ });
          finish(ar
            ? 'الصوت ما وصلش بين شبكتك وشبكة الفندق — جرّب واي فاي الفندق أو اقفل الـVPN وحاول تاني، أو ابعت طلب من البوابة وهنكلمك.'
            : 'Audio could not connect between your network and the hotel — try the hotel Wi-Fi, turn off any VPN and retry, or send a request and we will reach you.', true);
        }
      }
    });
    peerRef.current = peer;
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      await postSignal(callId, 'OFFER', { type: offer.type, sdp: offer.sdp });
    } catch {
      finish(ar ? 'تعذّر تجهيز المكالمة على الجهاز ده — حاول تاني.' : 'Could not set up the call on this device — try again.', true);
      return;
    }
    setPhase('ringing');
    void poll();
    pollRef.current = window.setInterval(() => { void poll(); }, 1000);
  };

  const endCall = async () => {
    const callId = callIdRef.current;
    const wasActive = phase === 'active' || phase === 'connecting';
    if (callId) {
      try {
        await apiFetch(`/api/public/guest-portal/call/${callId}/end`, {
          method: 'POST', body: JSON.stringify({ token })
        });
      } catch { /* closing locally regardless */ }
    }
    finish(wasActive
      ? (ar ? 'انتهت المكالمة — شكرًا لاتصالك بالريسبشن.' : 'Call ended — thank you for calling reception.')
      : (ar ? 'لغيت المكالمة.' : 'Call cancelled.'), false);
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
  };

  const inCall = phase === 'ringing' || phase === 'connecting' || phase === 'active';

  return (
    <section className="rounded-2xl border-2 border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 p-3">
      <audio ref={audioRef} autoPlay playsInline />
      {!inCall && phase !== 'starting' && (
        <>
          <button
            type="button"
            onClick={() => { void startCall(); }}
            className="w-full flex items-center justify-center gap-2 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-lg py-4 active:scale-[0.99]"
          >
            <Phone className="w-6 h-6" />
            {ar ? 'اتصال بالريسبشن' : 'Call reception'}
          </button>
          <p className="mt-1.5 text-center text-xs font-bold text-emerald-800 dark:text-emerald-200">
            {ar
              ? 'مكالمة صوتية مجانية من موبايلك — من غير رقم تليفون، هنطلب إذن الميكروفون بس.'
              : 'Free voice call from your phone — no phone number needed, just microphone permission.'}
          </p>
        </>
      )}
      {phase === 'starting' && (
        <p className="py-3 text-center font-extrabold text-emerald-800 dark:text-emerald-200">
          {ar ? 'جارٍ تجهيز المكالمة — اسمح بالميكروفون لو المتصفح سألك…' : 'Preparing the call — allow the microphone if asked…'}
        </p>
      )}
      {inCall && (
        <div className="space-y-3 py-1">
          <p className="text-center font-black text-base text-emerald-900 dark:text-emerald-100">
            {phase === 'ringing' && (ar ? 'جارٍ الاتصال بالريسبشن… بيخبط عندهم دلوقتي' : 'Calling reception… it is ringing there now')}
            {phase === 'connecting' && (ar ? 'الريسبشن رد — جارٍ توصيل الصوت…' : 'Reception answered — connecting audio…')}
            {phase === 'active' && (
              <>
                {ar ? 'مكالمة مع الريسبشن' : 'Call with reception'}
                <span className="block text-2xl tabular-nums" dir="ltr">{formatCallDuration(seconds)}</span>
              </>
            )}
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={toggleMute}
              disabled={phase === 'ringing'}
              className="flex items-center justify-center gap-2 rounded-2xl border-2 border-emerald-600 bg-white dark:bg-slate-900 font-extrabold py-3.5 disabled:opacity-40"
            >
              {muted ? <MicOff className="w-5 h-5 text-rose-600" /> : <Mic className="w-5 h-5" />}
              {muted ? (ar ? 'الميكروفون مكتوم — شغّله' : 'Muted — unmute') : (ar ? 'كتم الميكروفون' : 'Mute')}
            </button>
            <button
              type="button"
              onClick={() => { void endCall(); }}
              className="flex items-center justify-center gap-2 rounded-2xl bg-rose-600 hover:bg-rose-700 text-white font-black py-3.5"
            >
              <PhoneOff className="w-5 h-5" />
              {phase === 'ringing' ? (ar ? 'إلغاء الاتصال' : 'Cancel call') : (ar ? 'إنهاء المكالمة' : 'End call')}
            </button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className="mt-2 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 p-2.5 text-sm font-bold text-emerald-800 dark:text-emerald-200">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-lg bg-rose-50 dark:bg-rose-950 p-2.5 text-sm font-bold text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
    </section>
  );
};
