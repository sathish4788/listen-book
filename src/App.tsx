import { useEffect, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { registerSW } from 'virtual:pwa-register';
import { AppShell } from './components/AppShell';
import { OfflineBanner } from './components/OfflineBanner';
import { useAudioPlayer } from './hooks/useAudioPlayer';
import { useBookMp3Export } from './hooks/useBookMp3Export';
import { usePWAInstall } from './hooks/usePWAInstall';
import { ambientSoundEngine } from './lib/ambientSound';
import { LibraryScreen } from './screens/LibraryScreen';
import { UploadScreen } from './screens/UploadScreen';
import { PlayerScreen } from './screens/PlayerScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { applyThemeToDocument, useAppStore } from './store/useAppStore';

export default function App() {
  const {
    activeScreen,
    preferences,
    documents,
    activeDocumentId,
    activeChunks,
    activeChunkIndex,
    activeSentenceIndex,
    loadingChunks,
    setActiveScreen,
    setDefaultVoice,
    setDefaultSpeed,
    setDefaultBass,
    setTheme,
    setAmbientSound,
    setAmbientVolume,
    hydrateApp,
    addParsedDocument,
    openDocument,
    removeDocument,
    setActiveSelection,
    updateDocumentProgress,
  } = useAppStore();

  const pwa = usePWAInstall();
  const [needRefresh, setNeedRefresh] = useState(false);
  const [updateSW, setUpdateSW] = useState<((reloadPage?: boolean) => Promise<void>) | null>(null);
  const [openExportPanelSignal, setOpenExportPanelSignal] = useState(0);

  const activeDocument =
    documents.find((d) => d.id === activeDocumentId) ?? null;

  // Single persistent HTML <audio> playback controller mounted at root
  const player = useAudioPlayer({
    activeDocument,
    chunks: activeChunks,
    activeChunkIndex,
    activeSentenceIndex,
    voice: preferences.defaultVoice,
    speed: preferences.defaultSpeed,
    bass: preferences.defaultBass,
    onSelectPosition: setActiveSelection,
    onProgressPersisted: updateDocumentProgress,
  });

  const mp3Export = useBookMp3Export(activeDocumentId);

  useEffect(() => {
    void hydrateApp();
  }, [hydrateApp]);

  // Smoothly fade mild concentration background sound in while reading aloud and out when paused
  useEffect(() => {
    ambientSoundEngine.sync(
      preferences.ambientSound,
      preferences.ambientVolume,
      player.isPlaying
    );
  }, [preferences.ambientSound, preferences.ambientVolume, player.isPlaying]);

  useEffect(() => {
    return () => {
      ambientSoundEngine.stopImmediate();
    };
  }, []);

  useEffect(() => {
    applyThemeToDocument(preferences.theme);
    if (preferences.theme !== 'system') return;

    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => applyThemeToDocument('system');
    media.addEventListener('change', handleChange);
    return () => media.removeEventListener('change', handleChange);
  }, [preferences.theme]);

  useEffect(() => {
    const update = registerSW({
      immediate: true,
      onNeedRefresh() {
        setNeedRefresh(true);
      },
      onOfflineReady() {
        // App shell precached
      },
    });
    setUpdateSW(() => update);
  }, []);

  const isExportActive = Boolean(
    mp3Export.exportState &&
      mp3Export.exportState.status !== 'failed'
  );

  const isExportRunning = Boolean(
    mp3Export.exportState &&
      mp3Export.exportState.status !== 'ready' &&
      mp3Export.exportState.status !== 'failed'
  );

  const showMiniPlayer =
    activeScreen !== 'player' &&
    Boolean(activeDocument) &&
    (player.isPlaying ||
      player.isBuffering ||
      player.isBackgroundScanning ||
      isExportActive);

  return (
    <>
      {/* Persistent single <audio> element for uninterrupted background & lock-screen playback */}
      <audio
        ref={player.audioRef}
        preload="auto"
        playsInline
        className="sr-only"
      />

      <AppShell activeScreen={activeScreen} onSelectScreen={setActiveScreen}>
        {showMiniPlayer && activeDocument && (
          <div className="mb-6 flex items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-2.5 dark:border-amber-500/25 dark:bg-amber-950/25">
            <button
              type="button"
              onClick={() => setActiveScreen('player')}
              className="min-w-0 flex-1 text-left"
            >
              <p className="truncate text-sm font-semibold text-slate-950 dark:text-white">
                {activeDocument.title}
              </p>
              <p className="truncate text-xs text-slate-600 dark:text-slate-400">
                {isExportRunning && mp3Export.exportState
                  ? `Saving Chp ${mp3Export.exportState.chapterNumber} .mp3 (${mp3Export.exportState.percent}%) · Tap to view`
                  : mp3Export.exportState?.status === 'ready'
                  ? `${mp3Export.exportState.fileName} saved on phone · Tap to open`
                  : player.chapterPrep
                  ? `Preparing ${player.chapterPrep.chapterTitle} (${player.chapterPrep.percent}%) · Tap to view`
                  : player.isBackgroundScanning
                  ? `Scanning & saving (${player.scannedPercent}%) · Read ${player.bookProgressPercent}%`
                  : player.isBuffering
                  ? 'Reading text & preparing voice…'
                  : `Read ${player.bookProgressPercent}% · Scanned ${player.scannedPercent}%`}
              </p>
            </button>
            <button
              type="button"
              onClick={() => void player.togglePlayPause()}
              aria-label={player.isPlaying ? 'Pause' : 'Play'}
              className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              {player.isPlaying ? (
                <Pause className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Play className="ml-0.5 h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        )}

        {activeScreen === 'library' && (
          <LibraryScreen
            pwa={pwa}
            documents={documents}
            voice={preferences.defaultVoice}
            bass={preferences.defaultBass}
            activeDocumentId={activeDocumentId}
            activeScannedCount={player.scannedCount}
            onAddDocument={() => setActiveScreen('upload')}
            onOpenPlayer={(docId) => void openDocument(docId)}
            onOpenMp3Export={(docId) => {
              void openDocument(docId).then(() => {
                setOpenExportPanelSignal((n) => n + 1);
              });
            }}
            onDeleteDocument={(docId) => void removeDocument(docId)}
          />
        )}

        {activeScreen === 'upload' && (
          <UploadScreen
            selectedVoice={preferences.defaultVoice}
            selectedBass={preferences.defaultBass}
            onVoiceChange={setDefaultVoice}
            onDocumentParsed={addParsedDocument}
            onOpenPlayer={() => setActiveScreen('player')}
          />
        )}

        {activeScreen === 'player' && (
          <PlayerScreen
            activeDocument={activeDocument}
            chunks={activeChunks}
            activeChunkIndex={activeChunkIndex}
            activeSentenceIndex={activeSentenceIndex}
            loadingChunks={loadingChunks}
            voice={preferences.defaultVoice}
            speed={preferences.defaultSpeed}
            bass={preferences.defaultBass}
            ambientSound={preferences.ambientSound}
            ambientVolume={preferences.ambientVolume}
            player={player}
            mp3Export={mp3Export}
            openExportPanelSignal={openExportPanelSignal}
            onVoiceChange={setDefaultVoice}
            onSpeedChange={setDefaultSpeed}
            onBassChange={setDefaultBass}
            onAmbientSoundChange={setAmbientSound}
            onAmbientVolumeChange={setAmbientVolume}
            onGoToUpload={() => setActiveScreen('upload')}
          />
        )}

        {activeScreen === 'settings' && (
          <SettingsScreen
            pwa={pwa}
            preferences={preferences}
            onSetTheme={setTheme}
            onSetDefaultVoice={setDefaultVoice}
            onSetDefaultSpeed={setDefaultSpeed}
            onSetDefaultBass={setDefaultBass}
            onSetAmbientSound={setAmbientSound}
            onSetAmbientVolume={setAmbientVolume}
          />
        )}
      </AppShell>

      <OfflineBanner
        needRefresh={needRefresh}
        onUpdateApp={() => {
          if (updateSW) {
            void updateSW(true);
          }
        }}
      />
    </>
  );
}

