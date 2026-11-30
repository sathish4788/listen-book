import React from 'react';
import { Download, Share, PlusSquare, Smartphone } from 'lucide-react';
import type { PWAInstallState } from '../hooks/usePWAInstall';

interface InstallBannerProps {
  pwa: PWAInstallState;
  variant: 'home' | 'settings';
}

export const InstallBanner: React.FC<InstallBannerProps> = ({ pwa, variant }) => {
  const { isInstalled, isInstallable, isIOS, isPrompting, lastOutcome, install } = pwa;

  // 1. Installed state: hide Install button, show disabled "✓ Already installed" badge
  if (isInstalled) {
    if (variant === 'home') {
      return (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-[#131C2E]"
          data-testid="home-install-section"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              ListenBook App
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Ready for offline launch and background lock-screen listening.
            </p>
          </div>
          <button
            type="button"
            disabled
            aria-disabled="true"
            data-testid="pwa-installed-badge"
            className="inline-flex min-h-[48px] shrink-0 cursor-not-allowed items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-800 whitespace-nowrap dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
          >
            <span>✓ Already installed</span>
          </button>
        </div>
      );
    }

    return (
      <div
        className="flex flex-wrap items-center justify-between gap-4"
        data-testid="settings-install-section"
      >
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            Standalone App Status
          </p>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
            ListenBook is installed on this device for lock-screen playback and offline access.
          </p>
        </div>
        <button
          type="button"
          disabled
          aria-disabled="true"
          data-testid="pwa-installed-badge"
          className="inline-flex min-h-[48px] shrink-0 cursor-not-allowed items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-800 whitespace-nowrap dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
        >
          <span>✓ Already installed</span>
        </button>
      </div>
    );
  }

  // 2. Chromium / Android / Desktop beforeinstallprompt available
  if (isInstallable) {
    return (
      <section
        aria-label="Install ListenBook application"
        data-testid={variant === 'home' ? 'home-install-section' : 'settings-install-section'}
        className={
          variant === 'home'
            ? 'flex flex-col gap-4 rounded-2xl border border-amber-200/80 bg-amber-50/70 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-amber-500/25 dark:bg-amber-950/20'
            : 'flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'
        }
      >
        <div className="min-w-0 flex-1">
          <h2 className="font-sans text-base font-semibold text-slate-900 dark:text-slate-100">
            Install ListenBook for lock-screen playback
          </h2>
          <p className="mt-1 text-sm text-slate-700 dark:text-slate-300">
            Add ListenBook to your home screen for uninterrupted background audio, faster launch, and offline access.
          </p>
          {lastOutcome === 'dismissed' && (
            <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-400">
              Install prompt dismissed. You can install anytime using the button here.
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => void install()}
          disabled={isPrompting}
          data-testid="pwa-install-button"
          className="inline-flex min-h-[48px] shrink-0 items-center justify-center gap-2 rounded-xl bg-amber-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] disabled:opacity-60 whitespace-nowrap dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
        >
          <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{isPrompting ? 'Opening prompt…' : 'Install App'}</span>
        </button>
      </section>
    );
  }

  // 3. iOS Safari (no beforeinstallprompt support) -> Add to Home Screen instruction card
  if (isIOS) {
    return (
      <section
        aria-label="Add ListenBook to iOS Home Screen"
        data-testid="ios-install-card"
        className={
          variant === 'home'
            ? 'rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#131C2E]'
            : 'space-y-3'
        }
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
            <Smartphone className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-sans text-base font-semibold text-slate-900 dark:text-slate-100">
              Add to Home Screen on iOS
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Install ListenBook from Safari so audio keeps playing reliably when your screen locks.
            </p>
          </div>
        </div>

        <ol className="mt-4 space-y-2.5 text-sm text-slate-700 dark:text-slate-300">
          <li className="flex items-center gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 font-mono-nums text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              1
            </span>
            <span className="flex flex-wrap items-center gap-1.5">
              Tap the <Share className="inline h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <strong className="font-semibold text-slate-900 dark:text-white">Share</strong> button in Safari&apos;s toolbar.
            </span>
          </li>
          <li className="flex items-center gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 font-mono-nums text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              2
            </span>
            <span className="flex flex-wrap items-center gap-1.5">
              Scroll down and tap{' '}
              <PlusSquare className="inline h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <strong className="font-semibold text-slate-900 dark:text-white">Add to Home Screen</strong>.
            </span>
          </li>
          <li className="flex items-center gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 font-mono-nums text-xs font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              3
            </span>
            <span>
              Tap <strong className="font-semibold text-slate-900 dark:text-white">Add</strong> in the top-right corner, then open ListenBook from your Home Screen.
            </span>
          </li>
        </ol>
      </section>
    );
  }

  // 4. Fallback when browser has not fired beforeinstallprompt (e.g. Firefox, desktop Safari, iframe)
  if (variant === 'settings') {
    return (
      <div
        className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
        data-testid="settings-install-section"
      >
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            Browser Installation
          </p>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
            Open ListenBook directly over HTTPS in Chrome, Edge, or iOS Safari to install it as a standalone app.
          </p>
        </div>
        <span className="text-xs font-medium text-slate-500 whitespace-nowrap dark:text-slate-400">
          Waiting for browser prompt
        </span>
      </div>
    );
  }

  return null;
};
