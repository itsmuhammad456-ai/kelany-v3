import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Camera, ImagePlus, Star, Trash2, Upload, X } from 'lucide-react';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { compressRoomPhoto, ImageUploadError } from '../lib/imageCompress';
import {
  MAX_ROOM_PHOTOS,
  ROOM_PHOTO_ACCEPT,
  movePhoto,
  roomPhotoCountError,
  roomPhotoFileError
} from '../lib/roomPhotos';

/**
 * Room-photos popup (رفع صور الغرف من الشاشة) — opened from a room
 * card on the Rooms page. Popup modal, never a side drawer.
 *
 * Weak-device rules: files are validated, then compressed ONE at a
 * time (1600px JPEG, ~300–600 KB), previewed from the compressed
 * blob, and uploaded ONE request per photo with progress beside the
 * button. A failed photo stays in the list with its specific Arabic
 * reason and can be retried or removed — never a silent failure,
 * never an off-screen error. First photo = cover (الغلاف).
 */

interface ExistingPhoto {
  index: number;
  url: string;
  cover: boolean;
  previewUrl?: string;
  broken?: boolean;
}

interface PendingPhoto {
  id: number;
  name: string;
  originalBytes: number;
  blob?: Blob;
  previewUrl?: string;
  status: 'compressing' | 'ready' | 'uploading' | 'error';
  error?: string;
}

interface PhotosResponse {
  count: number;
  max: number;
  photos: Array<{ index: number; url: string; cover: boolean }>;
}

