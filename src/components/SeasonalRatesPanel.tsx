import React, { useEffect, useState } from 'react';
import { CalendarRange, Pencil, Plus, Trash2, TriangleAlert, X } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

/**
 * Seasonal rates & offers (الأسعار الموسمية والعروض, migration 073) —
 * Settings tab, admin.settings writes. A rule adjusts the standard
 * nightly rate per night inside its date range; the booking wizard
 * applies it automatically and shows the per-night breakdown.
 * Existing bookings never change. Overlaps warn, never block:
 * specific room type > higher priority > narrower range > newest.
 */

interface SeasonalRule {
  id: number;
  name_ar: string;
  name_en: string;
  start_date: string;
  end_date: string;
  adjustment_type: 'PERCENT' | 'FIXED';
  adjustment_value: number;
  room_type_id: number | null;
  room_type_name_ar: string | null;
  priority: number;
  is_active: boolean | number;
  notes: string;
}

interface RoomTypeOption {
  id: number;
  name_ar: string;
  name_en: string;
  base_rate: number;
}

interface OverlapWarning {
  ruleId: number;
  ruleNameAr: string;
  messageAr: string;
}

const EXPLAIN_AR =
  'قاعدة موسمية ترفع أو تخفض سعر الليلة القياسي تلقائيًا في الحجوزات الجديدة، ليلةً بليلة: الحجز الذي يعبر نهاية الموسم يُسعَّر كل جزء بسعره، ويظهر التفصيل في معالج الحجز. ' +
  'عند تداخل قاعدتين يكسب الأخصّ بنوع الغرفة، ثم الأعلى أولوية، ثم الأضيق فترة، ثم الأحدث. ' +
  'الحجوزات القائمة لا تتغير أبدًا، والسعر المكتوب يدويًا وسعر القنوات (بوكنج) وسعر السويت الكامل لا يتأثرون. ' +
  'خصم ١٠٠٪ ممنوع حتى لا تصبح الليلة مجانية.';
const EXPLAIN_EN =
  'A seasonal rule raises or lowers the standard nightly rate automatically on new bookings, night by night: a stay crossing a season boundary prices each part at its own rate, with the breakdown shown in the booking wizard. ' +
  'On overlap the room-type-specific rule wins, then higher priority, then the narrower range, then the newest. ' +
  'Existing bookings never change; typed prices, channel rates and whole-suite prices are untouched. A 100% discount is refused so a night never becomes free.';

