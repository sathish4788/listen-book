import React from 'react';
import { BookOpen, Upload, Headphones, Settings, Plus } from 'lucide-react';
import type { ScreenId } from '../types/app';

interface AppShellProps {
  activeScreen: ScreenId;
  onSelectScreen: (screen: ScreenId) => void;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{
  id: ScreenId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'library', label: 'Library', icon: BookOpen },
  { id: 'upload', label: 'Upload', icon: Upload },
  { id: 'player', label: 'Player', icon: Headphones },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export const AppShell: React.FC<AppShellProps> = ({
  activeScreen,
  onSelectScreen,
  children,
}) => {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 transition-colors dark:bg-[#0B1120] dark:text-slate-100">
      {/* Keyboard Skip Link */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-amber-600 focus:px-4 focus:py-3 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to main content
      </a>

      {/* Desktop Top Bar (3-Zone Contract: Brand — 4 Single-Line Nav Links — 1 Primary Action) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md pt-safe dark:border-slate-800/80 dark:bg-[#0B1120]/90">
        {/* Desktop Header */}
        <div className="mx-auto hidden h-16 max-w-6xl items-center justify-between gap-8 px-6 md:flex">
          <button
            type="button"
            onClick={() => onSelectScreen('library')}
            className="flex items-center gap-2.5 text-left font-display text-xl font-bold tracking-tight text-slate-950 whitespace-nowrap shrink-0 dark:text-white"
          >
            <img
              src="/icon.svg"
              alt=""
              aria-hidden="true"
              className="h-8 w-8 rounded-lg"
            />
            <span>ListenBook</span>
          </button>

          <nav aria-label="Primary navigation" className="flex items-center gap-7">
            {NAV_ITEMS.map((item) => {
              const isActive = activeScreen === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectScreen(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative min-h-[44px] px-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'text-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {item.label}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-amber-600 dark:bg-amber-400"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => onSelectScreen('upload')}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700 active:scale-[0.98] whitespace-nowrap shrink-0 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Add Document</span>
            </button>
          </div>
        </div>

        {/* Mobile Compact Top App Bar (56px height) */}
        <div className="flex h-14 items-center justify-between px-4 md:hidden">
          <button
            type="button"
            onClick={() => onSelectScreen('library')}
            className="flex min-h-[48px] items-center gap-2.5 font-display text-lg font-bold tracking-tight text-slate-950 whitespace-nowrap dark:text-white"
          >
            <img
              src="/icon.svg"
              alt=""
              aria-hidden="true"
              className="h-7 w-7 rounded-lg"
            />
            <span>ListenBook</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectScreen('upload')}
            aria-label="Add document"
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-700 whitespace-nowrap shrink-0 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Add</span>
          </button>
        </div>
      </header>

      {/* Main Content Canvas */}
      <main
        id="main-content"
        className="mx-auto w-full max-w-6xl px-4 pb-28 pt-6 sm:px-6 md:pb-12 md:pt-8"
      >
        {children}
      </main>

      {/* Mobile Fixed Bottom Tab Bar (Thumb Zone, 48px+ targets) */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-40 border-t border-slate-200/90 bg-white/95 backdrop-blur-md pb-safe dark:border-slate-800/90 dark:bg-[#0B1120]/95 md:hidden"
      >
        <div className="grid h-16 grid-cols-4 items-center">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeScreen === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectScreen(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex min-h-[48px] min-w-[48px] flex-col items-center justify-center gap-1 transition-colors ${
                  isActive
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="h-5 w-5" aria-hidden="true" />
                <span className="text-[11px] font-semibold tracking-tight whitespace-nowrap">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
};
