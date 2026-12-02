import { create } from 'zustand';
import {
  deleteStoredDocument,
  getStoredDocumentChunks,
  getStoredDocuments,
  getStoredPreferences,
  saveDocumentWithChunks,
  saveStoredPreferences,
} from '../lib/db';
import { findStoryStartTarget } from '../lib/bookNavigation';
import {
  deleteRemoteDocument,
  fetchAllDocumentChunks,
  fetchRemoteDocuments,
} from '../lib/api';
import type {
  AmbientSoundPreset,
  BassLevel,
  DocumentSummary,
  PlaybackSpeed,
  ScreenId,
  TextChunk,
  ThemePreference,
  UserPreferences,
  VoiceOption,
} from '../types/app';

const THEME_STORAGE_KEY = 'listenbook_theme';

function readInitialTheme(): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
  } catch {
    // Ignore storage read error
  }
  return 'system';
}

export function applyThemeToDocument(theme: ThemePreference): void {
  if (typeof window === 'undefined') return;
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
  document.documentElement.classList.toggle('dark', isDark);

  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.content = isDark ? '#0B1120' : '#F8FAFC';
  }
}

interface AppState {
  activeScreen: ScreenId;
  preferences: UserPreferences;
  documents: DocumentSummary[];
  activeDocumentId: string | null;
  activeChunks: TextChunk[];
  activeChunkIndex: number;
  activeSentenceIndex: number;
  loadingChunks: boolean;
  hydrated: boolean;

  setActiveScreen: (screen: ScreenId) => void;
  setDefaultVoice: (voice: VoiceOption) => void;
  setDefaultSpeed: (speed: PlaybackSpeed) => void;
  setDefaultBass: (bass: BassLevel) => void;
  setTheme: (theme: ThemePreference) => void;
  setAmbientSound: (ambientSound: AmbientSoundPreset) => void;
  setAmbientVolume: (ambientVolume: number) => void;
  hydrateApp: () => Promise<void>;
  addParsedDocument: (
    summary: DocumentSummary,
    chunks: TextChunk[],
    options?: { skipFrontMatter?: boolean }
  ) => Promise<void>;
  openDocument: (docId: string) => Promise<void>;
  removeDocument: (docId: string) => Promise<void>;
  setActiveSelection: (chunkIndex: number, sentenceIndex?: number) => void;
  updateDocumentProgress: (docId: string, chunkIndex: number, timeSec: number) => void;
}

const DEFAULT_PREFERENCES: UserPreferences = {
  defaultVoice: 'female',
  defaultSpeed: 1,
  defaultBass: 'medium',
  theme: readInitialTheme(),
  ambientSound: 'off',
  ambientVolume: 0.14,
};