export const SeasonalRatesPanel: React.FC<{ lang: Lang; canEdit: boolean; baseCurrency: string }> = ({ lang, canEdit, baseCurrency }) => {
  const ar = lang === 'ar';
  const [rules, setRules] = useState<SeasonalRule[]>([]);
  const [roomTypes, setRoomTypes] = useState<RoomTypeOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<OverlapWarning[]>([]);
  const [savedMsg, setSavedMsg] = useState('');
  const [editing, setEditing] = useState<SeasonalRule | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    nameAr: '',
    startDate: '',
    endDate: '',
    direction: 'INCREASE' as 'INCREASE' | 'DISCOUNT',
    adjustmentType: 'PERCENT' as 'PERCENT' | 'FIXED',
    value: '',
    roomTypeId: '',
    priority: '0',
    isActive: true,
    notes: ''
  });

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const d = await apiFetch<{ rules: SeasonalRule[]; roomTypes: RoomTypeOption[] }>('/api/settings/seasonal-rates');
      setRules(d.rules || []);
      setRoomTypes(d.roomTypes || []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  const openNew = () => {
    setForm({ nameAr: '', startDate: '', endDate: '', direction: 'INCREASE', adjustmentType: 'PERCENT', value: '', roomTypeId: '', priority: '0', isActive: true, notes: '' });
    setEditing('new');
  };
  const openEdit = (r: SeasonalRule) => {
    setForm({
      nameAr: r.name_ar,
      startDate: r.start_date,
      endDate: r.end_date,
      direction: Number(r.adjustment_value) >= 0 ? 'INCREASE' : 'DISCOUNT',
      adjustmentType: r.adjustment_type,
      value: String(Math.abs(Number(r.adjustment_value))),
      roomTypeId: r.room_type_id ? String(r.room_type_id) : '',
      priority: String(r.priority ?? 0),
      isActive: r.is_active === true || Number(r.is_active) === 1,
      notes: r.notes || ''
    });
    setEditing(r);
  };

  const signedValue = () => {
    const v = Math.abs(Number(form.value) || 0);
    return form.direction === 'DISCOUNT' ? -v : v;
  };

  /** Worked example on the covered type's base rate (or the cheapest). */
  const example = () => {
    const covered = form.roomTypeId
      ? roomTypes.filter((t) => t.id === Number(form.roomTypeId))
      : roomTypes;
    if (covered.length === 0 || !form.value) return null;
    const t = covered.reduce((a, b) => (Number(a.base_rate) <= Number(b.base_rate) ? a : b));
    const base = Number(t.base_rate);
    const v = signedValue();
    const rate = form.adjustmentType === 'PERCENT' ? base * (1 + v / 100) : base + v;
    return { typeName: ar ? t.name_ar : t.name_en, base, rate: Math.round(rate * 100) / 100 };
  };

  const save = async () => {
    setSaving(true);
    setError('');
    setWarnings([]);
    setSavedMsg('');
    try {
      const body = {
        nameAr: form.nameAr.trim(),
        startDate: form.startDate,
        endDate: form.endDate,
        adjustmentType: form.adjustmentType,
        adjustmentValue: signedValue(),
        roomTypeId: form.roomTypeId ? Number(form.roomTypeId) : null,
        priority: Number(form.priority) || 0,
        isActive: form.isActive,
        notes: form.notes
      };
      const res = editing === 'new'
        ? await apiFetch<{ rule: SeasonalRule; warnings: OverlapWarning[] }>('/api/settings/seasonal-rates', { method: 'POST', body: JSON.stringify(body) })
        : await apiFetch<{ rule: SeasonalRule; warnings: OverlapWarning[] }>(`/api/settings/seasonal-rates/${(editing as SeasonalRule).id}`, { method: 'PATCH', body: JSON.stringify(body) });
      setWarnings(res.warnings || []);
      setSavedMsg(ar ? `تم حفظ «${res.rule.name_ar}» — تسري على الحجوزات الجديدة فقط.` : `Saved “${res.rule.name_en}” — applies to new bookings only.`);
      setEditing(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (r: SeasonalRule) => {
    if (!window.confirm(ar ? `حذف «${r.name_ar}»؟ الحجوزات القائمة لن تتغير.` : `Delete “${r.name_en}”? Existing bookings will not change.`)) return;
    setError('');
    try {
      await apiFetch(`/api/settings/seasonal-rates/${r.id}`, { method: 'DELETE' });
      setSavedMsg(ar ? `تم حذف «${r.name_ar}».` : `Deleted “${r.name_en}”.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const ruleLabel = (r: SeasonalRule) => {
    const v = Number(r.adjustment_value);
    const sign = v > 0 ? '+' : '';
    return r.adjustment_type === 'PERCENT' ? `${sign}${v}٪` : `${sign}${fmtMoney(v, baseCurrency)}`;
  };
  const ex = example();

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
      <div className="flex items-center justify-between mb-2">
        <h2 className="font-extrabold text-sm flex items-center gap-2">
          <CalendarRange className="w-4 h-4 text-amber-500" />
          {ar ? 'الأسعار الموسمية والعروض' : 'Seasonal rates & offers'}
          <span className="relative group inline-flex">
            <span
              tabIndex={0}
              title={ar ? EXPLAIN_AR : EXPLAIN_EN}
              aria-label={ar ? EXPLAIN_AR : EXPLAIN_EN}
              className="w-4 h-4 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 text-[10px] font-extrabold flex items-center justify-center cursor-help"
            >
              !
            </span>
            <span className="hidden group-hover:block group-focus-within:block absolute z-20 top-5 start-0 w-72 p-2.5 rounded-lg bg-slate-900 text-white text-[11px] leading-relaxed shadow-xl">
              {ar ? EXPLAIN_AR : EXPLAIN_EN}
            </span>
          </span>
        </h2>
        {canEdit && (
          <button onClick={openNew} className="btn-primary !py-1.5 !px-3 !text-xs flex items-center gap-1">
            <Plus className="w-3.5 h-3.5" /> {ar ? 'موسم / عرض جديد' : 'New season / offer'}
          </button>
        )}
      </div>
      <p className="text-xs text-slate-500 mb-3">
        {ar
          ? 'زيادة موسم ذروة أو خصم عرض، بنسبة أو مبلغ، لكل أنواع الغرف أو نوع واحد — تُطبَّق تلقائيًا ليلةً بليلة في الحجوزات الجديدة.'
          : 'Peak-season increase or offer discount, percent or fixed, for all room types or one — applied automatically night by night on new bookings.'}
      </p>

      {savedMsg && <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold mb-2">{savedMsg}</div>}
      {warnings.length > 0 && (
        <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold mb-2 space-y-1">
          {warnings.map((w) => (
            <div key={w.ruleId} className="flex items-start gap-1.5">
              <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" /> <span>{ar ? w.messageAr : `Overlaps “${w.ruleNameAr}” — specific type, then priority, decides the winner.`}</span>
            </div>
          ))}
        </div>
      )}
      {error && <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-xs font-semibold mb-2">{error}</div>}

      {loading ? (
        <p className="text-xs text-slate-500">{ar ? 'جارٍ التحميل…' : 'Loading…'}</p>
      ) : rules.length === 0 ? (
        <p className="text-xs text-slate-500">{ar ? 'لا توجد قواعد موسمية بعد — الأسعار القياسية كما هي.' : 'No seasonal rules yet — standard rates apply as-is.'}</p>
      ) : (
        <div className="space-y-1.5">
          {rules.map((r) => {
            const active = r.is_active === true || Number(r.is_active) === 1;
            const discount = Number(r.adjustment_value) < 0;
            return (
              <div key={r.id} className={`flex flex-wrap items-center gap-2 p-2.5 rounded-lg border text-xs ${active ? 'border-slate-200 dark:border-slate-700' : 'border-slate-100 dark:border-slate-800 opacity-55'}`}>
                <span className="font-extrabold">{ar ? r.name_ar : r.name_en}</span>
                <span className={`px-1.5 py-0.5 rounded-full font-bold ${discount ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300' : 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300'}`}>
                  {ruleLabel(r)}
                </span>
                <span className="text-slate-500">{r.start_date} ← {r.end_date}</span>
                <span className="text-slate-500">{r.room_type_id ? (ar ? r.room_type_name_ar : roomTypes.find((t) => t.id === r.room_type_id)?.name_en) : (ar ? 'كل أنواع الغرف' : 'All room types')}</span>
                <span className="text-slate-400">{ar ? `أولوية ${r.priority}` : `priority ${r.priority}`}</span>
                {!active && <span className="text-slate-400 font-bold">{ar ? 'موقوفة' : 'Off'}</span>}
                {canEdit && (
                  <span className="ms-auto flex items-center gap-1">
                    <button onClick={() => openEdit(r)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800" title={ar ? 'تعديل' : 'Edit'}><Pencil className="w-3.5 h-3.5" /></button>
                    <button onClick={() => void remove(r)} className="p-1.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/50 text-rose-600" title={ar ? 'حذف' : 'Delete'}><Trash2 className="w-3.5 h-3.5" /></button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setEditing(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[85vh] overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-extrabold">{editing === 'new' ? (ar ? 'موسم / عرض جديد' : 'New season / offer') : (ar ? `تعديل «${(editing as SeasonalRule).name_ar}»` : 'Edit rule')}</h3>
              <button onClick={() => setEditing(null)} className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-3 text-xs">
              <label className="block">
                <span className="block font-semibold mb-1">{ar ? 'الاسم (يظهر للاستقبال في تفصيل السعر)' : 'Name (shown to the desk in the price breakdown)'}</span>
                <input className="input w-full" value={form.nameAr} onChange={(e) => setForm({ ...form, nameAr: e.target.value })} placeholder={ar ? 'مثال: موسم الذروة — رأس السنة / عرض الشتاء' : 'e.g. Peak season / Winter offer'} />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'أول ليلة' : 'First night'}</span>
                  <input type="date" className="input w-full" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
                </label>
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'آخر ليلة (شاملة)' : 'Last night (inclusive)'}</span>
                  <input type="date" className="input w-full" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
                </label>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'زيادة أم خصم؟' : 'Increase or discount?'}</span>
                  <select className="input w-full" value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as 'INCREASE' | 'DISCOUNT' })}>
                    <option value="INCREASE">{ar ? 'زيادة (ذروة)' : 'Increase (peak)'}</option>
                    <option value="DISCOUNT">{ar ? 'خصم (عرض)' : 'Discount (offer)'}</option>
                  </select>
                </label>
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'نسبة أم مبلغ؟' : 'Percent or fixed?'}</span>
                  <select className="input w-full" value={form.adjustmentType} onChange={(e) => setForm({ ...form, adjustmentType: e.target.value as 'PERCENT' | 'FIXED' })}>
                    <option value="PERCENT">{ar ? 'نسبة ٪' : 'Percent %'}</option>
                    <option value="FIXED">{ar ? `مبلغ ثابت (${baseCurrency})` : `Fixed (${baseCurrency})`}</option>
                  </select>
                </label>
                <label className="block">
                  <span className="block font-semibold mb-1">{form.adjustmentType === 'PERCENT' ? (ar ? 'النسبة ٪' : 'Percent %') : (ar ? 'المبلغ / ليلة' : 'Amount / night')}</span>
                  <input type="number" min="0" step="0.01" className="input w-full" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} placeholder={form.adjustmentType === 'PERCENT' ? '20' : '300'} />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'ينطبق على' : 'Applies to'}</span>
                  <select className="input w-full" value={form.roomTypeId} onChange={(e) => setForm({ ...form, roomTypeId: e.target.value })}>
                    <option value="">{ar ? 'كل أنواع الغرف' : 'All room types'}</option>
                    {roomTypes.map((t) => (
                      <option key={t.id} value={t.id}>{(ar ? t.name_ar : t.name_en)} — {fmtMoney(Number(t.base_rate), baseCurrency)}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="block font-semibold mb-1">{ar ? 'الأولوية عند التعارض (الأعلى يكسب)' : 'Priority on conflict (higher wins)'}</span>
                  <input type="number" step="1" className="input w-full" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} />
                </label>
              </div>
              {ex && (
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 font-semibold">
                  {ar
                    ? `مثال: «${ex.typeName}» ليلتها ${fmtMoney(ex.base, baseCurrency)} تصبح ${fmtMoney(ex.rate, baseCurrency)} في ليالي هذا الموسم.`
                    : `Example: “${ex.typeName}” at ${fmtMoney(ex.base, baseCurrency)}/night becomes ${fmtMoney(ex.rate, baseCurrency)} on this season's nights.`}
                </div>
              )}
              <label className="flex items-center gap-2 font-semibold">
                <input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} />
                {ar ? 'مفعّلة (تُطبَّق على الحجوزات الجديدة)' : 'Active (applies to new bookings)'}
              </label>
              <p className="text-slate-500">{ar ? 'الحجوزات القائمة لا تتغير. خصم ١٠٠٪ أو قيمة صفر مرفوضة حتى لا تصبح الليلة مجانية أو بلا أثر.' : 'Existing bookings never change. A 100% discount or a zero value is refused.'}</p>
              {error && <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 font-semibold">{error}</div>}
              <div className="flex gap-2 pt-1">
                <button onClick={() => void save()} disabled={saving} className="btn-primary !text-xs disabled:opacity-40">{saving ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : (ar ? 'حفظ' : 'Save')}</button>
                <button onClick={() => setEditing(null)} className="px-3 py-1.5 rounded-lg border text-xs font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
