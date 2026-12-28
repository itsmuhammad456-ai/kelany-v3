import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { errMessage } from './HrShared';

/**
 * «ما تعلمه أسترو» — manager / system-admin only (server re-checks).
 * Review everything Astro learned, classified and dated with its
 * source: approve/reject employee proposals, edit, disable/enable,
 * delete, teach directly, clear all with explicit confirmation,
 * aggregate patterns + improvement suggestions, and the audit trail.
 * Learning never changes money, prices or permissions.
 */

interface LearningItem {
  id: number; kind: string; category: string; subject: string;
  fromText: string; toText: string; claimedValue: number | null;
  status: string; scope: string; source: string;
  taughtBy: string; taughtByRole: string; reviewedBy: string;
  createdAt: string; updatedAt: string | null;
}

const CATEGORIES: Array<{ id: string; ar: string }> = [
  { id: '', ar: 'الكل' },
  { id: 'TERMINOLOGY', ar: 'مصطلحات وأسماء' },
  { id: 'UNDERSTANDING', ar: 'أخطاء فهم متكررة' },
  { id: 'PREFERENCE', ar: 'تفضيلات الرد' },
  { id: 'OPERATING_RULE', ar: 'قواعد تشغيل' },
  { id: 'MONEY_DISPUTE', ar: 'تصحيحات مالية متنازع عليها' },
  { id: 'NOTE', ar: 'ملاحظات' }
];

const STATUS_AR: Record<string, string> = {
  ACTIVE: 'مفعّلة', PENDING: 'بانتظار اعتمادك', DISABLED: 'موقوفة',
  REJECTED: 'مرفوضة', SUPERSEDED: 'مستبدلة', RESOLVED: 'محسومة'
};
const KIND_AR: Record<string, string> = {
  ALIAS: 'اسم/تسمية', INTERPRETATION: 'تفسير', PREFERENCE: 'تفضيل رد',
  OPERATING_RULE: 'قاعدة تشغيل', MONEY_DISPUTE: 'تصحيح مالي', OTHER: 'ملاحظة'
};
const SOURCE_AR: Record<string, string> = {
  CHAT: 'من المحادثة', FEEDBACK: 'من تغذية راجعة صح/غلط', MANAGER_PAGE: 'من الصفحة دي'
};

function itemText(i: LearningItem): string {
  if (i.kind === 'ALIAS' || i.kind === 'INTERPRETATION') return `«${i.fromText}» = «${i.toText}»`;
  if (i.kind === 'PREFERENCE') {
    return i.subject === 'address' ? `النداء: «${i.toText}»` : i.toText === 'brief' ? 'رد مختصر' : 'رد مفصّل';
  }
  if (i.kind === 'OPERATING_RULE') return i.toText;
  if (i.kind === 'MONEY_DISPUTE') {
    return `«${i.subject}»${i.claimedValue !== null ? ` — الرقم المدّعى: ${i.claimedValue.toLocaleString('en-US')}` : ''} (الرقم الحي ما بيتغيّرش)`;
  }
  return i.subject || i.toText || 'ملاحظة';
}

