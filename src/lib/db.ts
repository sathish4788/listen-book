import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  AmbientSoundPreset,
  BassLevel,
  DocumentSummary,
  PlaybackPosition,
  SavedChapterMp3Meta,
  TextChunk,
  UserPreferences,
  VoiceOption,
} from '../types/app';

interface SavedAudioRecord {
  key: string;
  docProfile: string;
  docId: string;
  chunkIndex: number;
  blob: Blob;
  savedAt: number;
}

export interface SavedChapterMp3Record extends SavedChapterMp3Meta {
  blob: Blob;
}

interface ListenBookDB extends DBSchema {
  meta: {
    key: string;
    value: unknown;
  };
  documents: {
    key: string;
    value: DocumentSummary;
    indexes: { 'by-createdAt': number };
  };
  chunks: {
    key: string;
    value: {
      docId: string;
      chunks: TextChunk[];
      updatedAt: number;
    };
  };
  positions: {
    key: string;
    value: PlaybackPosition;
  };
  audioBlobs: {
    key: string;
    value: SavedAudioRecord;
    indexes: {
      'by-doc-profile': string;
      'by-doc': string;
    };
  };
  chapterMp3s: {
    key: string;
    value: SavedChapterMp3Record;
    indexes: {
      'by-doc': string;
    };
  };
}

const DB_NAME = 'listenbook-db';
const DB_VERSION = 4;

let dbPromise: Promise<IDBPDatabase<ListenBookDB>> | null = null;
let persistentStorageRequested = false;

export function makeAudioProfile(
  docId: string,
  voice: VoiceOption,
  bass: BassLevel
): string {
  return `${docId}|${voice}|${bass}`;
}

export function makeAudioKey(
  docId: string,
  chunkIndex: number,
  voice: VoiceOption,
  bass: BassLevel
): string {
  return `${docId}|${voice}|${bass}|${chunkIndex}`;
}

export function makeChapterMp3Key(docId: string, chapterNumber: number): string {
  return `${docId}|chp|${chapterNumber}`;
}

/**
 * Politely requests persistent device storage so mobile browsers (Android Chrome /
 * installed PWAs) keep saved chapter MP3s and books safely on phone storage.
 */
export async function requestPersistentPhoneStorage(): Promise<boolean> {
  if (persistentStorageRequested) return true;
  persistentStorageRequested = true;
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.persist === 'function'
    ) {
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore unsupported storage persist API
  }
  return false;
}

export function getDB(): Promise<IDBPDatabase<ListenBookDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ListenBookDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta');
        }
        if (!db.objectStoreNames.contains('documents')) {
          const docStore = db.createObjectStore('documents', { keyPath: 'id' });
          docStore.createIndex('by-createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('chunks')) {
          db.createObjectStore('chunks', { keyPath: 'docId' });
        }
        if (!db.objectStoreNames.contains('positions')) {
          db.createObjectStore('positions', { keyPath: 'docId' });
        }
        if (!db.objectStoreNames.contains('audioBlobs')) {
          const audioStore = db.createObjectStore('audioBlobs', { keyPath: 'key' });
          audioStore.createIndex('by-doc-profile', 'docProfile');
          audioStore.createIndex('by-doc', 'docId');
        }
        if (!db.objectStoreNames.contains('chapterMp3s')) {
          const mp3Store = db.createObjectStore('chapterMp3s', { keyPath: 'key' });
          mp3Store.createIndex('by-doc', 'docId');
        }
      },
    });
  }
  return dbPromise;
}

export async function getStoredPreferences(): Promise<Partial<UserPreferences> | null> {
  try {
    const db = await getDB();
    const prefs = await db.get('meta', 'preferences');
    return (prefs as Partial<UserPreferences>) ?? null;
  } catch {
    return null;
  }
}

export async function saveStoredPreferences(prefs: UserPreferences): Promise<void> {
  try {
    const db = await getDB();
    await db.put('meta', prefs, 'preferences');
  } catch {
    // Graceful fallback when IndexedDB is restricted
  }
}

export async function getStoredInstalledFlag(): Promise<boolean> {
  try {
    const db = await getDB();
    const value = await db.get('meta', 'pwa_installed');
    return value === true;
  } catch {
    return false;
  }
}

