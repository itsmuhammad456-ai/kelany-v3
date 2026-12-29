import React, { useState } from 'react';
import { Building2, KeyRound, Languages, ShieldCheck } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { t } from '../i18n';
import { errMessage } from '../lib/errors';

interface LoginPageProps {
  lang: Lang;
  setLang: (l: Lang) => void;
  onLogin: (token: string, user: UserSession, property: HotelProperty) => void;
}

const DEMO_ACCOUNTS = [
  { u: 'admin', labelAr: 'مدير النظام', labelEn: 'System Admin' },
  { u: 'manager', labelAr: 'مدير الفندق', labelEn: 'Hotel Manager' },
  { u: 'reception', labelAr: 'موظف استقبال', labelEn: 'Receptionist' },
  { u: 'fd_manager', labelAr: 'مدير الاستقبال', labelEn: 'Front Desk Mgr' },
  { u: 'acc_manager', labelAr: 'مدير الحسابات', labelEn: 'Accounting Mgr' },
  { u: 'accountant', labelAr: 'محاسب', labelEn: 'Accountant' },
  { u: 'sim_owner', labelAr: 'صاحب الفندق', labelEn: 'Owner' },
  { u: 'treasurer', labelAr: 'أمين الخزنة', labelEn: 'Treasurer' },
  { u: 'storekeeper', labelAr: 'أمين المخزن', labelEn: 'Storekeeper' },
  { u: 'buffet', labelAr: 'موظف البوفيه', labelEn: 'Buffet Staff' },
  { u: 'laundry', labelAr: 'مسؤول اللاندري', labelEn: 'Laundry Staff' },
  { u: 'tours', labelAr: 'مسؤول الرحلات', labelEn: 'Tours Staff' },
  { u: 'housekeeping', labelAr: 'النظافة', labelEn: 'Housekeeping' },
  { u: 'maintenance', labelAr: 'الصيانة', labelEn: 'Maintenance' },
  { u: 'hr', labelAr: 'الموارد البشرية', labelEn: 'HR Staff' }
];

export const LoginPage: React.FC<LoginPageProps> = ({ lang, setLang, onLogin }) => {
  const [username, setUsername] = useState('manager');
  const [password, setPassword] = useState('Kelany@2026');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch<{ token: string; user: UserSession; property: HotelProperty }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      onLogin(res.token, res.user, res.property);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 p-4">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="p-6 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-amber-500 text-slate-950 font-black text-xl flex items-center justify-center">
              K
            </div>
            <div>
              <h1 className="font-bold text-base">{lang === 'ar' ? 'نظام كيلاني لإدارة الفنادق' : 'Kelany Hotel Management System'}</h1>
              <p className="text-xs text-slate-400">{lang === 'ar' ? 'منصة إدارة الحجوزات والتشغيل والحسابات' : 'Enterprise PMS + ERP Platform'}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs flex items-center gap-1"
          >
            <Languages className="w-4 h-4" />
            <span>{lang === 'ar' ? 'EN' : 'AR'}</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-200">
            <ShieldCheck className="w-4 h-4 text-amber-500" />
            <span>{t(lang, 'loginTitle')}</span>
          </div>

          {error && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold mb-1">{t(lang, 'username')}</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus:ring-2 focus:ring-amber-500 focus:outline-none"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold mb-1">{t(lang, 'password')}</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus:ring-2 focus:ring-amber-500 focus:outline-none"
              required
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-60"
          >
            <KeyRound className="w-4 h-4" />
            <span>{loading ? t(lang, 'loading') : t(lang, 'signIn')}</span>
          </button>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-semibold text-slate-500 mb-2 flex items-center gap-1">
              <Building2 className="w-3.5 h-3.5" />
              <span>{lang === 'ar' ? 'حسابات التشغيل السريعة (كلمة المرور: Kelany@2026)' : 'Quick Role Switch (Password: Kelany@2026)'}</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {DEMO_ACCOUNTS.map((acc) => (
                <button
                  key={acc.u}
                  type="button"
                  onClick={() => {
                    setUsername(acc.u);
                    setPassword('Kelany@2026');
                  }}
                  className={`px-2 py-1 rounded text-[11px] border transition ${
                    username === acc.u
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-amber-500 dark:text-slate-950'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {lang === 'ar' ? acc.labelAr : acc.labelEn}
                </button>
              ))}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
