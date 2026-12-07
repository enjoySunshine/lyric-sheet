import { InvalidPatchError } from './errors.js';
import type { LyricsEntry, LyricsPatch, SynchronizedLyricsText } from './types.js';

/** Validated lyrics entry used by the format writers. */
export interface NormalizedLyricsEntry {
  text?: string | undefined;
  language?: string | undefined;
  descriptor?: string | undefined;
  contentType?: number | undefined;
  timeStampFormat?: number | undefined;
  syncText: readonly SynchronizedLyricsText[];
}

/** Storage families that share one lyrics write rule. */
export type LyricsStorage = 'id3v2' | 'vorbis' | 'plainText';

/**
 * What each lyrics storage family keeps.
 *
 * This is the single comparison table for lyrics support: the writers below
 * only name their storage family and call the matching helper. Adding a
 * container means adding it to an existing family, or defining a new row here
 * together with a helper, rather than deciding field-by-field in a writer.
 *
 * For one patch entry with `text` (two lines), `language`, `descriptor`,
 * `contentType: 1`, `timeStampFormat: 2` and two `syncText` lines at 1250 and
 * 3500, the read-back is:
 *
 * | family | entries | language | descriptor | per-line times | timeStampFormat |
 * |--------|---------|----------|------------|----------------|-----------------|
 * | id3v2 | 2 (plain USLT, then synchronized SYLT) | kept | kept | kept | 0 then 2 |
 * | vorbis | 1 | dropped | dropped | kept (LRC) | 2 (milliseconds) |
 * | plainText | 1 | dropped | dropped | dropped | 0 |
 */
export interface LyricsStorageRules {
  /** Human-readable storage used by this family. */
  readonly storage: string;
  /** Containers routed to this family, for the overview. */
  readonly containers: readonly string[];
  /** Whether `language` survives a write/read cycle. */
  readonly keepsLanguage: boolean;
  /** Whether `descriptor` survives a write/read cycle. */
  readonly keepsDescriptor: boolean;
  /** Whether the caller's `contentType` survives; otherwise the read-back value is fixed. */
  readonly keepsContentType: boolean;
  /** Whether the caller's `timeStampFormat` survives; otherwise the read-back value is fixed. */
  readonly keepsTimeStampFormat: boolean;
  /** Whether per-line timestamps survive a write/read cycle. */
  readonly keepsPerLineTimestamps: boolean;
  /** Whether one entry carrying both `text` and `syncText` reads back as two entries. */
  readonly splitsCombinedEntry: boolean;
  /** Which representation wins when an entry carries both `text` and `syncText`. */
  readonly prefers: 'both' | 'synchronized' | 'text';
  /** Value the reader derives for `contentType` when `keepsContentType` is false. */
  readonly contentTypeOnRead: string;
  /** Value the reader derives for `timeStampFormat` when `keepsTimeStampFormat` is false. */
  readonly timeStampFormatOnRead: string;
}

export const LYRICS_STORAGE_RULES = {
  id3v2: {
    storage: 'USLT frames for plain text, SYLT frames for synchronized text',
    containers: ['MP3', 'ADTS AAC', 'WAV'],
    keepsLanguage: true,
    keepsDescriptor: true,
    keepsContentType: true,
    keepsTimeStampFormat: true,
    keepsPerLineTimestamps: true,
    splitsCombinedEntry: true,
    prefers: 'both',
    contentTypeOnRead: 'text stored in the frame header',
    timeStampFormatOnRead: 'text stored in the frame header'
  },
  vorbis: {
    storage: 'one LYRICS field: plain text, or LRC when syncText is present',
    containers: ['FLAC', 'Ogg Vorbis', 'Ogg Opus'],
    keepsLanguage: false,
    keepsDescriptor: false,
    keepsContentType: false,
    keepsTimeStampFormat: false,
    keepsPerLineTimestamps: true,
    splitsCombinedEntry: false,
    prefers: 'synchronized',
    contentTypeOnRead: 'always 1 (lyrics)',
    timeStampFormatOnRead: '2 (milliseconds) when syncText is present, otherwise 0'
  },
  plainText: {
    storage: 'one text field (WM/Lyrics, Lyrics, ©lyr)',
    containers: ['WMA/ASF', 'APEv2', 'MP4'],
    keepsLanguage: false,
    keepsDescriptor: false,
    keepsContentType: false,
    keepsTimeStampFormat: false,
    keepsPerLineTimestamps: false,
    splitsCombinedEntry: false,
    prefers: 'text',
    contentTypeOnRead: 'always 1 (lyrics)',
    timeStampFormatOnRead: 'always 0 (not synchronized)'
  }
} as const satisfies Record<LyricsStorage, LyricsStorageRules>;

/**
 * Normalize every supported lyrics shape to the same entry list.
 *
 * A bare empty string, an empty array and `null` all mean "remove lyrics".
 * Explicit entries keep empty text, which allows round-tripping an empty
 * `USLT`/`LYRICS` value that carries a language or descriptor.
 */
export function normalizeLyrics(value: LyricsPatch | undefined): NormalizedLyricsEntry[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return value.length === 0 ? null : [{ text: value, syncText: [] }];
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? null : value.map((entry, index) => normalizeEntry(entry, index));
  }
  if (typeof value === 'object') {
    return [normalizeEntry(value as LyricsEntry, 0)];
  }
  throw new InvalidPatchError('lyrics must be a string, a lyrics entry, an array of lyrics entries, or null');
}