const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} ميجا` : `${Math.max(1, Math.round(bytes / 1024))} كيلوبايت`);

function compressErrorAr(err: unknown, name: string): string {
  if (err instanceof ImageUploadError) {
    if (err.code === 'HEIC_UNSUPPORTED') return `«${name}» بصيغة HEIC (آيفون) ومتصفح الجهاز ده ما يقدرش يقراها — غيّر إعدادات الكاميرا إلى «الأكثر توافقًا» (Most Compatible) أو ارفعها من جهاز تاني`;
    if (err.code === 'IMAGE_TOO_LARGE') return `«${name}» كبيرة جدًا حتى بعد الضغط — صوّر بدقة أقل أو صغّرها وحاول تاني`;
    if (err.code === 'FILE_TOO_LARGE') return `«${name}» حجمها كبير جدًا للرفع — اختر صورة أصغر وحاول تاني`;
    return `تعذّرت قراءة «${name}» — جرّب صورة تانية بصيغة JPEG`;
  }
  return `تعذّرت معالجة «${name}» — جرّب تاني، ولو اتكررت جرّب صورة تانية`;
}

export const RoomPhotosModal: React.FC<{
  roomId: number;
  roomNumber: string;
  lang: 'ar' | 'en';
  canEdit: boolean;
  onClose: () => void;
  onChanged: () => void;
}> = ({ roomId, roomNumber, lang, canEdit, onClose, onChanged }) => {
  const ar = lang === 'ar';
  const [existing, setExisting] = useState<ExistingPhoto[]>([]);
  const [pending, setPending] = useState<PendingPhoto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [showHelp, setShowHelp] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const objectUrls = useRef<string[]>([]);

  const trackUrl = (url: string) => {
    objectUrls.current.push(url);
    return url;
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const out = await apiFetch<PhotosResponse>(`/api/rooms/${roomId}/photos`);
      const photos: ExistingPhoto[] = out.photos.map((p) => ({ ...p }));
      setExisting(photos);
      // Authenticated previews: an <img> cannot send the Bearer
      // token, so fetch each photo as a blob (same pattern as the
      // assistant gallery). Sequential — weak device, small photos.
      for (const photo of photos) {
        try {
          const res = await fetch(apiUrl(photo.url), {
            headers: { Authorization: `Bearer ${getStoredToken() || ''}` }
          });
          if (!res.ok) throw new Error(String(res.status));
          const blob = await res.blob();
          const previewUrl = trackUrl(URL.createObjectURL(blob));
          setExisting((prev) => prev.map((p) => (p.index === photo.index ? { ...p, previewUrl } : p)));
        } catch {
          setExisting((prev) => prev.map((p) => (p.index === photo.index ? { ...p, broken: true } : p)));
        }
      }
    } catch (e: unknown) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [roomId]);

  useEffect(() => {
    void load();
    const urls = objectUrls.current;
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [load]);

  const total = existing.length + pending.filter((p) => p.status !== 'error').length;
  const slotsLeft = Math.max(0, MAX_ROOM_PHOTOS - total);

  const pickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError('');
    setMsg('');
    const picked = Array.from(files);
    const countError = roomPhotoCountError(total, picked.length);
    if (countError) {
      setError(countError);
      return;
    }
    // Validate all first so one bad file is named before any work.
    for (const file of picked) {
      const err = roomPhotoFileError({ name: file.name, type: file.type, size: file.size });
      if (err) {
        setError(err);
        return;
      }
    }
    const items: PendingPhoto[] = picked.map((file) => ({
      id: nextId.current++,
      name: file.name,
      originalBytes: file.size,
      status: 'compressing'
    }));
    setPending((prev) => [...prev, ...items]);
    // Compress sequentially — one decode at a time on a weak device.
    for (let i = 0; i < picked.length; i++) {
      const item = items[i];
      setBusy(ar ? `جاري ضغط الصورة ${i + 1} من ${picked.length}…` : `Compressing ${i + 1}/${picked.length}…`);
      try {
        const blob = await compressRoomPhoto(picked[i]);
        const previewUrl = trackUrl(URL.createObjectURL(blob));
        setPending((prev) => prev.map((p) => (p.id === item.id ? { ...p, blob, previewUrl, status: 'ready' } : p)));
      } catch (err) {
        setPending((prev) =>
          prev.map((p) => (p.id === item.id ? { ...p, status: 'error', error: compressErrorAr(err, item.name) } : p))
        );
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    setBusy('');
  };

  const uploadPending = async () => {
    const ready = pending.filter((p) => p.status === 'ready' && p.blob);
    if (ready.length === 0) return;
    setError('');
    setMsg('');
    let done = 0;
    for (const item of ready) {
      setBusy(ar ? `جاري رفع الصورة ${done + 1} من ${ready.length}…` : `Uploading ${done + 1}/${ready.length}…`);
      setPending((prev) => prev.map((p) => (p.id === item.id ? { ...p, status: 'uploading', error: undefined } : p)));
      try {
        const fd = new FormData();
        fd.append('photos', item.blob!, 'room-photo.jpg');
        await apiFetch(`/api/rooms/${roomId}/photos`, { method: 'POST', body: fd });
        done += 1;
        setPending((prev) => prev.filter((p) => p.id !== item.id));
      } catch (e: unknown) {
        setPending((prev) =>
          prev.map((p) => (p.id === item.id ? { ...p, status: 'error', error: (e as Error).message } : p))
        );
      }
    }
    setBusy('');
    if (done > 0) {
      setMsg(ar ? `تم رفع ${done} صورة لغرفة ${roomNumber}` : `Uploaded ${done} photo(s)`);
      onChanged();
      void load();
    }
  };

  const applyOrder = async (next: ExistingPhoto[]) => {
    const previous = existing;
    setExisting(next.map((p, i) => ({ ...p, index: i, cover: i === 0 })));
    setError('');
    setBusy(ar ? 'جاري حفظ الترتيب…' : 'Saving order…');
    try {
      // Order is expressed in the indices the server last gave us.
      await apiFetch(`/api/rooms/${roomId}/photos/order`, {
        method: 'PUT',
        body: JSON.stringify({ order: next.map((p) => p.index) })
      });
      onChanged();
      void load();
    } catch (e: unknown) {
      setExisting(previous);
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const deletePhoto = async (photo: ExistingPhoto) => {
    const ok = window.confirm(
      ar
        ? `حذف الصورة رقم ${photo.index + 1} من غرفة ${roomNumber} نهائيًا؟${photo.cover && existing.length > 1 ? ' دي صورة الغلاف — اللي بعدها هتبقى الغلاف.' : ''}`
        : `Delete photo ${photo.index + 1} of room ${roomNumber}?`
    );
    if (!ok) return;
    setError('');
    setBusy(ar ? 'جاري حذف الصورة…' : 'Deleting photo…');
    try {
      await apiFetch(`/api/rooms/${roomId}/photos/${photo.index}`, { method: 'DELETE' });
      setMsg(ar ? 'تم حذف الصورة' : 'Photo deleted');
      onChanged();
      void load();
    } catch (e: unknown) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const helpAr =
    `أول صورة هي «الغلاف» — اللي بتظهر أول حاجة لما تسأل المساعد عن الغرفة أو تعرضها على نزيل. ` +
    `الحد الأقصى ${MAX_ROOM_PHOTOS} صورة للغرفة. الصور بتتضغط تلقائيًا على جهازك قبل الرفع (1600 بكسل) عشان الرفع يبقى سريع حتى على جهاز ضعيف، ` +
    `وبيترفعوا واحدة واحدة. رتّب بالأسهم أو «اجعلها الغلاف»، واحذف بالسلة. الصيغ المسموحة JPEG وPNG وWebP.`;

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white flex items-center gap-2">
            <Camera className="w-5 h-5 text-amber-500" />
            {ar ? `صور غرفة ${roomNumber}` : `Room ${roomNumber} photos`}
            <span className="text-[11px] font-bold text-slate-500">
              {existing.length}/{MAX_ROOM_PHOTOS}
            </span>
            <button
              type="button"
              title={helpAr}
              aria-label={ar ? 'شرح صور الغرف' : 'About room photos'}
              onClick={() => setShowHelp((v) => !v)}
              className="w-5 h-5 rounded-full border border-amber-400 text-amber-600 dark:text-amber-400 text-[11px] font-extrabold leading-none cursor-pointer hover:bg-amber-50 dark:hover:bg-amber-900/30"
            >
              !
            </button>
          </h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label={ar ? 'إغلاق' : 'Close'}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-3 text-xs flex-1">
          {showHelp && (
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 font-semibold leading-relaxed">
              {helpAr}
            </div>
          )}
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
              <span>{error}</span>
              <button onClick={() => setError('')} className="ms-auto font-bold cursor-pointer">×</button>
            </div>
          )}
          {msg && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 font-semibold flex items-start gap-2">
              <span>{msg}</span>
              <button onClick={() => setMsg('')} className="ms-auto font-bold cursor-pointer">×</button>
            </div>
          )}
          {busy && <div className="font-bold text-slate-600 dark:text-slate-300">{busy}</div>}

          {loading ? (
            <div className="p-8 text-center text-slate-500 font-semibold">{ar ? 'جاري تحميل الصور…' : 'Loading photos…'}</div>
          ) : existing.length === 0 && pending.length === 0 ? (
            <div className="p-8 text-center text-slate-500 border border-dashed rounded-xl font-semibold">
              {ar ? 'لسه مفيش صور للغرفة دي — ارفع أول صورة وهتبقى هي الغلاف' : 'No photos yet — the first upload becomes the cover'}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {existing.map((photo, i) => (
                <div key={`${photo.url}-${i}`} className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50 dark:bg-slate-800/60">
                  <div className="relative aspect-[4/3] bg-slate-200 dark:bg-slate-800 flex items-center justify-center">
                    {photo.previewUrl ? (
                      <img src={photo.previewUrl} alt={ar ? `صورة ${i + 1} لغرفة ${roomNumber}` : `Room photo ${i + 1}`} className="w-full h-full object-cover" />
                    ) : (
                      <span className="text-[11px] font-bold text-slate-500 px-2 text-center">
                        {photo.broken ? (ar ? 'تعذّر تحميل الصورة' : 'Could not load') : ar ? 'جاري التحميل…' : 'Loading…'}
                      </span>
                    )}
                    {photo.cover && (
                      <span className="absolute top-1.5 start-1.5 px-2 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-extrabold flex items-center gap-1">
                        <Star className="w-3 h-3" /> {ar ? 'الغلاف' : 'Cover'}
                      </span>
                    )}
                    <span className="absolute bottom-1.5 end-1.5 px-1.5 py-0.5 rounded bg-black/55 text-white text-[10px] font-bold">{i + 1}</span>
                  </div>
                  {canEdit && (
                    <div className="flex items-center gap-1 p-1.5">
                      <button
                        type="button"
                        disabled={i === 0 || !!busy}
                        onClick={() => void applyOrder(movePhoto(existing, i, i - 1))}
                        title={ar ? 'تقديم الصورة' : 'Move earlier'}
                        className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-35 cursor-pointer"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={i === existing.length - 1 || !!busy}
                        onClick={() => void applyOrder(movePhoto(existing, i, i + 1))}
                        title={ar ? 'تأخير الصورة' : 'Move later'}
                        className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-35 cursor-pointer"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      {!photo.cover && (
                        <button
                          type="button"
                          disabled={!!busy}
                          onClick={() => void applyOrder(movePhoto(existing, i, 0))}
                          className="flex-1 px-1.5 py-1.5 rounded-lg border border-amber-300 text-amber-700 dark:text-amber-400 font-bold disabled:opacity-35 cursor-pointer"
                        >
                          {ar ? 'اجعلها الغلاف' : 'Make cover'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void deletePhoto(photo)}
                        title={ar ? 'حذف الصورة' : 'Delete photo'}
                        className="ms-auto p-1.5 rounded-lg border border-rose-200 text-rose-600 disabled:opacity-35 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              ))}

              {pending.map((item) => (
                <div key={item.id} className="rounded-xl border border-dashed border-amber-300 dark:border-amber-700 overflow-hidden bg-amber-50/50 dark:bg-amber-900/10">
                  <div className="relative aspect-[4/3] bg-slate-200 dark:bg-slate-800 flex items-center justify-center">
                    {item.previewUrl ? (
                      <img src={item.previewUrl} alt={item.name} className="w-full h-full object-cover opacity-90" />
                    ) : (
                      <span className="text-[11px] font-bold text-slate-500 px-2 text-center">
                        {item.status === 'compressing' ? (ar ? 'جاري الضغط…' : 'Compressing…') : ar ? 'تعذّرت المعاينة' : 'No preview'}
                      </span>
                    )}
                    <span className="absolute top-1.5 start-1.5 px-2 py-0.5 rounded-full bg-slate-900/80 text-white text-[10px] font-bold">
                      {item.status === 'uploading' ? (ar ? 'جاري الرفع…' : 'Uploading…') : item.status === 'error' ? (ar ? 'فيه مشكلة' : 'Problem') : ar ? 'لسه ما اترفعتش' : 'Not uploaded'}
                    </span>
                  </div>
                  <div className="p-2 space-y-1">
                    <div className="font-bold truncate" title={item.name}>{item.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {kb(item.originalBytes)}
                      {item.blob ? ` ← ${kb(item.blob.size)} ${ar ? 'بعد الضغط' : 'compressed'}` : ''}
                    </div>
                    {item.error && <div className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">{item.error}</div>}
                    <div className="flex gap-1.5">
                      {item.status === 'error' && item.blob && (
                        <button
                          type="button"
                          onClick={() => setPending((prev) => prev.map((p) => (p.id === item.id ? { ...p, status: 'ready', error: undefined } : p)))}
                          className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer"
                        >
                          {ar ? 'حاول تاني' : 'Retry'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setPending((prev) => prev.filter((p) => p.id !== item.id))}
                        className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-600 font-bold cursor-pointer"
                      >
                        {ar ? 'شيلها' : 'Remove'}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {canEdit ? (
            <div className="space-y-2 pt-1">
              <input
                ref={fileRef}
                type="file"
                accept={ROOM_PHOTO_ACCEPT}
                multiple
                className="hidden"
                onChange={(e) => {
                  void pickFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!!busy || slotsLeft === 0}
                  onClick={() => fileRef.current?.click()}
                  className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 font-extrabold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                >
                  <ImagePlus className="w-4 h-4" />
                  {ar ? `اختر صور (فاضل ${slotsLeft} من ${MAX_ROOM_PHOTOS})` : `Choose photos (${slotsLeft} slots left)`}
                </button>
                <button
                  type="button"
                  disabled={!!busy || !pending.some((p) => p.status === 'ready')}
                  onClick={() => void uploadPending()}
                  className="px-3 py-2 rounded-xl bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-extrabold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                >
                  <Upload className="w-4 h-4" />
                  {ar
                    ? `ارفع ${pending.filter((p) => p.status === 'ready').length || ''} صورة`.replace('  ', ' ')
                    : 'Upload photos'}
                </button>
              </div>
              <p className="text-[11px] text-slate-500 font-semibold">
                {ar
                  ? 'تقدر تختار كذا صورة مرة واحدة — هيتضغطوا على جهازك ويترفعوا واحدة واحدة. أول صورة في الترتيب هي الغلاف.'
                  : 'Pick several at once — they compress on this device and upload one by one. The first photo is the cover.'}
              </p>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 font-semibold">
              {ar ? 'عرض بس — رفع وترتيب وحذف الصور محتاج صلاحية إدارة الغرف أو صور الغرف.' : 'View only — editing photos needs rooms.manage or rooms.photos.'}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
