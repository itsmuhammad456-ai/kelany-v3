import React, { useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { proofFileUrl, uploadProofPhoto } from '../../lib/imageCompress';
import { errMessage } from '../../lib/errors';

// ===== Payment-proof photo capture (shifts D6) =====
// WhatsApp is the main proof channel: the guest sends the transfer
// screenshot there, the receptionist COPIES THE IMAGE and pastes it
// straight into this box with Ctrl+V — no file needs saving first.
// An upload button covers the take-a-photo / pick-a-file case. The
// photo is compressed client-side (~1280px, JPEG ~70%) and uploaded
// to POST /api/payments/proofs; only the returned path is kept.

interface ProofCaptureProps {
  ar: boolean;
  /** Stored relative path ('' = none yet). */
  value: string;
  onChange: (path: string) => void;
  disabled?: boolean;
}

export const ProofCapture: React.FC<ProofCaptureProps> = ({ ar, value, onChange, disabled }) => {
  const [preview, setPreview] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const uploadFile = async (file: File) => {
    setUploading(true);
    setError('');
    try {
      const out = await uploadProofPhoto(file);
      setPreview(out.previewUrl);
      onChange(out.path);
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setUploading(false);
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void uploadFile(file);
        }
        return;
      }
    }
  };

  const src = preview || (value ? proofFileUrl(value) : '');

  return (
    <div>
      <label className="text-[11px] font-medium text-slate-500 block mb-1">
        {ar ? 'صورة إثبات التحويل (إجبارية)' : 'Transfer proof photo (required)'}
      </label>
      {src ? (
        <div className="flex items-center gap-2">
          <img src={src} alt={ar ? 'صورة الإثبات' : 'Proof photo'} className="w-16 h-16 rounded-xl object-cover border border-slate-200 dark:border-slate-700" />
          <div className="flex-1 min-w-0">
            <div className="text-[11px] font-bold text-emerald-600 truncate">{ar ? 'تم إرفاق صورة الإثبات ✓' : 'Proof photo attached ✓'}</div>
            <button
              type="button"
              disabled={disabled}
              onClick={() => { setPreview(''); onChange(''); }}
              className="text-[11px] font-bold text-rose-600 hover:underline cursor-pointer disabled:opacity-40"
            >
              {ar ? 'إزالة وإرفاق صورة أخرى' : 'Remove & attach another'}
            </button>
          </div>
        </div>
      ) : (
        <div
          onPaste={onPaste}
          tabIndex={0}
          className="rounded-xl border-2 border-dashed border-violet-300 dark:border-violet-700 bg-violet-50/50 dark:bg-violet-900/10 px-2.5 py-2 flex items-center gap-2 cursor-pointer focus:outline-none focus:ring-2 focus:ring-violet-400"
          onClick={() => fileRef.current?.click()}
          title={ar ? 'الصق صورة من واتساب (Ctrl+V) أو اضغط لرفع صورة' : 'Paste an image from WhatsApp (Ctrl+V) or tap to upload'}
        >
          <ImagePlus className="w-5 h-5 text-violet-600 shrink-0" />
          <span className="text-[11px] font-bold text-violet-800 dark:text-violet-200 flex-1">
            {uploading
              ? (ar ? 'جاري رفع الصورة...' : 'Uploading photo...')
              : (ar ? 'الصق لقطة واتساب هنا (Ctrl+V) أو اضغط لرفع صورة' : 'Paste the WhatsApp screenshot here (Ctrl+V) or tap to upload')}
          </span>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            disabled={disabled || uploading}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void uploadFile(f);
              e.target.value = '';
            }}
          />
        </div>
      )}
      {error && (
        <div className="mt-1 flex items-start gap-1 text-[11px] font-semibold text-rose-600">
          <X className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
};