export async function setStoredInstalledFlag(installed: boolean): Promise<void> {
  try {
    const db = await getDB();
    await db.put('meta', installed, 'pwa_installed');
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export async function saveDocumentWithChunks(
  summary: DocumentSummary,
  chunks: TextChunk[]
): Promise<void> {
  try {
    void requestPersistentPhoneStorage();
    const db = await getDB();
    const tx = db.transaction(['documents', 'chunks'], 'readwrite');
    await tx.objectStore('documents').put(summary);
    await tx.objectStore('chunks').put({
      docId: summary.id,
      chunks,
      updatedAt: Date.now(),
    });
    await tx.done;
  } catch {
    // Graceful fallback if quota exceeded
  }
}

export async function getStoredDocuments(): Promise<DocumentSummary[]> {
  try {
    const db = await getDB();
    const docs = await db.getAll('documents');
    return docs.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function getStoredDocumentChunks(docId: string): Promise<TextChunk[] | null> {
  try {
    const db = await getDB();
    const entry = await db.get('chunks', docId);
    return entry?.chunks ?? null;
  } catch {
    return null;
  }
}

export async function savePlaybackPosition(
  docId: string,
  chunkIndex: number,
  timeSec: number
): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['positions', 'documents'], 'readwrite');
    await tx.objectStore('positions').put({
      docId,
      chunkIndex,
      timeSec,
      updatedAt: Date.now(),
    });
    const doc = await tx.objectStore('documents').get(docId);
    if (doc) {
      await tx.objectStore('documents').put({
        ...doc,
        lastChunkIndex: chunkIndex,
        lastPositionSec: timeSec,
      });
    }
    await tx.done;
  } catch {
    // Graceful fallback if IndexedDB write fails
  }
}

export async function getPlaybackPosition(
  docId: string
): Promise<PlaybackPosition | null> {
  try {
    const db = await getDB();
    return (await db.get('positions', docId)) ?? null;
  } catch {
    return null;
  }
}

export async function saveAudioBlob(
  docId: string,
  chunkIndex: number,
  voice: VoiceOption,
  bass: BassLevel,
  blob: Blob
): Promise<void> {
  try {
    void requestPersistentPhoneStorage();
    const db = await getDB();
    await db.put('audioBlobs', {
      key: makeAudioKey(docId, chunkIndex, voice, bass),
      docProfile: makeAudioProfile(docId, voice, bass),
      docId,
      chunkIndex,
      blob,
      savedAt: Date.now(),
    });
  } catch {
    // Ignore quota errors gracefully
  }
}

export async function getSavedAudioBlob(
  docId: string,
  chunkIndex: number,
  voice: VoiceOption,
  bass: BassLevel
): Promise<Blob | null> {
  try {
    const db = await getDB();
    const record = await db.get('audioBlobs', makeAudioKey(docId, chunkIndex, voice, bass));
    if (record?.blob && record.blob.size >= 256) {
      return record.blob;
    }
    return null;
  } catch {
    return null;
  }
}

export async function deleteSavedAudioBlob(
  docId: string,
  chunkIndex: number,
  voice: VoiceOption,
  bass: BassLevel
): Promise<void> {
  try {
    const db = await getDB();
    await db.delete('audioBlobs', makeAudioKey(docId, chunkIndex, voice, bass));
  } catch {
    // Ignore delete errors
  }
}

export async function getScannedChunkIndices(
  docId: string,
  voice: VoiceOption,
  bass: BassLevel
): Promise<number[]> {
  try {
    const db = await getDB();
    const profile = makeAudioProfile(docId, voice, bass);
    const keys = await db.getAllKeysFromIndex('audioBlobs', 'by-doc-profile', profile);
    const indices: number[] = [];
    for (const key of keys) {
      const lastPipe = String(key).lastIndexOf('|');
      if (lastPipe >= 0) {
        const idx = Number.parseInt(String(key).slice(lastPipe + 1), 10);
        if (Number.isInteger(idx) && idx >= 0) {
          indices.push(idx);
        }
      }
    }
    return indices;
  } catch {
    return [];
  }
}

export async function getScannedCountsMap(
  docIds: string[],
  voice: VoiceOption,
  bass: BassLevel
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (docIds.length === 0) return counts;
  try {
    const db = await getDB();
    await Promise.all(
      docIds.map(async (docId) => {
        const profile = makeAudioProfile(docId, voice, bass);
        counts[docId] = await db.countFromIndex('audioBlobs', 'by-doc-profile', profile);
      })
    );
  } catch {
    // Return partial/empty counts gracefully
  }
  return counts;
}

// --- Chapter MP3 Phone Storage Helpers ---

export async function saveChapterMp3ToPhone(params: {
  docId: string;
  chapterNumber: number;
  chapterTitle: string;
  fileName: string;
  voice: VoiceOption;
  bass: BassLevel;
  ambientSound: AmbientSoundPreset;
  blob: Blob;
}): Promise<SavedChapterMp3Meta> {
  void requestPersistentPhoneStorage();
  const key = makeChapterMp3Key(params.docId, params.chapterNumber);
  const record: SavedChapterMp3Record = {
    key,
    docId: params.docId,
    chapterNumber: params.chapterNumber,
    chapterTitle: params.chapterTitle,
    fileName: params.fileName,
    voice: params.voice,
    bass: params.bass,
    ambientSound: params.ambientSound,
    sizeBytes: params.blob.size,
    savedAt: Date.now(),
    blob: params.blob,
  };
  try {
    const db = await getDB();
    await db.put('chapterMp3s', record);
  } catch {
    // Allow immediate download even if device storage quota is tight
  }
  const { blob: _omit, ...meta } = record;
  return meta;
}

export async function getSavedChapterMp3Metas(
  docId: string
): Promise<SavedChapterMp3Meta[]> {
  try {
    const db = await getDB();
    const records = await db.getAllFromIndex('chapterMp3s', 'by-doc', docId);
    return records
      .map(({ blob: _omit, ...meta }) => meta)
      .sort((a, b) => a.chapterNumber - b.chapterNumber);
  } catch {
    return [];
  }
}

export async function getSavedChapterMp3Record(
  docId: string,
  chapterNumber: number
): Promise<SavedChapterMp3Record | null> {
  try {
    const db = await getDB();
    const rec = await db.get('chapterMp3s', makeChapterMp3Key(docId, chapterNumber));
    return rec && rec.blob && rec.blob.size >= 256 ? rec : null;
  } catch {
    return null;
  }
}

export async function deleteSavedChapterMp3(
  docId: string,
  chapterNumber: number
): Promise<void> {
  try {
    const db = await getDB();
    await db.delete('chapterMp3s', makeChapterMp3Key(docId, chapterNumber));
  } catch {
    // Ignore delete error
  }
}

export async function deleteSavedChapterMp3sForDoc(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const keys = await db.getAllKeysFromIndex('chapterMp3s', 'by-doc', docId);
    if (keys.length === 0) return;
    const tx = db.transaction('chapterMp3s', 'readwrite');
    for (const key of keys) {
      await tx.store.delete(key);
    }
    await tx.done;
  } catch {
    // Ignore delete errors
  }
}

