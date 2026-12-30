#!/usr/bin/env node
// Times a video built in code from its narration. The folder holds script.json (the lines) and
// audio/<id>.mp3 (one file per line), and gets narration.json (when each scene starts and how long
// it lasts) and narration.wav (all the lines on one track that fits those times).
//
//   node narration.mjs plan --dir <folder>    which lines still need audio, and their words
//   node narration.mjs build --dir <folder>   measure the audio and write the two files

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number, runFfmpeg } from './common.mjs';

const MAX_LINES = 100;
const MAX_TOTAL_SECONDS = 1800; // the whole track is held in memory
const TOO_LONG = `The narration is over ${MAX_TOTAL_SECONDS / 60} minutes.`;
const RATE = 48_000;
const BYTES_PER_SAMPLE = 2;
const SILENCE = 104; // about -50 dB, under any speech and over what an mp3 makes of silence
const KEEP_SAMPLES = Math.round(0.03 * RATE); // left around the voice, so no first or last sound is clipped
// The id is a file name, so nothing that could leave the audio folder
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const round3 = (n) => Math.round(n * 1000) / 1000;
// Counted the way Listen2it charges: by spaces
const wordCount = (text) => text.trim().split(/\s+/).filter(Boolean).length;
const audioFile = (id) => `audio/${id}.mp3`;

// Checks script.json and fills in the defaults
export function checkScript(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.lines)) {
    fail('script.json needs a list called lines.');
  }
  const { voice, language, custom_voice_id: custom } = raw;
  if (custom && (voice || language)) fail('Give voice and language, or custom_voice_id, not both.');
  if (!custom && !(voice && language)) fail('script.json needs voice and language, or custom_voice_id.');
  if (raw.lines.length < 1) fail('script.json needs at least one line.');
  if (raw.lines.length > MAX_LINES) fail(`script.json can have at most ${MAX_LINES} lines.`);

  const gap = number(raw.gap, 'gap', 0, 30, 0.3);
  const seen = new Set();
  const lines = raw.lines.map((line, i) => {
    const id = line?.id;
    if (typeof id !== 'string' || !ID.test(id)) {
      fail(`Line ${i + 1} needs an id made of letters, numbers, - and _, at most 40 of them.`);
    }
    // Windows and macOS treat Hook.mp3 and hook.mp3 as one file
    if (seen.has(id.toLowerCase())) fail(`The id "${id}" is used twice.`);
    seen.add(id.toLowerCase());
    if (typeof line.text !== 'string' || !line.text.trim()) fail(`The line "${id}" has no text.`);
    return {
      id,
      text: line.text,
      gap_after: number(line.gap_after, `gap_after of "${id}"`, 0, 60, gap),
    };
  });
  return {
    voice: custom ? `custom/${custom}` : `${language}/${voice}`,
    fps: number(raw.fps, 'fps', 1, 240, 30),
    lead_in: number(raw.lead_in, 'lead_in', 0, 60, 0),
    lines,
  };
}

// Whether a line has to be made. `saved` is the line in the last build and `hash` is of the file
// that is there now. A line that did not change is never made again, because it would be charged
// again. One that did change is covered once a different file is in its place.
export function needsAudio(line, voice, saved, hash) {
  if (!hash) return true;
  if (!saved) return false;
  const changed = saved.text !== line.text || saved.voice !== voice;
  return changed && saved.audio_sha256 === hash;
}

// When each line is spoken and how long its scene lasts. A scene runs until the next line starts,
// and the first one also covers the lead in. Frames are cut from the same clock, so they never drift.
export function layOut(script, seconds) {
  const frame = (t) => Math.round(t * script.fps);
  let sceneStart = 0;
  let start = script.lead_in;
  const lines = script.lines.map((line, i) => {
    const end = round3(start + seconds[i]);
    const sceneEnd = round3(end + line.gap_after);
    const placed = {
      id: line.id,
      text: line.text,
      file: audioFile(line.id),
      seconds: seconds[i],
      start: round3(start),
      end,
      scene_start: sceneStart,
      scene_end: sceneEnd,
      scene_start_frame: frame(sceneStart),
      scene_frames: frame(sceneEnd) - frame(sceneStart),
    };
    sceneStart = sceneEnd;
    start = sceneEnd;
    return placed;
  });
  return { fps: script.fps, duration_seconds: sceneStart, total_frames: frame(sceneStart), lines };
}

function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    fail(`Could not read ${file} (${err.code}).`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(`${file} is not valid JSON.`);
  }
}

