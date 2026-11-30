import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  BassLevel,
  DocumentSummary,
  PlaybackPosition,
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
}

const DB_NAME = 'listenbook-db';
const DB_VERSION = 3;

let dbPromise: Promise<IDBPDatabase<ListenBookDB>> | null = null;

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
  } catch {
    // Ignore storage error
  }
}

export async function clearAudioAndRuntimeCaches(): Promise<number> {
  let clearedCount = 0;
  try {
    const db = await getDB();
    const count = await db.count('audioBlobs');
    if (count > 0) {
      await db.clear('audioBlobs');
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