export const useAppStore = create<AppState>((set, get) => ({
  activeScreen: 'library',
  preferences: DEFAULT_PREFERENCES,
  documents: [],
  activeDocumentId: null,
  activeChunks: [],
  activeChunkIndex: 0,
  activeSentenceIndex: 0,
  loadingChunks: false,
  hydrated: false,

  setActiveScreen: (screen) => set({ activeScreen: screen }),

  setDefaultVoice: (defaultVoice) => {
    const next = { ...get().preferences, defaultVoice };
    set({ preferences: next });
    void saveStoredPreferences(next);
  },

  setDefaultSpeed: (defaultSpeed) => {
    const next = { ...get().preferences, defaultSpeed };
    set({ preferences: next });
    void saveStoredPreferences(next);
  },

  setDefaultBass: (defaultBass) => {
    const next = { ...get().preferences, defaultBass };
    set({ preferences: next });
    void saveStoredPreferences(next);
  },

  setTheme: (theme) => {
    const next = { ...get().preferences, theme };
    set({ preferences: next });
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore
    }
    applyThemeToDocument(theme);
    void saveStoredPreferences(next);
  },

  setAmbientSound: (ambientSound) => {
    const next = { ...get().preferences, ambientSound };
    set({ preferences: next });
    void saveStoredPreferences(next);
  },

  setAmbientVolume: (ambientVolume) => {
    const clamped = Math.max(0.06, Math.min(0.3, Number.isFinite(ambientVolume) ? ambientVolume : 0.14));
    const next = { ...get().preferences, ambientVolume: clamped };
    set({ preferences: next });
    void saveStoredPreferences(next);
  },

  hydrateApp: async () => {
    const [storedPrefs, localDocs] = await Promise.all([
      getStoredPreferences(),
      getStoredDocuments(),
    ]);

    const mergedPrefs: UserPreferences = storedPrefs
      ? { ...get().preferences, ...storedPrefs }
      : get().preferences;

    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mergedPrefs.theme);
    } catch {
      // Ignore
    }
    applyThemeToDocument(mergedPrefs.theme);

    // Merge remote documents if online
    let mergedDocs = localDocs;
    if (typeof navigator === 'undefined' || navigator.onLine) {
      try {
        const remoteDocs = await fetchRemoteDocuments();
        if (remoteDocs.length > 0) {
          const byId = new Map<string, DocumentSummary>();
          for (const d of remoteDocs) byId.set(d.id, d);
          for (const d of localDocs) {
            const existing = byId.get(d.id);
            byId.set(d.id, existing ? { ...existing, lastChunkIndex: d.lastChunkIndex, lastPositionSec: d.lastPositionSec } : d);
          }
          mergedDocs = Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
        }
      } catch {
        // Stay offline-resilient with localDocs
      }
    }

    set({
      preferences: mergedPrefs,
      documents: mergedDocs,
      hydrated: true,
    });
  },

  addParsedDocument: async (summary, chunks, options = { skipFrontMatter: true }) => {
    let startIdx = summary.lastChunkIndex || 0;
    if ((options.skipFrontMatter ?? true) && startIdx === 0) {
      const target = findStoryStartTarget(chunks, summary.chapters);
      if (target && target.chunkIndex > 0) {
        startIdx = target.chunkIndex;
      }
    }
    const updatedSummary: DocumentSummary = {
      ...summary,
      lastChunkIndex: startIdx,
    };
    await saveDocumentWithChunks(updatedSummary, chunks);
    const prev = get().documents.filter((d) => d.id !== updatedSummary.id);
    set({
      documents: [updatedSummary, ...prev],
      activeDocumentId: updatedSummary.id,
      activeChunks: chunks,
      activeChunkIndex: startIdx,
      activeSentenceIndex: 0,
    });
  },

  openDocument: async (docId) => {
    set({
      activeDocumentId: docId,
      activeScreen: 'player',
      loadingChunks: true,
    });

    const doc = get().documents.find((d) => d.id === docId);
    const savedChunkIdx = doc?.lastChunkIndex ?? 0;

    let chunks = await getStoredDocumentChunks(docId);
    if (!chunks || chunks.length === 0) {
      try {
        chunks = await fetchAllDocumentChunks(docId);
        if (doc && chunks.length > 0) {
          await saveDocumentWithChunks(doc, chunks);
        }
      } catch {
        chunks = [];
      }
    }

    set({
      activeChunks: chunks,
      activeChunkIndex: Math.min(savedChunkIdx, Math.max(0, chunks.length - 1)),
      activeSentenceIndex: 0,
      loadingChunks: false,
    });
  },

  removeDocument: async (docId) => {
    await deleteStoredDocument(docId);
    void deleteRemoteDocument(docId);
    const remaining = get().documents.filter((d) => d.id !== docId);
    const wasActive = get().activeDocumentId === docId;
    set({
      documents: remaining,
      activeDocumentId: wasActive ? null : get().activeDocumentId,
      activeChunks: wasActive ? [] : get().activeChunks,
      activeChunkIndex: wasActive ? 0 : get().activeChunkIndex,
      activeSentenceIndex: wasActive ? 0 : get().activeSentenceIndex,
    });
  },

  setActiveSelection: (chunkIndex, sentenceIndex = 0) => {
    set({
      activeChunkIndex: chunkIndex,
      activeSentenceIndex: sentenceIndex,
    });
  },

  updateDocumentProgress: (docId, chunkIndex, timeSec) => {
    set((state) => ({
      documents: state.documents.map((doc) =>
        doc.id === docId
          ? { ...doc, lastChunkIndex: chunkIndex, lastPositionSec: timeSec }
          : doc
      ),
    }));
  },
}));
