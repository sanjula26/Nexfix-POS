import { ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

type PageBackButtonProps = {
  fallbackTo?: string;
};

/**
 * Returns to the previous in-app screen when React Router has a history entry.
 * Directly opened report URLs fall back to the Reports hub instead of a blank page.
 */
export default function PageBackButton({ fallbackTo = '/reports' }: PageBackButtonProps) {
  const navigate = useNavigate();

  const handleBack = () => {
    const historyIndex: unknown = window.history.state?.idx;
    if (typeof historyIndex === 'number' && historyIndex > 0) {
      navigate(-1);
      return;
    }
    navigate(fallbackTo, { replace: true });
  };

  return (
    <button
      type="button"
      className="btn btn-soft no-print shrink-0"
      onClick={handleBack}
      aria-label="Back to previous screen"
      title="Back to previous screen"
    >
      <ArrowLeft size={15} aria-hidden="true" />
      Back
    </button>
  );
}
