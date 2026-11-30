import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  DocumentSummary,
  PlaybackPosition,
  TextChunk,
  UserPreferences,
} from '../types/app';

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
}

const DB_NAME = 'listenbook-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<ListenBookDB>> | null = null;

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

export async function deleteStoredDocument(docId: string): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'chunks', 'positions'], 'readwrite');
    await tx.objectStore('documents').delete(docId);
    await tx.objectStore('chunks').delete(docId);
    await tx.objectStore('positions').delete(docId);
    await tx.done;
  } catch {
    // Ignore storage error
  }
}

export async function clearAudioAndRuntimeCaches(): Promise<number> {
  let clearedCount = 0;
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
