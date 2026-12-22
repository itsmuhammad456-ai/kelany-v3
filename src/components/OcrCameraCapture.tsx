import React, { useEffect, useRef, useState } from 'react';
import { X, Camera, RotateCcw, CheckCircle2, AlertTriangle, Loader2, Upload } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { downscaleForOcr } from './OcrScanModal';
import {
  CAMERA_GATE,
  captureCropRect,
  frameDiff,
  guideAspectForTemplate,
  guideRect,
  liveHint,
  regionBrightness,
  regionSharpness,
  type LiveHint,
  type OcrCameraTemplate,
} from '../lib/ocrCameraCheck';
import { errMessage } from '../lib/errors';

/**
 * OcrCameraCapture — live in-site camera capture (auto-capture track,
 * 2026-12-07). The user's words: «عايز تحديد تلقائي في تصوير علي
 * بطاقه بحيث لم تتصور تتصور صح» — automatic framing while shooting,
 * inside the website's own camera (not an external app).
 *
 * Flow: live video + guide frame (ID-card aspect) -> cheap on-device
 * stability/brightness/sharpness sampling every 200ms (no CV library —
 * the weak reception device only samples a 160px thumbnail) ->
 * auto-capture when the card is steady inside the frame ~1s (a manual
 * capture button is always available) -> the snapshot goes to
 * POST /api/ocr/check-frame, which runs the server's card detection
 * and returns a verdict (GOOD / NO_CARD / TOO_DARK / TILTED / TOO_FAR
 * / CLIPPED). GOOD proceeds to the scan; a bad verdict names the
 * specific problem and offers an immediate retake — the receptionist
 * can still use the photo anyway, so a wrong verdict never blocks a
 * scan. Camera permission denied / no camera falls back gently to
 * the upload buttons (onBack).
 *
 * The heavy detection stays server-side; the client never loads
 * Tesseract or any CV engine.
 */

export type FrameVerdict = 'GOOD' | 'NO_CARD' | 'TOO_DARK' | 'TILTED' | 'TOO_FAR' | 'CLIPPED';

export interface FrameCheckResponse {
  verdict: FrameVerdict;
  areaFrac: number | null;
  score: number | null;
  boxCount: number;
  angleDeg: number | null;
  aspect: number | null;
  digitHeightFrac: number | null;
  cardBrightness: number | null;
  ms: number;
}

type Phase = 'starting' | 'live' | 'checking' | 'good' | 'bad' | 'busy' | 'denied' | 'unsupported';

const VERDICT_HINT: Record<FrameVerdict, { ar: string; en: string }> = {
  GOOD: { ar: 'الصورة جيدة ✓ — جاري المسح…', en: 'Good photo ✓ — scanning…' },
  NO_CARD: { ar: 'لم أجد البطاقة في الصورة — ضعها داخل الإطار واقترب قليلًا', en: 'No card found in the photo — place it inside the frame and move closer' },
  TOO_DARK: { ar: 'الإضاءة ضعيفة — أضئ البطاقة أو اقترب من النور', en: 'Too dark — light the card or move closer to the light' },
  TILTED: { ar: 'البطاقة مايلة — عدّلها لتكون مستقيمة داخل الإطار', en: 'The card is tilted — straighten it inside the frame' },
  TOO_FAR: { ar: 'البطاقة بعيدة — قرّب الكاميرا حتى تملأ الإطار', en: 'The card is too far — move the camera closer until it fills the frame' },
  CLIPPED: { ar: 'حافة البطاقة مقصوصة — أبعد الكاميرا قليلًا ووسّط البطاقة', en: 'A card edge is cut off — move the camera back a little and centre the card' },
};

const LIVE_HINT_TEXT: Record<LiveHint, { ar: string; en: string }> = {
  align: { ar: 'ضع البطاقة داخل الإطار وثبّتها', en: 'Place the card inside the frame and hold it steady' },
  dark: { ar: 'الإضاءة ضعيفة — أضئ البطاقة', en: 'Too dark — light the card' },
  soft: { ar: 'الصورة مهزوزة — ثبّت يدك', en: 'Blurry photo — hold your hand steady' },
  steady: { ar: 'ثابت… ثبّت يدك لحظة', en: 'Steady… hold still a moment' },
  capturing: { ar: 'تم الالتقاط — جاري فحص الصورة…', en: 'Captured — checking the photo…' },
};

