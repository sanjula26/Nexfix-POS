import { FileDown } from 'lucide-react';
import { usePOS } from '../lib/store';

/**
 * Opens the native print dialog for the currently filtered report.
 * In the browser choose "Save as PDF"; in Windows desktop choose
 * "Microsoft Print to PDF" (or another installed PDF printer).
 */
export default function ReportPrintButton({ label = 'Print / Save PDF', onClick }: { label?: string; onClick?: () => void } = {}) {
  const { state } = usePOS();
  const printedAt = new Date().toLocaleString();

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn btn-outline no-print"
        onClick={onClick || (() => window.print())}
        title={label}
      >
        <FileDown size={14} /> {label}
      </button>
      <span className="hidden print:block text-xs text-slate-700">
        {state.settings.shopName || 'NexFix POS'} · Branch {state.settings.branchId || 'Not set / local default'} · {state.settings.businessTimezone || 'Asia/Colombo'} · Generated {printedAt}
      </span>
    </span>
  );
}