export async function deleteSavedAudioForDoc(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const keys = await db.getAllKeysFromIndex('audioBlobs', 'by-doc', docId);
    if (keys.length === 0) return;
    const tx = db.transaction('audioBlobs', 'readwrite');
    for (const key of keys) {
      await tx.store.delete(key);
    }
    await tx.done;
  } catch {
    // Ignore delete errors
  }
}

export async function deleteStoredDocument(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'chunks', 'positions'], 'readwrite');
    await tx.objectStore('documents').delete(docId);
    await tx.objectStore('chunks').delete(docId);
    await tx.objectStore('positions').delete(docId);
    await tx.done;
    await deleteSavedAudioForDoc(docId);
    await deleteSavedChapterMp3sForDoc(docId);
  } catch {
    // Ignore storage error
  }
}

export async function clearAudioAndRuntimeCaches(): Promise<number> {
  let clearedCount = 0;
  try {
    const db = await getDB();
    const audioCount = await db.count('audioBlobs');
    if (audioCount > 0) {
      await db.clear('audioBlobs');
      clearedCount += 1;
    }
    const mp3Count = await db.count('chapterMp3s');
    if (mp3Count > 0) {
      await db.clear('chapterMp3s');
      clearedCount += 1;
    }
  } catch {
    // Ignore IndexedDB errors
  }

  if (typeof window !== 'undefined' && 'caches' in window) {
    const cacheNames = await window.caches.keys();
    for (const name of cacheNames) {
      if (!name.startsWith('workbox-precache')) {
        const deleted = await window.caches.delete(name);
        if (deleted) clearedCount += 1;
      }
    }
  }
  return clearedCount;
}