const CAMERA_CONSTRAINTS: MediaStreamConstraints[] = [
  { video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false },
  { video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
  { video: true, audio: false },
];

export interface OcrCameraCaptureProps {
  lang: Lang;
  templateId: OcrCameraTemplate;
  /** Fired with the checked snapshot when the verdict is GOOD (or the
   *  receptionist chose "use this photo anyway" on a bad verdict) —
   *  the modal scans it directly. */
  onAccept: (blob: Blob) => void;
  /** Back to the upload / pick step. */
  onBack: () => void;
}

export function OcrCameraCapture({ lang, templateId, onAccept, onBack }: OcrCameraCaptureProps) {
  const ar = lang === 'ar';
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const prevGrayRef = useRef<Uint8Array | null>(null);
  const stableTicksRef = useRef(0);
  const phaseRef = useRef<Phase>('starting');
  const checkInFlightRef = useRef(false);
  const acceptTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const [phase, setPhaseState] = useState<Phase>('starting');
  const [hint, setHint] = useState<LiveHint>('align');
  const [videoSize, setVideoSize] = useState<{ w: number; h: number } | null>(null);
  const [verdict, setVerdict] = useState<FrameCheckResponse | null>(null);
  const [snapshotUrl, setSnapshotUrl] = useState('');
  const [snapshotBlob, setSnapshotBlob] = useState<Blob | null>(null);
  const [msg, setMsg] = useState('');

  const setPhase = (p: Phase) => {
    phaseRef.current = p;
    setPhaseState(p);
  };

  const stopStream = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  // Start the camera once; stop every track on unmount.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (!cancelled && mountedRef.current) setPhase('unsupported');
        return;
      }
      let stream: MediaStream | null = null;
      let lastErr: unknown = null;
      for (const constraints of CAMERA_CONSTRAINTS) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (cancelled || !mountedRef.current) {
        stream?.getTracks().forEach((t) => t.stop());
        return;
      }
      if (!stream) {
        const name = (lastErr as { name?: string } | null)?.name;
        setPhase(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'unsupported');
        return;
      }
      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        try {
          await video.play();
        } catch {
          // play() can reject when the modal unmounts mid-start; the
          // cleanup below stops the tracks.
        }
      }
      if (!cancelled && mountedRef.current) setPhase('live');
    })();
    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (acceptTimerRef.current !== null) window.clearTimeout(acceptTimerRef.current);
      if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Stability sampling loop: 160px thumbnail, guide-region metrics.
  useEffect(() => {
    if (phase !== 'live') return;
    const timer = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0) return;
      if (phaseRef.current !== 'live' || checkInFlightRef.current) return;
      if (!sampleCanvasRef.current) sampleCanvasRef.current = document.createElement('canvas');
      const canvas = sampleCanvasRef.current;
      const sw = 160;
      const sh = Math.max(1, Math.round((sw * video.videoHeight) / video.videoWidth));
      if (canvas.width !== sw || canvas.height !== sh) {
        canvas.width = sw;
        canvas.height = sh;
      }
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, sw, sh);
      const img = ctx.getImageData(0, 0, sw, sh);
      const gray = new Uint8Array(sw * sh);
      for (let i = 0; i < gray.length; i++) {
        gray[i] = Math.round(0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2]);
      }
      const guide = guideRect(sw, sh, guideAspectForTemplate(templateId));
      const brightness = regionBrightness(gray, sw, sh, guide);
      const sharpness = regionSharpness(gray, sw, sh, guide);
      const diff = prevGrayRef.current ? frameDiff(prevGrayRef.current, gray, sw, sh, guide) : 999;
      prevGrayRef.current = gray;
      if (diff < CAMERA_GATE.maxDiff) stableTicksRef.current += 1;
      else stableTicksRef.current = 0;
      const h = liveHint(brightness, sharpness, diff, stableTicksRef.current);
      setHint(h);
      if (
        stableTicksRef.current >= CAMERA_GATE.stableTicks &&
        brightness >= CAMERA_GATE.minBrightness &&
        sharpness >= CAMERA_GATE.minSharpness
      ) {
        stableTicksRef.current = 0;
        void captureSnapshot(false);
      }
    }, CAMERA_GATE.tickMs);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, templateId]);

  const captureSnapshot = async (manual: boolean) => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || checkInFlightRef.current) return;
    checkInFlightRef.current = true;
    setPhase('checking');
    setMsg('');
    try {
      // Crop to exactly the guide rectangle the card was framed in, at
      // full stream resolution (2026-12-19: this used to draw the whole
      // frame, so the photo held everything around the card and the
      // card itself was small — digits unreadable). The stage element
      // is sized to the stream aspect; clientWidth/Height feed the
      // cover-fit mapping so the crop stays correct even if the CSS
      // box and stream aspects ever diverge.
      const crop = captureCropRect(
        video.videoWidth,
        video.videoHeight,
        guideAspectForTemplate(templateId),
        video.clientWidth || video.videoWidth,
        video.clientHeight || video.videoHeight
      );
      const canvas = document.createElement('canvas');
      canvas.width = crop.w;
      canvas.height = crop.h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
      const nativeBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!nativeBlob) throw new Error('capture failed');
      // The check snapshot is 1280px max — detection is scale-tolerant
      // and the upload stays small on slow networks. The blob handed to
      // the scan is the OCR profile (2000px/q0.85, 3.5MB target), NOT
      // the small check image.
      const { blob: checkBlob } = await downscaleForOcr(nativeBlob, 1280);
      const { blob: ocrBlob } = await downscaleForOcr(nativeBlob);
      const fd = new FormData();
      fd.append('image', checkBlob, 'frame.jpg');
      const res = await apiFetch<FrameCheckResponse>('/api/ocr/check-frame', { method: 'POST', body: fd });
      if (!mountedRef.current) return;
      setVerdict(res);
      if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
      // Preview the EXACT cropped image OCR will receive (not the
      // smaller check snapshot), so a framing fault is visible.
      const url = URL.createObjectURL(ocrBlob);
      setSnapshotUrl(url);
      setSnapshotBlob(ocrBlob);
      if (res.verdict === 'GOOD') {
        setPhase('good');
        // Let the receptionist see the green verdict, then scan.
        acceptTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) onAccept(ocrBlob);
        }, 700);
      } else {
        setPhase('bad');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 503) {
        setPhase('busy');
      } else {
        setMsg(errMessage(err) || (ar ? 'تعذّر فحص الصورة — حاول مرة أخرى' : 'Could not check the photo — try again'));
        setPhase('live');
        stableTicksRef.current = 0;
      }
    } finally {
      checkInFlightRef.current = false;
    }
  };

  const retake = () => {
    if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
    setSnapshotUrl('');
    setSnapshotBlob(null);
    setVerdict(null);
    setMsg('');
    prevGrayRef.current = null;
    stableTicksRef.current = 0;
    setPhase('live');
  };

  const videoAspect = videoSize ? videoSize.w / videoSize.h : 16 / 9;
  const guide = guideRect(100, 100 / videoAspect, guideAspectForTemplate(templateId));
  const guideStyle: React.CSSProperties = {
    left: `${guide.x}%`,
    top: `${(guide.y / (100 / videoAspect)) * 100}%`,
    width: `${guide.w}%`,
    height: `${(guide.h / (100 / videoAspect)) * 100}%`,
  };
  const hintText = LIVE_HINT_TEXT[hint];
  const verdictText = verdict ? VERDICT_HINT[verdict.verdict] : null;
  const isBad = phase === 'bad' && verdict && verdict.verdict !== 'GOOD';

  return (
    <div className="space-y-3" data-testid="camera-view">
      {(phase === 'denied' || phase === 'unsupported') && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-amber-900 dark:text-amber-200 space-y-3">
          <div className="font-bold flex items-center gap-2">
            <Camera className="w-5 h-5" />
            {phase === 'denied'
              ? (ar ? 'الكاميرا غير مسموح بها' : 'Camera permission denied')
              : (ar ? 'الكاميرا غير متاحة على هذا الجهاز' : 'No camera available on this device')}
          </div>
          <p className="font-semibold">
            {ar
              ? 'لا مشكلة — يمكنك رفع صورة البطاقة من الملفات كالمعتاد، أو السماح بالكاميرا من إعدادات المتصفح وإعادة المحاولة.'
              : 'No problem — you can upload a photo of the card from files as usual, or allow the camera in the browser settings and try again.'}
          </p>
          <button
            type="button"
            onClick={onBack}
            data-testid="camera-back-upload"
            className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer flex items-center gap-2"
          >
            <Upload className="w-4 h-4" />
            {ar ? 'العودة لرفع صورة' : 'Back to uploading a photo'}
          </button>
        </div>
      )}

      {(phase === 'starting' || phase === 'live' || phase === 'checking') && (
        <>
          <div
            className="relative w-full mx-auto rounded-xl overflow-hidden border-2 border-slate-300 dark:border-slate-600 bg-black"
            style={{ aspectRatio: `${videoAspect}` }}
            data-testid="camera-stage"
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0) setVideoSize({ w: v.videoWidth, h: v.videoHeight });
              }}
              className="absolute inset-0 w-full h-full object-fill"
              data-testid="camera-video"
            />
            {videoSize && phase !== 'starting' && (
              <div
                className={`absolute border-2 rounded-lg pointer-events-none ${hint === 'dark' || hint === 'soft' ? 'border-amber-400' : 'border-emerald-400'}`}
                style={guideStyle}
                data-testid="camera-guide"
              >
                {/* corner marks */}
                <span className="absolute -top-1 -left-1 w-4 h-4 border-t-4 border-l-4 border-amber-500 rounded-tl" />
                <span className="absolute -top-1 -right-1 w-4 h-4 border-t-4 border-r-4 border-amber-500 rounded-tr" />
                <span className="absolute -bottom-1 -left-1 w-4 h-4 border-b-4 border-l-4 border-amber-500 rounded-bl" />
                <span className="absolute -bottom-1 -right-1 w-4 h-4 border-b-4 border-r-4 border-amber-500 rounded-br" />
              </div>
            )}
            {phase === 'starting' && (
              <div className="absolute inset-0 flex items-center justify-center text-white font-bold gap-2">
                <Loader2 className="w-5 h-5 animate-spin" />
                {ar ? 'جارٍ فتح الكاميرا…' : 'Opening the camera…'}
              </div>
            )}
            {phase === 'checking' && (
              <div className="absolute inset-0 bg-black/40 flex items-center justify-center text-white font-bold gap-2">
                <Loader2 className="w-5 h-5 animate-spin" />
                {ar ? 'جارٍ فحص الصورة…' : 'Checking the photo…'}
              </div>
            )}
          </div>

          <div
            className={`p-2.5 rounded-lg font-bold text-center ${
              hint === 'dark' || hint === 'soft'
                ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border border-amber-200'
                : hint === 'capturing'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border border-emerald-200'
                  : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700'
            }`}
            data-testid="camera-hint"
          >
            {ar ? hintText.ar : hintText.en}
          </div>

          {msg && <div className="p-3 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 font-semibold">{msg}</div>}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void captureSnapshot(true)}
              disabled={phase !== 'live'}
              data-testid="camera-manual"
              className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold disabled:opacity-50 cursor-pointer flex items-center gap-2"
            >
              <Camera className="w-4 h-4" />
              {ar ? 'التقاط الآن' : 'Capture now'}
            </button>
            <button
              type="button"
              onClick={onBack}
              data-testid="camera-back"
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
            >
              {ar ? 'رجوع للرفع' : 'Back to upload'}
            </button>
          </div>
          <div className="text-[11px] text-slate-500 font-semibold">
            {ar
              ? 'سيتم الالتقاط تلقائياً عندما تثبت البطاقة داخل الإطار نحو ثانية — أو اضغط «التقاط الآن» في أي وقت.'
              : 'The photo is captured automatically once the card is steady inside the frame for about a second — or press “Capture now” anytime.'}
          </div>
        </>
      )}

      {(phase === 'good' || phase === 'bad' || phase === 'busy') && verdict && (
        <div className="space-y-3">
          {snapshotUrl && (
            <img src={snapshotUrl} alt="Captured card" className="w-full max-h-64 object-contain rounded-lg border bg-slate-50 dark:bg-slate-800" />
          )}
          <div
            className={`p-3 rounded-xl font-bold flex items-start gap-2 ${
              phase === 'good'
                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border border-emerald-200'
                : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border border-amber-200'
            }`}
            data-testid="camera-verdict"
          >
            {phase === 'good' ? <CheckCircle2 className="w-5 h-5 shrink-0" /> : <AlertTriangle className="w-5 h-5 shrink-0" />}
            <span>{verdictText ? (ar ? verdictText.ar : verdictText.en) : ''}</span>
          </div>
          {isBad && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={retake}
                data-testid="camera-retake"
                className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer flex items-center gap-2"
              >
                <RotateCcw className="w-4 h-4" />
                {ar ? 'إعادة التصوير' : 'Retake'}
              </button>
              <button
                type="button"
                onClick={() => snapshotBlob && onAccept(snapshotBlob)}
                data-testid="camera-use-anyway"
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
              >
                {ar ? 'استخدام الصورة رغم ذلك' : 'Use this photo anyway'}
              </button>
              <button
                type="button"
                onClick={onBack}
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
              >
                {ar ? 'رجوع للرفع' : 'Back to upload'}
              </button>
            </div>
          )}
          {phase === 'busy' && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={retake}
                data-testid="camera-retake"
                className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer flex items-center gap-2"
              >
                <RotateCcw className="w-4 h-4" />
                {ar ? 'إعادة المحاولة' : 'Try again'}
              </button>
              <button
                type="button"
                onClick={onBack}
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
              >
                {ar ? 'رجوع للرفع' : 'Back to upload'}
              </button>
            </div>
          )}
        </div>
      )}

      {phase === 'busy' && !verdict && (
        <div className="space-y-3">
          <div className="p-3 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 font-semibold">
            {ar ? 'محرك القراءة مشغول بمسح آخر — حاول مرة أخرى بعد لحظة.' : 'The reading engine is busy with another scan — try again in a moment.'}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={retake}
              data-testid="camera-retake"
              className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer flex items-center gap-2"
            >
              <RotateCcw className="w-4 h-4" />
              {ar ? 'إعادة المحاولة' : 'Try again'}
            </button>
            <button
              type="button"
              onClick={onBack}
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
            >
              {ar ? 'رجوع للرفع' : 'Back to upload'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
