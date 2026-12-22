import React, { useState } from 'react';

/**
 * Unified «!» explanation icon (Muhammad, 2026-12-22): beside every
 * page/tab title. Hover (mouse), focus (keyboard) or tap (touch)
 * shows a simple Arabic bubble: what this page is for + the main
 * action in it + a short example. Pure CSS/state — no requests,
 * no weight on the weak reception device.
 */
export const HelpTip: React.FC<{ text: string; label?: string }> = ({ text, label }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative inline-flex shrink-0" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        type="button"
        aria-label={label || 'شرح الصفحة'}
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="w-5 h-5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700 text-[11px] font-black leading-none flex items-center justify-center hover:bg-amber-200 dark:hover:bg-amber-800/60"
      >
        !
      </button>
      {open && (
        <span
          role="tooltip"
          className="absolute top-6 start-0 z-50 w-64 max-w-[80vw] rounded-xl bg-[#0d2a45] text-white text-xs font-semibold leading-relaxed p-3 shadow-2xl whitespace-pre-line"
        >
          {text}
        </span>
      )}
    </span>
  );
};

/** Page/tab title row with the «!» explanation beside it. */
export const TitleWithHelp: React.FC<{ title: string; help: string; icon?: React.ReactNode; extra?: React.ReactNode }> = ({ title, help, icon, extra }) => (
  <div className="flex items-center gap-2">
    {icon}
    <h2 className="text-lg font-extrabold">{title}</h2>
    <HelpTip text={help} label={`شرح: ${title}`} />
    {extra}
  </div>
);