export const AssistantLearningPanel: React.FC<{ lang: 'ar' | 'en' }> = () => {
  const [items, setItems] = useState<LearningItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(true);
  const [patterns, setPatterns] = useState<{ suggestions: string[]; guestPatterns: Array<{ labelAr: string; count: number }>; questionPatterns: Array<{ intent: string; roleCode: string; count: number }> } | null>(null);
  const [audit, setAudit] = useState<Array<{ id: number; action: string; detail: string; actor: string; createdAt: string }>>([]);
  const [editItem, setEditItem] = useState<LearningItem | null>(null);
  const [editForm, setEditForm] = useState({ fromText: '', toText: '', subject: '' });
  const [teach, setTeach] = useState({ kind: 'INTERPRETATION', fromText: '', toText: '' });
  const [clearText, setClearText] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (category) params.set('category', category);
      if (status) params.set('status', status);
      const r = await apiFetch<{ items: LearningItem[]; counts: Record<string, number> }>(
        `/api/assistant/learning?${params.toString()}`
      );
      setItems(r.items || []);
      setCounts(r.counts || {});
      const [p, a] = await Promise.all([
        apiFetch<typeof patterns>('/api/assistant/learning/patterns').catch(() => null),
        apiFetch<{ items: typeof audit }>('/api/assistant/learning/audit').catch(() => ({ items: [] }))
      ]);
      setPatterns(p);
      setAudit(a.items || []);
      setError('');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, [q, category, status]);

  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>, okMsg: string) => {
    try {
      await fn();
      setMsg(okMsg);
      setError('');
      await load();
    } catch (e) {
      setError(errMessage(e));
    }
  };

  const patch = (id: number, action: string, extra: Record<string, unknown> = {}) =>
    apiFetch(`/api/assistant/learning/${id}`, { method: 'PATCH', body: JSON.stringify({ action, ...extra }) });

  const pending = counts.PENDING || 0;

  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
        <h2 className="font-extrabold text-sm mb-1">ما تعلمه أسترو</h2>
        <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
          دي ذاكرة تعلّم المساعد — للمدير ومدير النظام بس. تعليمك بيطبق على طول،
          وتعليم أي موظف بيبقى <b>اقتراح معلّق</b> لحد ما تعتمده هنا، والنزيل ما بيعلّمش أبدًا.
          التعلم ما بيغيّرش مال ولا قيود ولا أسعار ولا صلاحيات — الأرقام دايمًا من الدفتر الحي.
          {pending > 0 && <span className="text-amber-700 dark:text-amber-300 font-bold"> عندك {pending} اقتراح بانتظار اعتمادك.</span>}
        </p>
        {msg && <div className="mt-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">{msg}</div>}
        {error && <div className="mt-2 text-xs font-bold text-rose-700 dark:text-rose-300">{error}</div>}

        <div className="mt-3 flex flex-wrap gap-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="دوّر في اللي تعلمه…"
            className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800"
          />
          <select value={category} onChange={(e) => setCategory(e.target.value)} className="px-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800">
            {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.ar}</option>)}
          </select>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="px-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800">
            <option value="">كل الحالات</option>
            {Object.entries(STATUS_AR).map(([k, v]) => <option key={k} value={k}>{v}{counts[k] ? ` (${counts[k]})` : ''}</option>)}
          </select>
        </div>

        {loading ? (
          <div className="text-xs text-slate-400 mt-4">جارٍ التحميل…</div>
        ) : items.length === 0 ? (
          <div className="text-xs text-slate-400 mt-4">مفيش حاجة متعلمة في التصنيف ده لسه.</div>
        ) : (
          <div className="mt-3 space-y-2">
            {items.map((i) => (
              <div key={i.id} className={`rounded-xl border p-3 ${i.status === 'PENDING' ? 'border-amber-300 dark:border-amber-700 bg-amber-50/60 dark:bg-amber-950/20' : 'border-slate-200 dark:border-slate-700'}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800">{KIND_AR[i.kind] || i.kind}</span>
                  <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${i.status === 'ACTIVE' ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-200' : i.status === 'PENDING' ? 'bg-amber-200 dark:bg-amber-900 text-amber-900 dark:text-amber-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'}`}>
                    {STATUS_AR[i.status] || i.status}
                  </span>
                  <span className="text-sm font-bold flex-1 min-w-[200px]">{itemText(i)}</span>
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  علّمه: {i.taughtBy || '—'}{i.taughtByRole ? ` (${i.taughtByRole})` : ''} • {SOURCE_AR[i.source] || i.source} • {String(i.createdAt).slice(0, 10)}
                  {i.reviewedBy ? ` • راجعه: ${i.reviewedBy}` : ''}
                </div>
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {i.status === 'PENDING' && (
                    <>
                      <button className="btn-primary !text-[11px] !px-2.5 !py-1" onClick={() => act(() => patch(i.id, 'approve'), 'اعتمدت الاقتراح — بقى بيطبق من دلوقتي.')}>اعتماد ✓</button>
                      <button className="btn-secondary !text-[11px] !px-2.5 !py-1" onClick={() => act(() => patch(i.id, 'reject'), 'رفضت الاقتراح — مش هيطبق.')}>رفض</button>
                    </>
                  )}
                  {i.status === 'ACTIVE' && (
                    <button className="btn-secondary !text-[11px] !px-2.5 !py-1" onClick={() => act(() => patch(i.id, 'disable'), 'وقفت العنصر — أسترو مش هيستخدمه لحد ما تفعّله.')}>إيقاف</button>
                  )}
                  {i.status === 'DISABLED' && (
                    <button className="btn-primary !text-[11px] !px-2.5 !py-1" onClick={() => act(() => patch(i.id, 'enable'), 'فعّلت العنصر تاني.')}>تفعيل</button>
                  )}
                  <button
                    className="btn-secondary !text-[11px] !px-2.5 !py-1"
                    onClick={() => { setEditItem(i); setEditForm({ fromText: i.fromText, toText: i.toText, subject: i.subject }); }}
                  >تعديل</button>
                  <button
                    className="btn-secondary !text-[11px] !px-2.5 !py-1 !text-rose-700"
                    onClick={() => { if (window.confirm('تحذف العنصر ده من ذاكرة أسترو نهائيًا؟')) void act(() => apiFetch(`/api/assistant/learning/${i.id}`, { method: 'DELETE' }), 'حذفت العنصر من الذاكرة.'); }}
                  >حذف</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
        <h3 className="font-extrabold text-sm mb-2">علّم أسترو بنفسك</h3>
        <div className="flex flex-wrap gap-2">
          <select value={teach.kind} onChange={(e) => setTeach({ ...teach, kind: e.target.value })} className="px-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800">
            <option value="INTERPRETATION">مصطلح ومعناه</option>
            <option value="ALIAS">اسم بديل</option>
            <option value="OPERATING_RULE">قاعدة تشغيل</option>
          </select>
          {teach.kind !== 'OPERATING_RULE' && (
            <input value={teach.fromText} onChange={(e) => setTeach({ ...teach, fromText: e.target.value })} placeholder="لما أقول…" className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800" />
          )}
          <input
            value={teach.toText}
            onChange={(e) => setTeach({ ...teach, toText: e.target.value })}
            placeholder={teach.kind === 'OPERATING_RULE' ? 'قاعدة التشغيل (من غير مال/أسعار/صلاحيات)' : 'قصدي…'}
            className="flex-1 min-w-[220px] px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800"
          />
          <button
            className="btn-primary !text-xs"
            onClick={() => act(
              () => apiFetch('/api/assistant/learning', { method: 'POST', body: JSON.stringify(teach) }),
              'علّمت أسترو — بيطبق من دلوقتي، حسب ما علمتني قبل كده.'
            )}
          >علّم</button>
        </div>
      </div>

      {patterns && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <h3 className="font-extrabold text-sm mb-1">أنماط التشغيل واقتراحات تحسين</h3>
          <p className="text-[11px] text-slate-500 mb-2">أعداد مجمعة بس — من غير أي بيانات شخصية. الاقتراحات ما بتتنفذش لوحدها.</p>
          {patterns.guestPatterns.length > 0 && (
            <div className="text-xs mb-2">
              <b>طلبات النزلاء (آخر 30 يوم):</b>{' '}
              {patterns.guestPatterns.map((g) => `${g.labelAr}: ${g.count}`).join(' • ')}
            </div>
          )}
          {patterns.questionPatterns.length > 0 && (
            <div className="text-xs mb-2">
              <b>أكتر أسئلة الموظفين تكرارًا:</b>{' '}
              {patterns.questionPatterns.slice(0, 8).map((x) => `${x.intent} (${x.roleCode}): ${x.count}`).join(' • ')}
            </div>
          )}
          <ul className="text-xs space-y-1 list-disc ps-4">
            {patterns.suggestions.map((s, idx) => <li key={idx}>{s}</li>)}
          </ul>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
        <h3 className="font-extrabold text-sm mb-2">سجل تدقيق التعلم</h3>
        {audit.length === 0 ? (
          <div className="text-xs text-slate-400">مفيش تغييرات مسجلة لسه.</div>
        ) : (
          <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-300 max-h-56 overflow-y-auto">
            {audit.map((a) => (
              <div key={a.id}>{String(a.createdAt).slice(0, 16).replace('T', ' ')} — {a.actor || '—'}: {a.action} — {a.detail}</div>
            ))}
          </div>
        )}
        <div className="mt-4 pt-3 border-t border-rose-200 dark:border-rose-900">
          <div className="text-xs font-bold text-rose-700 dark:text-rose-300 mb-1">مسح ذاكرة التعلم كلها</div>
          <div className="flex flex-wrap gap-2">
            <input
              value={clearText}
              onChange={(e) => setClearText(e.target.value)}
              placeholder="اكتب: امسح كل ما تعلمه أسترو"
              className="px-3 py-1.5 text-xs rounded-lg border border-rose-300 dark:border-rose-800 bg-white dark:bg-slate-800 min-w-[260px]"
            />
            <button
              className="btn-secondary !text-xs !text-rose-700"
              onClick={() => act(
                () => apiFetch('/api/assistant/learning/clear', { method: 'POST', body: JSON.stringify({ confirm: clearText }) }),
                'مسحت ذاكرة التعلم كلها.'
              )}
            >مسح كامل</button>
          </div>
        </div>
      </div>

      {editItem && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setEditItem(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-extrabold mb-3">تعديل عنصر التعلم</h3>
            <div className="space-y-2">
              <label className="block text-xs font-bold">المصطلح / الاسم
                <input value={editForm.fromText} onChange={(e) => setEditForm({ ...editForm, fromText: e.target.value })} className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800" />
              </label>
              <label className="block text-xs font-bold">المعنى / القاعدة
                <input value={editForm.toText} onChange={(e) => setEditForm({ ...editForm, toText: e.target.value })} className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800" />
              </label>
            </div>
            <div className="flex gap-2 mt-4">
              <button
                className="btn-primary !text-xs"
                onClick={async () => {
                  await act(() => patch(editItem.id, 'edit', editForm), 'عدّلت العنصر.');
                  setEditItem(null);
                }}
              >حفظ</button>
              <button className="btn-secondary !text-xs" onClick={() => setEditItem(null)}>إلغاء</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
