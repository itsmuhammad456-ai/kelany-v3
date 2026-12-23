import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Check, Monitor, Pencil, RefreshCw, Send, Smartphone, Trash2 } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { ModalShell, btnDanger, btnGhost, btnGold, btnNavy, errMessage, field, inputCls } from '../components/HrShared';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Pagination, paginate, usePagination } from '../components/Pagination';
import { relativeTime } from '../lib/notifications';
import {
  currentDeviceId,
  defaultDeviceName,
  deleteDevice,
  detectDeviceType,
  isInstalledPwa,
  isIosNotInstalled,
  isPushSupported,
  listDevices,
  pushPermission,
  subscribeCurrentDevice,
  syncCurrentSubscription,
  testDevice,
  updateDevice,
  type PushDevice
} from '../lib/pushClient';

/**
 * My Devices & phone notifications (/my_devices).
 * Status card (support + browser permission), one enable button that
 * opens a naming popup (type is auto-detected: phone / computer),
 * and the device list: name, type icon, browser, last activity,
 * enable toggle, rename popup, delete confirm popup, test push per
 * device. No scrolling: pagination once there are more than 8.
 */

const PER_PAGE = 8;

export const MyDevicesPage: React.FC<{
  lang: Lang;
  user: UserSession;
  onNavigate: (r: RouteKey) => void;
}> = ({ lang, user: _user, onNavigate }) => {
  const ar = lang === 'ar';
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [nameModal, setNameModal] = useState(false);
  const [deviceName, setDeviceName] = useState('');
  const [renameTarget, setRenameTarget] = useState<PushDevice | null>(null);
  const [renameName, setRenameName] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<PushDevice | null>(null);

  const supported = isPushSupported();
  const permission = pushPermission();
  const iosBlocked = isIosNotInstalled();
  const myDeviceId = currentDeviceId();
  const pager = usePagination(devices.length, PER_PAGE, devices.length);
  const pageDevices = paginate(devices, pager.page, PER_PAGE);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setDevices(await listDevices());
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Heal a rotated subscription first, then show the true list.
    void syncCurrentSubscription().finally(() => void load());
  }, [load]);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(''), 6000);
  };

  const openEnable = () => {
    setDeviceName(defaultDeviceName(detectDeviceType()));
    setNameModal(true);
  };

  const doSubscribe = async () => {
    setBusy(true);
    setError('');
    try {
      await subscribeCurrentDevice(deviceName);
      setNameModal(false);
      await load();
      flash(ar ? 'تم تفعيل الإشعارات على هذا الجهاز — ستصلك التنبيهات على هاتفك حتى والصفحة مغلقة.' : 'Push enabled on this device.');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const doRename = async () => {
    if (!renameTarget) return;
    const name = renameName.trim();
    if (!name) return;
    setBusy(true);
    try {
      await updateDevice(renameTarget.id, { deviceName: name });
      setRenameTarget(null);
      await load();
      flash(ar ? 'تم تغيير اسم الجهاز.' : 'Device renamed.');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const doToggle = async (d: PushDevice) => {
    setBusy(true);
    try {
      await updateDevice(d.id, { enabled: !d.enabled });
      await load();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deleteDevice(deleteTarget.id);
      setDeleteTarget(null);
      await load();
      flash(ar ? 'تم حذف الجهاز — لن تصله إشعارات بعد الآن.' : 'Device removed.');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const doTest = async (d: PushDevice) => {
    setBusy(true);
    setError('');
    try {
      await testDevice(d.id);
      flash(ar ? `تم إرسال إشعار تجريبي إلى «${d.deviceName}» — سيصل خلال ثوانٍ إن كان الجهاز متصلًا.` : `Test notification sent to ${d.deviceName}.`);
    } catch (e) {
      setError(errMessage(e));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const permissionChip = () => {
    if (permission === 'granted')
      return { cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300', label: ar ? 'ممنوح — الإشعارات تعمل' : 'Granted' };
    if (permission === 'denied')
      return { cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300', label: ar ? 'مرفوض من المتصفح' : 'Denied in browser' };
    return { cls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300', label: ar ? 'لم يُطلب بعد' : 'Not asked yet' };
  };
  const perm = permissionChip();

  return (
    <div className="h-full min-h-0 flex flex-col gap-2">
      {/* Header */}
      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <span className="w-8 h-8 rounded-lg bg-[#0d2a45] text-amber-400 flex items-center justify-center">
            <Smartphone className="w-4 h-4" />
          </span>
          <h1 className="text-base font-extrabold">{ar ? 'أجهزتي وإشعارات الهاتف' : 'My devices & phone notifications'}</h1>
          <HelpTip text={HELP.myDevices} label="شرح: أجهزتي وإشعارات الهاتف" />
        </div>
        <div className="ms-auto flex items-center gap-1.5">
          <button
            onClick={() => onNavigate('notifications')}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
          >
            <Bell className="w-3.5 h-3.5" />
            {ar ? 'مركز الإشعارات' : 'Notification center'}
          </button>
          <button
            onClick={load}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {ar ? 'تحديث' : 'Refresh'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="shrink-0 p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0" /> {notice}
        </div>
      )}
      {error && (
        <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-xs font-semibold">{error}</div>
      )}

      {/* Status card */}
      <div className="shrink-0 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-bold">{ar ? 'دعم المتصفح:' : 'Browser support:'}</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${supported ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'}`}>
            {supported ? (ar ? 'يدعم إشعارات الهاتف' : 'Supported') : (ar ? 'لا يدعم' : 'Not supported')}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="font-bold">{ar ? 'الإذن:' : 'Permission:'}</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${perm.cls}`}>{perm.label}</span>
        </div>
        <span className="text-[11px] text-slate-500">
          {permission === 'denied'
            ? ar
              ? 'الإذن مرفوض — فعّله من إعدادات الموقع (أيقونة القفل بجانب العنوان ← الإشعارات ← السماح).'
              : 'Permission denied — allow it from the site settings (lock icon next to the address).'
            : ar
              ? 'الإشعارات تصل على هاتفك حتى والصفحة مغلقة، طالما الجهاز مفعّل أدناه.'
              : 'Notifications reach your phone even with the page closed, while the device below is enabled.'}
        </span>
        <button onClick={openEnable} disabled={!supported || iosBlocked} className={`${btnGold} ms-auto`}>
          {ar ? 'تفعيل الإشعارات على هذا الجهاز' : 'Enable notifications on this device'}
        </button>
      </div>

      {/* iOS: push needs the installed PWA, never a Safari tab. */}
      {iosBlocked && (
        <div className="shrink-0 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-xs font-semibold text-amber-800 dark:text-amber-200">
          {ar
            ? 'على الآيفون لا تعمل إشعارات الهاتف من تبويب سفاري — ثبّت التطبيق على الشاشة الرئيسية أولًا: من سفاري اضغط زر المشاركة ← «إضافة إلى الشاشة الرئيسية»، ثم افتح التطبيق المثبّت وفعّل الإشعارات منه.'
            : 'On iPhone, phone notifications do not work from a Safari tab — install the app on the home screen first (Share → Add to Home Screen), then enable notifications from the installed app.'}
        </div>
      )}

      {/* Setup guidance — the exact steps, in Arabic, per platform. */}
      <details
        className="shrink-0 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2"
        open={iosBlocked || devices.length === 0}
      >
        <summary className="text-xs font-extrabold cursor-pointer">
          {ar ? 'دليل التفعيل خطوة بخطوة (أندرويد / آيفون)' : 'Step-by-step setup guide (Android / iPhone)'}
          {ar && (
            <span className="ms-2 font-bold text-slate-500">
              {isInstalledPwa() ? '— أنت الآن داخل التطبيق المثبّت ✓' : '— أنت الآن داخل متصفح، وليس التطبيق المثبّت'}
            </span>
          )}
        </summary>
        {ar ? (
          <div className="mt-2 grid gap-2 text-[11px] leading-5 text-slate-600 dark:text-slate-300 md:grid-cols-2">
            <div>
              <p className="font-extrabold text-slate-800 dark:text-slate-100">أندرويد (Chrome)</p>
              <ol className="list-decimal ps-4">
                <li>افتح كيلاني في Chrome، ثم من قائمة ⋮ اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».</li>
                <li>افتح التطبيق من أيقونته على الشاشة الرئيسية وسجّل الدخول.</li>
                <li>من هذه الصفحة اضغط «تفعيل الإشعارات على هذا الجهاز» ثم «سماح» عندما يسأل الهاتف.</li>
                <li>اضغط «تجريبي» بجانب جهازك: يجب أن يصلك إشعار خلال ثوانٍ حتى والصفحة مغلقة.</li>
                <li>إن لم يصل: من إعدادات الهاتف ← التطبيقات ← كيلاني/Chrome ← الإشعارات: فعّلها، وأوقف «توفير البطارية» عن التطبيق (مهم خصوصًا في شاومي/أوبو/فيفو).</li>
              </ol>
            </div>
            <div>
              <p className="font-extrabold text-slate-800 dark:text-slate-100">آيفون (Safari — iOS 16.4 أو أحدث)</p>
              <ol className="list-decimal ps-4">
                <li>افتح كيلاني في Safari (ليس داخل واتساب/فيسبوك).</li>
                <li>اضغط زر المشاركة ← «إضافة إلى الشاشة الرئيسية» ← «إضافة».</li>
                <li>افتح التطبيق من أيقونته الجديدة — الإشعارات لا تعمل من تبويب Safari أبدًا.</li>
                <li>سجّل الدخول، ثم من هذه الصفحة «تفعيل الإشعارات على هذا الجهاز» ← «سماح».</li>
                <li>اضغط «تجريبي» للتأكد. إن رفضتَ الإذن بالخطأ: إعدادات الآيفون ← الإشعارات ← كيلاني ← فعّل «السماح بالإشعارات».</li>
              </ol>
            </div>
            <p className="md:col-span-2">
              ملحوظة: كل جهاز يُفعَّل مرة واحدة من الجهاز نفسه وبحساب صاحبه. إن غيّرت هاتفك أو حذفت التطبيق، فعّل الإشعارات من جديد — والجهاز القديم يُحذف تلقائيًا عند أول إرسال له.
            </p>
          </div>
        ) : (
          <p className="mt-2 text-[11px] text-slate-500">
            Android: install the app from Chrome (⋮ → Install app), open it, enable notifications here, tap Allow, then use Test.
            iPhone (iOS 16.4+): Safari → Share → Add to Home Screen, open the installed app (push never works from a Safari tab), enable here, then use Test.
          </p>
        )}
      </details>

      {/* Devices list */}
      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {loading ? (
          <div className="text-center text-xs text-slate-500 py-8">{ar ? 'جاري التحميل...' : 'Loading...'}</div>
        ) : devices.length === 0 ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center">
              <Smartphone className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600" />
              <p className="text-sm font-bold mt-2">{ar ? 'لا توجد أجهزة مفعّلة بعد' : 'No devices enabled yet.'}</p>
              <p className="text-xs text-slate-500 mt-1">{ar ? 'فعّل الإشعارات على هذا الجهاز ليصلك كل تنبيه مهم على هاتفك.' : 'Enable notifications on this device to get important alerts on your phone.'}</p>
            </div>
          </div>
        ) : (
          pageDevices.map((d) => (
            <div key={d.id} className="shrink-0 flex flex-wrap items-center gap-3 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800">
              <span className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-500 shrink-0">
                {d.deviceType === 'phone' ? <Smartphone className="w-4 h-4" /> : <Monitor className="w-4 h-4" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold truncate">{d.deviceName || (ar ? 'جهاز بدون اسم' : 'Unnamed device')}</span>
                  {d.id === myDeviceId && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 text-[10px] font-bold shrink-0">
                      {ar ? 'هذا الجهاز' : 'This device'}
                    </span>
                  )}
                  {!d.enabled && (
                    <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 dark:bg-slate-800 text-[10px] font-bold shrink-0">
                      {ar ? 'متوقف' : 'Disabled'}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {d.deviceType === 'phone' ? (ar ? 'تليفون' : 'Phone') : d.deviceType === 'computer' ? (ar ? 'كمبيوتر' : 'Computer') : (ar ? 'جهاز' : 'Device')}
                  {d.browser ? ` • ${d.browser}` : ''}
                  {d.lastUsedAt ? ` • ${ar ? 'آخر نشاط ' : 'Last active '}${relativeTime(d.lastUsedAt, lang)}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={() => doToggle(d)}
                  disabled={busy}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold ${d.enabled ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800'}`}
                  title={d.enabled ? (ar ? 'إيقاف الإشعارات عن هذا الجهاز' : 'Disable notifications on this device') : (ar ? 'تفعيل الإشعارات على هذا الجهاز' : 'Enable notifications on this device')}
                >
                  {d.enabled ? (ar ? 'مفعّل' : 'Enabled') : (ar ? 'متوقف' : 'Disabled')}
                </button>
                <button
                  onClick={() => doTest(d)}
                  disabled={busy || !d.enabled}
                  className={btnGhost}
                  title={ar ? 'إرسال إشعار تجريبي لهذا الجهاز' : 'Send a test notification to this device'}
                >
                  <span className="flex items-center gap-1"><Send className="w-3.5 h-3.5" />{ar ? 'تجريبي' : 'Test'}</span>
                </button>
                <button
                  onClick={() => { setRenameTarget(d); setRenameName(d.deviceName); }}
                  disabled={busy}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                  title={ar ? 'إعادة تسمية' : 'Rename'}
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setDeleteTarget(d)}
                  disabled={busy}
                  className="p-1.5 rounded-lg border border-rose-200 dark:border-rose-900 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                  title={ar ? 'حذف الجهاز' : 'Delete device'}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="shrink-0">
        <Pagination page={pager.page} totalPages={pager.totalPages} onPage={pager.setPage} total={devices.length} perPage={PER_PAGE} lang={lang} />
      </div>

      {/* Enable popup — name the device; type is auto-detected. */}
      {nameModal && (
        <ModalShell title={ar ? 'تفعيل الإشعارات على هذا الجهاز' : 'Enable notifications on this device'} onClose={() => setNameModal(false)}>
          <p className="text-xs text-slate-500">
            {ar
              ? 'سيطلب المتصفح إذن الإشعارات أولًا — اضغط «سماح». بعدها تصلك التنبيهات المهمة على هذا الجهاز حتى والصفحة مغلقة.'
              : 'The browser will ask for notification permission first — tap Allow. Important alerts will then reach this device even with the page closed.'}
          </p>
          {field(ar ? 'اسم الجهاز' : 'Device name', (
            <input className={inputCls} value={deviceName} onChange={(e) => setDeviceName(e.target.value)} placeholder={defaultDeviceName(detectDeviceType())} />
          ))}
          <p className="text-[11px] text-slate-500">
            {ar ? `نوع الجهاز (يُكتشف تلقائيًا): ${detectDeviceType() === 'phone' ? 'تليفون' : 'كمبيوتر'}` : `Device type (auto-detected): ${detectDeviceType()}`}
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={() => setNameModal(false)} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={doSubscribe} disabled={busy || !deviceName.trim()} className={btnNavy}>{busy ? '...' : ar ? 'تفعيل' : 'Enable'}</button>
          </div>
        </ModalShell>
      )}

      {/* Rename popup */}
      {renameTarget && (
        <ModalShell title={ar ? 'إعادة تسمية الجهاز' : 'Rename device'} onClose={() => setRenameTarget(null)}>
          {field(ar ? 'الاسم الجديد' : 'New name', (
            <input className={inputCls} value={renameName} onChange={(e) => setRenameName(e.target.value)} />
          ))}
          <div className="flex justify-end gap-2">
            <button onClick={() => setRenameTarget(null)} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={doRename} disabled={busy || !renameName.trim()} className={btnNavy}>{busy ? '...' : ar ? 'حفظ' : 'Save'}</button>
          </div>
        </ModalShell>
      )}

      {/* Delete confirm popup */}
      {deleteTarget && (
        <ModalShell title={ar ? 'حذف الجهاز؟' : 'Delete device?'} onClose={() => setDeleteTarget(null)}>
          <p className="text-xs text-slate-500">
            {ar
              ? `سيتم حذف «${deleteTarget.deviceName}» نهائيًا ولن تصله أي إشعارات بعد الآن. يمكنك تفعيله مجددًا من الجهاز نفسه في أي وقت.`
              : `“${deleteTarget.deviceName}” will be removed permanently and will no longer receive notifications. You can re-enable it from the device at any time.`}
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={() => setDeleteTarget(null)} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={doDelete} disabled={busy} className={btnDanger}>{busy ? '...' : ar ? 'حذف نهائي' : 'Delete'}</button>
          </div>
        </ModalShell>
      )}
    </div>
  );
};
