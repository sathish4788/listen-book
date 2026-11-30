import React from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

interface OfflineBannerProps {
  needRefresh?: boolean;
  onUpdateApp?: () => void;
}

export const OfflineBanner: React.FC<OfflineBannerProps> = ({
  needRefresh = false,
  onUpdateApp,
}) => {
  const isOnline = useOnlineStatus();

  if (isOnline && !needRefresh) {
    return null;
  }

  return (
    <div
      className="fixed bottom-20 left-4 right-4 z-50 mx-auto max-w-lg space-y-2 md:bottom-6 md:left-auto md:right-6 md:w-96"
      role="status"
      aria-live="polite"
    >
      {!isOnline && (
        <div className="flex items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-950 shadow-lg dark:border-amber-700/60 dark:bg-amber-950 dark:text-amber-100">
          <WifiOff className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
          <span>Offline mode — cached shell and saved progress remain available.</span>
        </div>
      )}

      {needRefresh && onUpdateApp && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 shadow-lg dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
          <span className="font-medium">An updated version of ListenBook is ready.</span>
          <button
            type="button"
            onClick={onUpdateApp}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-700 whitespace-nowrap dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reload</span>
          </button>
        </div>
      )}
    </div>
  );
};
