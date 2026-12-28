/**
 * Guest voice call to reception (مكالمة صوتية من بوابة النزيل) —
 * shared WebRTC helpers for the guest page and the staff alert
 * window. Audio is peer-to-peer browser-to-browser; only signalling
 * (SDP/ICE) rides the Kelany server (polling, ~1 s — production is
 * Vercel serverless with no socket server).
 *
 * Free-first: public STUN only, no paid service, no account. STUN
 * lets most networks connect directly; a strict NAT on either side
 * can still block the media path — that failure is surfaced in
 * clear Arabic, and a TURN relay (paid) is the documented upgrade,
 * deliberately not wired in.
 */

export const CALL_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

export type CallSignalKind = 'OFFER' | 'ANSWER' | 'ICE';

export interface CallSignal {
  id: number;
  kind: CallSignalKind;
  payload: unknown;
}

export interface CallState {
  id: number;
  status: 'RINGING' | 'ACTIVE' | 'ENDED' | 'REJECTED' | 'MISSED' | 'CANCELLED';
  roomNumber: string;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number;
  endedBy: string | null;
  ringTimeoutSec: number;
}

export function formatCallDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/** Clear Arabic for every microphone failure — never silent. */
export function micErrorMessage(e: unknown, ar: boolean): string {
  const name = (e as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return ar
      ? 'الميكروفون مرفوض — اسمح للمتصفح باستخدام الميكروفون من إعدادات الموقع، وبعدين حاول الاتصال تاني. أو ابعت طلب من البوابة وهنرد عليك.'
      : 'Microphone blocked — allow microphone access for this site in your browser settings, then try again. Or send a request from the portal.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return ar
      ? 'مش لاقيين ميكروفون على الجهاز ده — جرّب من موبايل تاني، أو ابعت طلب من البوابة وهنرد عليك.'
      : 'No microphone found on this device — try another phone, or send a request from the portal.';
  }
  if (name === 'NotReadableError') {
    return ar
      ? 'الميكروفون مشغول في تطبيق تاني — اقفله وحاول الاتصال تاني.'
      : 'The microphone is busy in another app — close it and try again.';
  }
  return ar
    ? 'تعذّر فتح الميكروفون — تأكد من إذن الميكروفون وحاول تاني، أو ابعت طلب من البوابة.'
    : 'Could not open the microphone — check the microphone permission and retry, or send a request.';
}

export async function getMicStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    const err = new Error('getUserMedia unavailable');
    err.name = 'NotFoundError';
    throw err;
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: false
  });
}

export interface PeerHandle {
  pc: RTCPeerConnection;
  /** Queue/apply a remote ICE candidate (safe before remote SDP). */
  addIce: (candidate: RTCIceCandidateInit) => Promise<void>;
  setRemote: (desc: RTCSessionDescriptionInit) => Promise<void>;
  close: () => void;
}

/**
 * One audio peer connection with ICE-candidate queueing (candidates
 * routinely arrive before the remote description over a 1 s poll).
 */
export function createCallPeer(opts: {
  localStream: MediaStream;
  onIce: (candidate: RTCIceCandidateInit) => void;
  onRemoteStream: (stream: MediaStream) => void;
  onConnectionState: (state: RTCPeerConnectionState) => void;
}): PeerHandle {
  const pc = new RTCPeerConnection({ iceServers: CALL_ICE_SERVERS });
  for (const track of opts.localStream.getAudioTracks()) {
    pc.addTrack(track, opts.localStream);
  }
  const remote = new MediaStream();
  pc.ontrack = (ev) => {
    for (const track of ev.streams[0]?.getTracks() || [ev.track]) {
      if (!remote.getTracks().includes(track)) remote.addTrack(track);
    }
    opts.onRemoteStream(remote);
  };
  pc.onicecandidate = (ev) => {
    if (ev.candidate) opts.onIce(ev.candidate.toJSON());
  };
  pc.onconnectionstatechange = () => opts.onConnectionState(pc.connectionState);

  const queued: RTCIceCandidateInit[] = [];
  let remoteSet = false;
  return {
    pc,
    addIce: async (candidate) => {
      if (!remoteSet) { queued.push(candidate); return; }
      try { await pc.addIceCandidate(candidate); } catch { /* stale candidate */ }
    },
    setRemote: async (desc) => {
      await pc.setRemoteDescription(desc);
      remoteSet = true;
      for (const c of queued.splice(0)) {
        try { await pc.addIceCandidate(c); } catch { /* stale candidate */ }
      }
    },
    close: () => {
      try { pc.ontrack = null; pc.onicecandidate = null; pc.onconnectionstatechange = null; } catch { /* noop */ }
      try { pc.close(); } catch { /* already closed */ }
    }
  };
}

export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => { try { t.stop(); } catch { /* noop */ } });
}
