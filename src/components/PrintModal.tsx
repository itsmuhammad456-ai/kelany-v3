import React from 'react';
import { Printer, X } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';

interface PrintModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  lang: Lang;
  property: HotelProperty | null;
  children: React.ReactNode;
}

export const PrintModal: React.FC<PrintModalProps> = ({ open, onClose, title, lang, property, children }) => {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white text-slate-900 rounded-2xl shadow-2xl max-w-3xl w-full max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="no-print px-5 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <h3 className="font-bold text-sm">{title}</h3>
          <div className="flex items-center gap-2">
            <button
              onClick={() => window.print()}
              className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center gap-1.5 hover:bg-slate-800"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>{lang === 'ar' ? 'طباعة / حفظ PDF' : 'Print / Save PDF'}</span>
            </button>
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-200">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-5 text-sm">
          {/* Official Kelany Header */}
          <div className="flex items-start justify-between border-b-2 border-slate-900 pb-4">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-xl bg-slate-900 text-amber-400 font-black text-xl flex items-center justify-center">
                K
              </div>
              <div>
                <div className="font-extrabold text-base">{property?.name_ar || 'فندق ومنتجع كيلاني'}</div>
                <div className="text-xs text-slate-600">{property?.name_en || 'Kelany Grand Hotel & Resort'}</div>
                <div className="text-[11px] text-slate-500">
                  {property?.address} • {property?.phone} • Tax ID: {property?.tax_number}
                </div>
              </div>
            </div>
            <div className="text-end">
              <div className="font-bold text-base text-slate-900">{title}</div>
              <div className="text-xs text-slate-500">{new Date().toLocaleString()}</div>
            </div>
          </div>

          <div>{children}</div>

          <div className="pt-6 border-t border-slate-200 flex justify-between text-[11px] text-slate-500">
            <span>Kelany Hotel Management System — Official Document</span>
            <span>{lang === 'ar' ? 'توقيع الموظف / الختم' : 'Authorized Signature / Stamp'}</span>
          </div>
        </div>
      </div>
    </div>
  );
};
