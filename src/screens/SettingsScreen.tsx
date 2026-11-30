import React, { useState } from 'react';
import { Sun, Moon, Monitor, Trash2, CheckCircle2 } from 'lucide-react';
import { InstallBanner } from '../components/InstallBanner';
import { clearAudioAndRuntimeCaches } from '../lib/db';
import type { PWAInstallState } from '../hooks/usePWAInstall';
import type {
  BassLevel,
  PlaybackSpeed,
  ThemePreference,
  UserPreferences,
  VoiceOption,
} from '../types/app';

interface SettingsScreenProps {
  pwa: PWAInstallState;
  preferences: UserPreferences;
  onSetTheme: (theme: ThemePreference) => void;
  onSetDefaultVoice: (voice: VoiceOption) => void;
  onSetDefaultSpeed: (speed: PlaybackSpeed) => void;
  onSetDefaultBass: (bass: BassLevel) => void;
}

const SPEEDS: PlaybackSpeed[] = [1, 1.25, 1.5, 2];
const BASS_LEVELS: BassLevel[] = ['off', 'low', 'medium', 'high'];

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  pwa,
  preferences,
  onSetTheme,
  onSetDefaultVoice,
  onSetDefaultSpeed,
  onSetDefaultBass,
}) => {
  const [clearing, setClearing] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);

  const handleClearCache = async () => {
    setClearing(true);
    setCacheMessage(null);
    try {
      const removed = await clearAudioAndRuntimeCaches();
      setCacheMessage(
        removed > 0
          ? `Cleared ${removed} cached audio/runtime store${removed === 1 ? '' : 's'}.`
          : 'No temporary audio caches needed clearing.'
      );
    } catch {
      setCacheMessage('Unable to clear browser cache in this context.');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl dark:text-white">
          Settings
        </h1>
        <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
          Your preferences are saved automatically on this device.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left Column: Audio & Theme */}
        <div className="space-y-6 lg:col-span-7">
          {/* Theme Section */}
          <section
            aria-labelledby="settings-theme-heading"
            className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#131C2E]"
          >
            <h2
              id="settings-theme-heading"
              className="font-sans text-base font-semibold text-slate-950 dark:text-white"
            >
              Appearance
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              High-contrast themes tuned for daylight and night reading.
            </p>

            <div className="mt-4 grid grid-cols-3 gap-2.5" role="radiogroup" aria-label="Theme">
              {(
                [
                  { id: 'light', label: 'Light', icon: Sun },
                  { id: 'dark', label: 'Dark', icon: Moon },
                  { id: 'system', label: 'System', icon: Monitor },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = preferences.theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onSetTheme(opt.id)}
                    className={`flex min-h-[48px] items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-semibold transition-colors whitespace-nowrap ${
                      active
                        ? 'border-amber-600 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Narration Defaults */}
          <section
            aria-labelledby="settings-audio-heading"
            className="space-y-6 rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#131C2E]"
          >
            <div>
              <h2
                id="settings-audio-heading"
                className="font-sans text-base font-semibold text-slate-950 dark:text-white"
              >
                Narration &amp; Sound Defaults
              </h2>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Choose your preferred voice, reading speed, and warm bass level.
              </p>
            </div>

            {/* Default Voice */}
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Default Voice
              </p>
              <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                {(['female', 'male'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={preferences.defaultVoice === v}
                    onClick={() => onSetDefaultVoice(v)}
                    className={`min-h-[48px] rounded-xl border text-sm font-semibold capitalize transition-colors ${
                      preferences.defaultVoice === v
                        ? 'border-amber-600 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>

            {/* Default Speed */}
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Default Speed
              </p>
              <div className="mt-2.5 grid grid-cols-4 gap-2">
                {SPEEDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={preferences.defaultSpeed === s}
                    onClick={() => onSetDefaultSpeed(s)}
                    className={`min-h-[48px] rounded-xl border font-mono-nums text-sm font-semibold transition-colors ${
                      preferences.defaultSpeed === s
                        ? 'border-amber-600 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>

            {/* Default Bass */}
            <div>
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Default Warm Bass
              </p>
              <div className="mt-2.5 grid grid-cols-4 gap-2">
                {BASS_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={preferences.defaultBass === level}
                    onClick={() => onSetDefaultBass(level)}
                    className={`min-h-[48px] rounded-xl border text-sm font-semibold capitalize transition-colors ${
                      preferences.defaultBass === level
                        ? 'border-amber-600 bg-amber-50 text-amber-950 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    {level}
                  </button>
                ))}
              </div>
            </div>
          </section>
        </div>

        {/* Right Column: Install Status & Cache */}
        <div className="space-y-6 lg:col-span-5">
          {/* App Installation */}
          <section
            aria-labelledby="settings-install-heading"
            className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#131C2E]"
          >
            <h2
              id="settings-install-heading"
              className="mb-4 font-sans text-base font-semibold text-slate-950 dark:text-white"
            >
              App Installation
            </h2>
            <InstallBanner pwa={pwa} variant="settings" />
          </section>

          {/* Offline Cache Management */}
          <section
            aria-labelledby="settings-cache-heading"
            className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#131C2E]"
          >
            <h2
              id="settings-cache-heading"
              className="font-sans text-base font-semibold text-slate-950 dark:text-white"
            >
              Storage &amp; Cache
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Clear temporary downloaded audio while keeping your library and saved reading positions.
            </p>

            <button
              type="button"
              onClick={() => void handleClearCache()}
              disabled={clearing}
              className="mt-5 inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{clearing ? 'Clearing cache…' : 'Clear Audio Cache'}</span>
            </button>

            {cacheMessage && (
              <p
                role="status"
                aria-live="polite"
                className="mt-3 flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{cacheMessage}</span>
              </p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