/** Text representation for formats that store only un-synchronized lyrics. */
export function lyricsText(entry: NormalizedLyricsEntry): string {
  if (entry.text !== undefined) {
    return entry.text;
  }
  return entry.syncText.map(line => line.text).join('\n');
}

/** Serialize synchronized lyrics as LRC with millisecond timestamps. */
export function lyricsToLrc(entry: NormalizedLyricsEntry): string {
  if (entry.timeStampFormat !== 2) {
    throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
  }
  return entry.syncText
    .map(line => {
      if (line.timestamp === undefined) {
        throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
      }
      if (/[\r\n]/.test(line.text)) {
        throw new InvalidPatchError('Vorbis synchronized lyrics line text must not contain CR or LF');
      }
      const ms = line.timestamp;
      const seconds = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
      return `[${String(Math.floor(ms / 60000)).padStart(2, '0')}:${seconds}]${line.text}`;
    })
    .join('\n');
}

/**
 * One ID3 lyrics frame planned from a common entry, before frame encoding.
 *
 * `id3v2` is the only storage family that can express two representations of
 * the same entry: a combined entry becomes `USLT` followed by `SYLT`, which is
 * why it reads back as two common entries.
 */
export interface Id3LyricsFramePlan {
  id: 'USLT' | 'SYLT';
  value: {
    language?: string | undefined;
    descriptor?: string | undefined;
    text?: string;
    contentType?: number;
    timeStampFormat?: number;
    syncText?: readonly SynchronizedLyricsText[];
  };
}

/**
 * Plan ID3 frames for every entry, following the `id3v2` rules.
 *
 * A SYLT is written when there are synchronized lines, or when an explicit
 * timestamp format of 1/2 must preserve an empty synchronized entry. A USLT is
 * written when plain text is supplied, or when no SYLT is written at all, so
 * an empty entry still carries its language and descriptor.
 */
export function lyricsToId3Frames(entries: readonly NormalizedLyricsEntry[]): Id3LyricsFramePlan[] {
  const frames: Id3LyricsFramePlan[] = [];
  for (const entry of entries) {
    // An empty SYLT still carries its timestamp format in common.lyrics.
    const synchronized = entry.syncText.length > 0 || entry.timeStampFormat === 1 || entry.timeStampFormat === 2;
    if (entry.text !== undefined || !synchronized) {
      frames.push({
        id: 'USLT',
        value: { language: entry.language, descriptor: entry.descriptor, text: entry.text ?? '' }
      });
    }
    if (synchronized) {
      frames.push({
        id: 'SYLT',
        value: {
          language: entry.language,
          descriptor: entry.descriptor,
          contentType: entry.contentType ?? 1,
          timeStampFormat: entry.timeStampFormat ?? 2,
          syncText: entry.syncText
        }
      });
    }
  }
  return frames;
}

/**
 * One `LYRICS` value per entry, following the `vorbis` rules.
 *
 * A single field cannot hold plain text and synchronized text at the same
 * time, so synchronized lines take precedence.
 */
export function lyricsToVorbisValues(entries: readonly NormalizedLyricsEntry[]): string[] {
  return entries.map(entry => (entry.syncText.length > 0 ? lyricsToLrc(entry) : (entry.text ?? '')));
}

/** One plain-text value per entry, following the `plainText` rules. */
export function lyricsToPlainTextValues(entries: readonly NormalizedLyricsEntry[]): string[] {
  return entries.map(lyricsText);
}

function normalizeEntry(entry: string | LyricsEntry, index: number): NormalizedLyricsEntry {
  if (typeof entry === 'string') {
    return { text: entry, syncText: [] };
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new InvalidPatchError(`lyrics[${index}] must be a string or a lyrics entry`);
  }
  const text = optionalString(entry.text, `lyrics[${index}].text`);
  const language = optionalString(entry.language, `lyrics[${index}].language`);
  const descriptor = optionalString(entry.descriptor, `lyrics[${index}].descriptor`);
  if (entry.contentType !== undefined && !Number.isInteger(entry.contentType)) {
    throw new InvalidPatchError(`lyrics[${index}].contentType must be an integer`);
  }
  if (entry.timeStampFormat !== undefined && !Number.isInteger(entry.timeStampFormat)) {
    throw new InvalidPatchError(`lyrics[${index}].timeStampFormat must be an integer`);
  }
  return {
    text,
    language,
    descriptor,
    contentType: entry.contentType,
    timeStampFormat: entry.timeStampFormat,
    syncText: normalizeSyncText(entry.syncText, index)
  };
}

function normalizeSyncText(
  value: readonly SynchronizedLyricsText[] | undefined,
  index: number
): readonly SynchronizedLyricsText[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new InvalidPatchError(`lyrics[${index}].syncText must be an array`);
  }
  return value.map((line, lineIndex) => {
    if (typeof line !== 'object' || line === null || Array.isArray(line) || typeof line.text !== 'string') {
      throw new InvalidPatchError(`lyrics[${index}].syncText[${lineIndex}] must have a text property`);
    }
    if (line.timestamp !== undefined && (!Number.isInteger(line.timestamp) || line.timestamp < 0)) {
      throw new InvalidPatchError(`lyrics[${index}].syncText[${lineIndex}].timestamp must be a non-negative integer`);
    }
    return { text: line.text, timestamp: line.timestamp ?? undefined };
  });
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InvalidPatchError(`${label} must be a string`);
  }
  return value;
}