function load(dir) {
  const script = checkScript(readJson(path.join(dir, 'script.json')));
  const lastBuild = path.join(dir, 'narration.json');
  const saved = new Map(
    existsSync(lastBuild) ? readJson(lastBuild).lines.map((line) => [line.id, line]) : []
  );
  const hashes = script.lines.map(({ id }) => {
    const file = path.join(dir, audioFile(id));
    return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
  });
  const missing = script.lines.filter((line, i) =>
    needsAudio(line, script.voice, saved.get(line.id), hashes[i])
  );
  return { script, hashes, missing };
}

function plan(dir) {
  const { script, missing } = load(dir);
  const toMake = missing.map(({ id, text }) => ({ id, text, words: wordCount(text) }));
  return {
    to_make: toMake,
    words: toMake.reduce((sum, line) => sum + line.words, 0),
    keep: script.lines.filter((line) => !missing.includes(line)).map((line) => line.id),
  };
}

function wavHeader(dataBytes) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + dataBytes, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * BYTES_PER_SAMPLE, 28);
  head.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(dataBytes, 40);
  return head;
}

// Speech files start and end with a little silence, up to most of a second. Left in, it would add
// to every gap and the voice would come in after its scene does.
function trimSilence(pcm) {
  const count = pcm.length / BYTES_PER_SAMPLE;
  const loud = (i) => Math.abs(pcm.readInt16LE(i * BYTES_PER_SAMPLE)) > SILENCE;
  let first = 0;
  while (first < count && !loud(first)) first++;
  let last = count - 1;
  while (last > first && !loud(last)) last--;
  const from = Math.max(0, first - KEEP_SAMPLES);
  const to = Math.min(count, last + 1 + KEEP_SAMPLES);
  return first === count ? null : pcm.subarray(from * BYTES_PER_SAMPLE, to * BYTES_PER_SAMPLE);
}

// The sound itself, decoded. Its size is the exact length, which an mp3 header only estimates.
async function decode(dir, id, temp) {
  const out = path.join(temp, `${id}.pcm`);
  const format = ['-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le'];
  try {
    await runFfmpeg(['-i', path.join(dir, audioFile(id)), ...format, out]);
  } catch (err) {
    fail(`Could not read the audio of "${id}", download it again. ${err.message.split('\n')[0]}`);
  }
  const voice = trimSilence(readFileSync(out));
  if (!voice) fail(`The audio of "${id}" is silent, download it again.`);
  return voice;
}

// Written beside the target and moved over it, so a failed run leaves the last good build alone
function replaceFile(file, content) {
  writeFileSync(`${file}.tmp`, content);
  renameSync(`${file}.tmp`, file);
}

async function build(dir) {
  const { script, hashes, missing } = load(dir);
  if (missing.length) {
    fail(`These lines need new audio first: ${missing.map((line) => line.id).join(', ')}.`);
  }

  const temp = mkdtempSync(path.join(tmpdir(), 'narration-'));
  try {
    const sounds = [];
    let total = 0;
    for (const { id } of script.lines) {
      const pcm = await decode(dir, id, temp);
      total += pcm.length / BYTES_PER_SAMPLE / RATE;
      if (total > MAX_TOTAL_SECONDS) fail(TOO_LONG);
      sounds.push(pcm);
    }
    // Rounded up to a millisecond, so every sound fits the time it is given
    const seconds = sounds.map((pcm) => Math.ceil(pcm.length / BYTES_PER_SAMPLE / (RATE / 1000)) / 1000);
    const timed = layOut(script, seconds);
    if (timed.duration_seconds > MAX_TOTAL_SECONDS) fail(TOO_LONG); // the pauses count too

    const track = Buffer.alloc(Math.round(timed.duration_seconds * RATE) * BYTES_PER_SAMPLE);
    timed.lines.forEach((line, i) => sounds[i].copy(track, Math.round(line.start * RATE) * BYTES_PER_SAMPLE));

    const result = {
      ...timed,
      track: 'narration.wav',
      lines: timed.lines.map((line, i) => ({ ...line, voice: script.voice, audio_sha256: hashes[i] })),
    };
    replaceFile(path.join(dir, 'narration.wav'), Buffer.concat([wavHeader(track.length), track]));
    replaceFile(path.join(dir, 'narration.json'), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { dir: { type: 'string' } },
    allowPositionals: true,
  });
  const run = { plan, build }[positionals[0]];
  if (!run || !values.dir) fail('Use: narration.mjs plan|build --dir <folder>');
  console.log(JSON.stringify(await run(path.resolve(values.dir))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
