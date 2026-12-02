export type ScreenId = 'library' | 'upload' | 'player' | 'settings';

export type VoiceOption = 'female' | 'male';

export type PlaybackSpeed = 1 | 1.25 | 1.5 | 2;

export type BassLevel = 'off' | 'low' | 'medium' | 'high';

export type ThemePreference = 'light' | 'dark' | 'system';

export type AmbientSoundPreset = 'off' | 'rain' | 'warmth' | 'brown' | 'breeze';

export interface UserPreferences {
  defaultVoice: VoiceOption;
  defaultSpeed: PlaybackSpeed;
  defaultBass: BassLevel;
  theme: ThemePreference;
  ambientSound: AmbientSoundPreset;
  ambientVolume: number;
}

export interface SavedChapterMp3Meta {
  key: string;
  docId: string;
  chapterNumber: number;
  chapterTitle: string;
  fileName: string;
  voice: VoiceOption;
  bass: BassLevel;
  ambientSound: AmbientSoundPreset;
  sizeBytes: number;
  savedAt: number;
}

export interface SentenceSpan {
  index: number;
  text: string;
  startChar: number;
  endChar: number;
}

export interface TextChunk {
  index: number;
  chapterIndex: number;
  chapterTitle: string;
  pageStart: number;
  pageEnd: number;
  text: string;
  charCount: number;
  estimatedDurationSec: number;
  sentences: SentenceSpan[];
}

export interface ChapterInfo {
  index: number;
  title: string;
  pageStart: number;
  startChunkIndex: number;
}

export interface ParserStats {
  headersFootersStripped: number;
  hyphensRejoined: number;
  ocrPages: number;
  emptyPagesSkipped: number;
  tablesExtracted: number;
  footnotesStripped: number;
}

export interface DocumentSummary {
  id: string;
  title: string;
  author: string;
  fileName?: string;
  fileType: 'pdf' | 'docx';
  fileSizeBytes: number;
  pageCount: number;
  chapterCount: number;
  chunkCount: number;
  createdAt: number;
  lastChunkIndex: number;
  lastPositionSec: number;
  durationEstSec: number;
  chapters?: ChapterInfo[];
  stats?: ParserStats;
}

export interface ChunksResponse {
  documentId: string;
  totalChunks: number;
  offset: number;
  limit: number;
  chunks: TextChunk[];
}

export interface PlaybackPosition {
  docId: string;
  chunkIndex: number;
  timeSec: number;
  updatedAt: number;
}

export type InstallDetectionMethod =
  | 'standalone-media'
  | 'ios-standalone'
  | 'related-apps'
  | 'appinstalled-flag'
  | 'none';
