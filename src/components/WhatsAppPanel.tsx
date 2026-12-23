import React, { useEffect, useState } from 'react';
import { MessageCircle, Save, Check } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch } from '../lib/api';

/**
 * «!» explanation — hover shows it on desktop, tap toggles it on
 * touch devices (Muhammad's standing clarity rule).
 */
export const InfoBang: React.FC<{ text: string }> = ({ text }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative inline-flex align-middle">
      <button
        type="button"
        title={text}
        aria-label={text}
        onClick={() => setOpen((v) => !v)}
        className="w-4.5 h-4.5 min-w-[18px] min-h-[18px] rounded-full bg-amber-400 text-slate-950 text-[11px] font-black leading-none flex items-center justify-center hover:bg-amber-300"
      >
        !
      </button>
      {open && (
        <span className="absolute top-6 start-0 z-40 w-64 rounded-xl bg-slate-900 text-white text-[11px] leading-relaxed p-2.5 shadow-2xl">
          {text}
        </span>
      )}
    </span>
  );
};

export interface WhatsAppTemplate {
  id: number;
  code: string;
  nameAr: string;
  bodyAr: string;
  isEnabled: boolean;
  updatedAt: string | null;
}

interface Placeholder {
  token: string;
  labelAr: string;
}

/** Sample preview values — clearly labelled example data, never real. */
const SAMPLE: Record<string, string> = {
  '{name}': 'نزيل (مثال)',
  '{hotel}': 'الفندق (مثال)',
  '{booking}': 'BK-0000',
  '{room}': '101',
  '{checkin}': '2027-01-10',
  '{checkout}': '2027-01-12',
  '{nights}': '2',
  '{amount}': '2,000',
  '{due}': '500',
  '{currency}': 'EGP'
};

function preview(body: string): string {
  return body.replace(/\{[^{}]+\}/g, (m) => SAMPLE[m] ?? '');
}

/**
 * Editable WhatsApp templates — lives in Settings (tab «واتساب النزلاء»).
 * Saving needs whatsapp.templates.manage (or admin.settings); the
 * server rejects unknown placeholders with an Arabic message shown
 * beside the save button, never silently.
 */
export const WhatsAppTemplatesPanel: React.FC<{ lang: Lang; canEdit: boolean }> = ({ lang, canEdit }) => {
  const ar = lang === 'ar';
  const [templates, setTemplates] = useState<WhatsAppTemplate[]>([]);
  const [placeholders, setPlaceholders] = useState<Placeholder[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [savingCode, setSavingCode] = useState('');
  const [msg, setMsg] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');

  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const r = await apiFetch<{ templates: WhatsAppTemplate[]; placeholders: Placeholder[] }>(
        '/api/whatsapp/templates'
      );
      setTemplates(r.templates || []);
      setPlaceholders(r.placeholders || []);
      setDrafts(Object.fromEntries((r.templates || []).map((t) => [t.code, t.bodyAr])));
      setEnabled(Object.fromEntries((r.templates || []).map((t) => [t.code, t.isEnabled])));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (code: string) => {
    setSavingCode(code);
    setMsg((m) => ({ ...m, [code]: '' }));
    try {
      const r = await apiFetch<{ template: WhatsAppTemplate }>(`/api/whatsapp/templates/${code}`, {
        method: 'PUT',
        body: JSON.stringify({ bodyAr: drafts[code], isEnabled: enabled[code] })
      });
      setTemplates((ts) => ts.map((t) => (t.code === code ? r.template : t)));
      setMsg((m) => ({ ...m, [code]: ar ? 'تم الحفظ ✓' : 'Saved ✓' }));
    } catch (e) {
      setMsg((m) => ({ ...m, [code]: (e as Error).message }));
    } finally {
      setSavingCode('');
    }
  };

  if (loading) return <div className="text-sm text-slate-500 p-4">{ar ? 'جاري التحميل...' : 'Loading...'}</div>;
  if (err) return <div className="text-sm text-rose-600 p-4">{err}</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <MessageCircle className="w-5 h-5 text-emerald-600" />
        <h3 className="font-extrabold text-sm">{ar ? 'قوالب رسائل واتساب للنزيل' : 'Guest WhatsApp templates'}</h3>
        <InfoBang
          text={
            ar
              ? 'الرسائل تتولّد تلقائيًا في طابور «واتساب النزلاء» عند تأكيد الحجز وقبل الوصول وبعد المغادرة، لكن الإرسال يدوي دائمًا: موظف الاستقبال يضغط زر الإرسال فيفتح واتساب والرسالة جاهزة، وهو يضغط إرسال بنفسه. لا توجد خدمة مدفوعة ولا إرسال تلقائي. إيقاف قالب يعني أن رسائله تُسجَّل «متخطاة» بسبب واضح بدل أن تختفي.'
              : 'Messages are generated automatically into the WhatsApp queue on booking confirmation, before arrival and after departure, but sending is always manual: reception taps send, WhatsApp opens prefilled, and he presses send himself. No paid API, nothing auto-sent.'
          }
        />
      </div>

      <div className="flex flex-wrap gap-1.5 items-center text-[11px]">
        <span className="font-bold text-slate-500">{ar ? 'متغيرات تُستبدل تلقائيًا ببيانات الحجز — اكتبها داخل النص كما هي:' : 'Placeholders:'}</span>
        {placeholders.map((p) => (
          <span key={p.token} className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-mono" dir="ltr">
            {p.token} <span className="font-sans">{p.labelAr}</span>
          </span>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        {templates.map((t) => (
          <div key={t.code} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-extrabold text-sm">{t.nameAr}</span>
              <label className="flex items-center gap-1.5 text-[11px] font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(enabled[t.code])}
                  disabled={!canEdit}
                  onChange={(e) => setEnabled((s) => ({ ...s, [t.code]: e.target.checked }))}
                  className="accent-emerald-600 w-4 h-4"
                />
                {enabled[t.code] ? (ar ? 'مفعّل' : 'On') : ar ? 'موقوف' : 'Off'}
              </label>
            </div>
            <textarea
              value={drafts[t.code] ?? ''}
              disabled={!canEdit}
              onChange={(e) => setDrafts((d) => ({ ...d, [t.code]: e.target.value }))}
              rows={8}
              dir="rtl"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-2 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-60"
            />
            <div className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/40 p-2">
              <div className="text-[10px] font-extrabold text-emerald-700 dark:text-emerald-300 mb-1">
                {ar ? 'معاينة ببيانات مثال (ليست بيانات حقيقية):' : 'Preview with sample data:'}
              </div>
              <pre className="whitespace-pre-wrap text-[11px] leading-relaxed font-sans">{preview(drafts[t.code] ?? '')}</pre>
            </div>
            {canEdit && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void save(t.code)}
                  disabled={savingCode === t.code}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-extrabold flex items-center gap-1 hover:bg-emerald-500 disabled:opacity-50"
                >
                  {savingCode === t.code ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
                  {ar ? 'حفظ القالب' : 'Save template'}
                </button>
                {msg[t.code] && (
                  <span className={`text-[11px] font-bold ${msg[t.code].includes('✓') ? 'text-emerald-600' : 'text-rose-600'}`}>
                    {msg[t.code]}
                  </span>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {!canEdit && (
        <p className="text-[11px] text-slate-500">
          {ar ? 'التعديل من صلاحية المدير (whatsapp.templates.manage).' : 'Editing requires whatsapp.templates.manage.'}
        </p>
      )}
    </div>
  );
};
