import React, { useEffect, useState } from 'react';
import { Clock3 } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';

/**
 * Receptionist shift gate banner (Muhammad, 2026-12-28): a
 * receptionist without an OPEN shift in his own name is read-only
 * (enforced server-side in requireAuth) — this banner says so from
 * the first screen and takes him straight to open/receive his
 * shift, instead of letting him discover it on a failed booking.
 * Managers/system admin never see it (they need no shift).
 */
export const ShiftGateBanner: React.FC<{
  lang: Lang;
  user: UserSession;
  onNavigate: (r: RouteKey) => void;
}> = ({ lang, user, onNavigate }) => {
  const ar = lang === 'ar';
  const [state, setState] = useState<'unknown' | 'own' | 'none' | 'colleague'>('unknown');
  const [colleague, setColleague] = useState('');

  useEffect(() => {
    if (user.roleCode !== 'RECEPTIONIST') return;
    let stopped = false;
    const tick = async () => {
      try {
        const r = await apiFetch<{
          shift: { status: string; opened_by: number; opened_by_name?: string; opened_at: string } | null;
        }>('/api/shifts/current');
        if (stopped) return;
        const sh = r.shift;
        if (sh && sh.status === 'OPEN' && Number(sh.opened_by) === Number(user.id)) {
          setState('own');
        } else if (sh && sh.status === 'OPEN') {
          setState('colleague');
          setColleague(`${sh.opened_by_name || ''} ${String(sh.opened_at).slice(11, 16)}`.trim());
        } else {
          setState('none');
        }
      } catch { /* next tick retries */ }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 15_000);
    const onFocus = () => { void tick(); };
    window.addEventListener('focus', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [user.roleCode, user.id]);

  if (user.roleCode !== 'RECEPTIONIST' || state === 'unknown' || state === 'own') return null;

  return (
    <div className="no-print shrink-0 bg-amber-500 text-slate-950 px-3 sm:px-4 py-2 flex flex-wrap items-center gap-2 text-sm font-extrabold">
      <Clock3 className="w-5 h-5 shrink-0" />
      <span className="flex-1 min-w-0">
        {state === 'colleague'
          ? (ar
              ? `أنت في وضع القراءة فقط — الوردية المفتوحة باسم ${colleague}. لازم تستلم ورديتك الأول عشان تقدر تعمل حجز أو طلب بوفيه أو أي عملية.`
              : `Read-only — the open shift belongs to ${colleague}. Receive/open your shift first to book, order or operate.`)
          : (ar
              ? 'أنت في وضع القراءة فقط — مفيش وردية مفتوحة باسمك. افتح ورديتك الأول (عدّ الدرج واستلم) عشان تقدر تعمل حجز أو طلب بوفيه أو أي عملية.'
              : 'Read-only — no open shift in your name. Open your shift first (count the drawer) to book, order or operate.')}
      </span>
      <button
        onClick={() => onNavigate('shifts')}
        className="shrink-0 px-4 py-1.5 rounded-xl bg-[#0d2a45] text-white font-black cursor-pointer"
      >
        {ar ? 'فتح / استلام الوردية' : 'Open / receive shift'}
      </button>
    </div>
  );
};
