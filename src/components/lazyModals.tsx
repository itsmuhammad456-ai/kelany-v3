import React, { Suspense, lazy, useEffect, useState } from 'react';

/**
 * QA 2026-12-27 (perf, weak reception device): the booking wizard
 * (~156 kB chunk) and the OCR scan modal (~118 kB) used to be static
 * imports of the Reservations/Rooming/Guests pages, so opening the
 * reservations list downloaded + parsed both before first paint even
 * though they only appear on an explicit click. These wrappers load
 * the chunk on first open and then stay mounted (component state and
 * wizard draft behaviour after first use are unchanged). Type-only
 * imports keep prop types exact with zero runtime cost.
 */
type WizardProps = React.ComponentProps<
  typeof import('./reservations/BookingWizardModal').BookingWizardModal
>;
type OcrProps = React.ComponentProps<typeof import('./OcrScanModal').OcrScanModal>;

const WizardLazy = lazy(() =>
  import('./reservations/BookingWizardModal').then((m) => ({ default: m.BookingWizardModal }))
);
const OcrLazy = lazy(() =>
  import('./OcrScanModal').then((m) => ({ default: m.OcrScanModal }))
);

const ModalLoading: React.FC = () => (
  <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/40">
    <div className="rounded-2xl bg-white dark:bg-slate-900 px-5 py-3 text-sm font-bold text-slate-500 shadow-xl">
      جاري التحميل...
    </div>
  </div>
);

function useMountLatch(open: boolean): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open ]);
  return mounted || open;
}

export const BookingWizardModal: React.FC<WizardProps> = (props) => {
  const mounted = useMountLatch(Boolean(props.open));
  if (!mounted) return null;
  return (
    <Suspense fallback={props.open ? <ModalLoading /> : null}>
      <WizardLazy {...props} />
    </Suspense>
  );
};

export const OcrScanModal: React.FC<OcrProps> = (props) => {
  const mounted = useMountLatch(Boolean(props.open));
  if (!mounted) return null;
  return (
    <Suspense fallback={props.open ? <ModalLoading /> : null}>
      <OcrLazy {...props} />
    </Suspense>
  );
};
