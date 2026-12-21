#!/usr/bin/env node
// Helps get the dialogue of a video on its own. Three steps, each a mode:
//
//   extract  take the sound out of the video as flac, ready to send to voice isolation. Splits it in
//            parts when it is over 50 MB or 600 s, the limits of isolate_voice. The video is not sent.
//   join     put the clean voice parts it gave back into one file again
//   spans    measure where the speech is in a clean voice file and write dialogue_spans.json
//
//   node extract_dialogue.mjs --mode extract --video in.mp4 --out folder
//   node extract_dialogue.mjs --mode join --parts a.wav --parts b.wav --out voice.wav
//   node extract_dialogue.mjs --mode spans --audio voice.wav --out dialogue_spans.json

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { analyseAudio } from './audio_spans.mjs';
import { fail, probe, runFfmpeg } from './common.mjs';

export const MAX_BYTES = 50_000_000;
export const MAX_SECONDS = 600;
// Parts a little under the limit, so a part never lands on the edge.
const PART_SECONDS = 540;
const SAFE_BYTES = 45_000_000;

const round = (n) => Number(n.toFixed(2));

export function splitPlan(duration, maxSeconds = PART_SECONDS) {
  const count = Math.max(1, Math.ceil(duration / maxSeconds));
  const length = duration / count;
  return Array.from({ length: count }, (_, i) => ({
    start: round(i * length),
    length: round(length),
  }));
}

function makeFolder(folder) {
  if (existsSync(folder)) {
    if (!statSync(folder).isDirectory()) fail('--out must be a folder.');
    if (readdirSync(folder).length > 0)
      fail(`${folder} is not empty. Choose a new folder with --out.`);
  } else {
    mkdirSync(folder, { recursive: true });
  }
}

async function extract(values) {
  if (!values.video || !values.out) fail('Give --video and --out.');
  const videoPath = path.resolve(values.video);
  if (!existsSync(videoPath) || !statSync(videoPath).isFile())
    fail('The video file does not exist.');
  const info = probe(videoPath, 'video');
  if (!info.hasAudio) fail('The video has no sound, so there is no dialogue to extract.');
  const folder = path.resolve(values.out);
  makeFolder(folder);
  const parts = splitPlan(info.duration, info.duration > MAX_SECONDS ? PART_SECONDS : Infinity);
  const files = [];
  for (const [n, part] of parts.entries()) {
    const file = path.join(folder, `audio_${String(n + 1).padStart(2, '0')}.flac`);
    // 44.1 kHz stereo first. If a part is still too big, it is made again as mono.
    const range = parts.length > 1 ? ['-ss', String(part.start), '-t', String(part.length)] : [];
    await runFfmpeg(['-i', videoPath, ...range, '-vn', '-ar', '44100', '-c:a', 'flac', file]);
    files.push({ file, start: part.start, seconds: part.length, bytes: statSync(file).size });
  }
  const big = files.filter((f) => f.bytes > SAFE_BYTES);
  for (const f of big) {
    const mono = f.file.replace(/\.flac$/, '_mono.flac');
    const range = parts.length > 1 ? ['-ss', String(f.start), '-t', String(f.seconds)] : [];
    await runFfmpeg(['-i', videoPath, ...range, '-vn', '-ac', '1', '-ar', '44100', mono]);
    f.file = mono;
    f.bytes = statSync(mono).size;
    if (f.bytes > MAX_BYTES) fail('A part of the sound is still over 50 MB. Use a shorter video.');
  }
  return {
    parts: files.map((f) => ({
      file: f.file,
      start_seconds: f.start,
      seconds: f.seconds,
      megabytes: round(f.bytes / 1_000_000),
    })),
    total_seconds: round(info.duration),
    limits: 'isolate_voice takes audio up to 50 MB and 600 s per file',
  };
}

async function join(values) {
  const parts = values.parts ?? [];
  if (parts.length < 2 || !values.out) fail('Give two or more --parts and an --out file.');
  for (const p of parts) if (!existsSync(p)) fail(`${p} does not exist.`);
  const out = path.resolve(values.out);
  const inputs = parts.flatMap((p) => ['-i', path.resolve(p)]);
  const labels = parts.map((_, i) => `[${i}:a]`).join('');
  await runFfmpeg([
    ...inputs,
    '-filter_complex',
    `${labels}concat=n=${parts.length}:v=0:a=1[a]`,
    '-map',
    '[a]',
    out,
  ]);
  return { output: out, duration_seconds: round(probe(out, 'joined voice').duration) };
}

async function spans(values) {
  if (!values.audio || !values.out) fail('Give --audio and --out.');
  const audio = path.resolve(values.audio);
  if (!existsSync(audio)) fail('The audio file does not exist.');
  const out = path.resolve(values.out);
  if (existsSync(out)) fail(`${out} already exists. Choose another name with --out.`);
  const found = await analyseAudio(audio, probe(audio, 'voice').duration);
  writeFileSync(out, JSON.stringify({ spans: found.spans }, null, 2));
  return { output: out, spans: found.spans, speech_seconds: found.speech_seconds };
}

const OPTIONS = {
  mode: { type: 'string' },
  video: { type: 'string' },
  audio: { type: 'string' },
  parts: { type: 'string', multiple: true },
  out: { type: 'string' },
};

export async function run(values) {
  if (values.mode === 'extract') return extract(values);
  if (values.mode === 'join') return join(values);
  if (values.mode === 'spans') return spans(values);
  return fail('Give --mode extract, join or spans.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await run(values)));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
