#!/usr/bin/env node
/**
 * Lyrics round-trip spot check.
 *
 * Writes the same lyrics patch (language zho, descriptor 主歌, two plain lines,
 * and two synchronized lines at 1250 / 3500 ms) into one FLAC, one ID3v2.4 MP3
 * and one Ogg Opus sample, then prints the `common.lyrics` array read back as
 * JSON. Use this to compare the three container families against
 * `LYRICS_STORAGE_RULES` in `lib/write/core/lyrics.ts`.
 *
 * Usage: node check-lyrics.mjs
 * Requires the compiled library: run `yarn build:test` first.
 */
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const libUrl = pathToFileURL(path.join(root, 'lib', 'index.js'));

let parseFile;
let updateFile;
try {
  ({ parseFile, updateFile } = await import(libUrl.href));
} catch (error) {
  console.error('Cannot load lib/index.js. Run `yarn build:test` first.');
  throw error;
}

const lyrics = {
  language: 'zho',
  descriptor: '主歌',
  text: '第一行\n第二行',
  contentType: 1,
  timeStampFormat: 2,
  syncText: [
    { text: '第一行', timestamp: 1250 },
    { text: '第二行', timestamp: 3500 }
  ]
};

const samples = [
  { name: 'FLAC (vorbis family)', file: 'test/samples/flac/01. Make It Out Alive.flac' },
  {
    name: 'MP3 ID3v2.4 (id3v2 family)',
    file: "test/samples/mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"
  },
  { name: 'Ogg Opus (vorbis family)', file: 'test/samples/ogg/generated-opus.opus' }
];

const directory = await mkdtemp(path.join(tmpdir(), 'check-lyrics-'));
try {
  for (const sample of samples) {
    const target = path.join(directory, path.basename(sample.file));
    await copyFile(path.join(root, sample.file), target);
    await updateFile(target, { lyrics });
    const metadata = await parseFile(target);
    // Print the lyrics array exactly as the reader returns it, including key order.
    console.log(`=== ${sample.name}`);
    console.log(JSON.stringify(metadata.common.lyrics));
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
