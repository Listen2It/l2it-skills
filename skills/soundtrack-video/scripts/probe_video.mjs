#!/usr/bin/env node
// Reads a video on this computer and writes a few small pictures from it, so a soundtrack can be
// planned without the video leaving the machine. Prints JSON: length, size, sound, the scene cuts and
// the pictures (512 px wide jpg, one from the middle of each long shot).
//
//   node probe_video.mjs --video in.mp4 --out frames-folder [--frames 12 | --per-shot] [--sheet]
//                        [--events] [--event-threshold 0.02] [--min-change 12] [--max-events 150]
//                        [--cut-threshold 0.35]
//
// --events also finds the smaller changes that are not hard cuts, such as a new element appearing
// or a caption coming in, or an icon popping in (found by watching small areas of the picture, not
// only the whole frame), and writes a before and after picture for each one (events_*.jpg), so a
// sound can be planned for it. An explainer with no cuts at all still gets its events.
//
// It also says what kind of sound the video has (mute, dialogue, dialogue_with_bed, music_or_noise)
// and where the speech is. That part is a guess from loudness. --sheet writes a few contact sheets
// (many small pictures on one image) instead of single pictures, so a long video fits in 1 to 4 images.
// Everything is written inside the --out folder only.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { analyseAudio, classify } from './audio_spans.mjs';
import { fail, number, probe, runFfmpeg } from './common.mjs';
import { MIN_CELLS, findLocalEvents } from './local_events.mjs';

const FRAME_WIDTH = 512;
const MIN_FRAMES = 6;
const MAX_FRAMES = 20;
const MAX_SHOT_FRAMES = 60;
const SHEET_COLUMNS = 5;
const SHEET_ROWS = 4;
const SHEET_TILE_WIDTH = 288;
const FRAMES_PER_MINUTE = 14;
const MIN_SHOT_SEC = 0.6;
const EVENT_THRESHOLD = 0.02;
const EVENT_MERGE_SEC = 0.8;
// Every event drives a sound effect, so the list is long. Only the strongest get a picture.
const MAX_EVENTS = 150;
const MAX_EVENT_PICTURES = 48;
const EVENT_STRIP_WIDTH = 256;
const EVENT_BEFORE_SEC = 0.15;
const EVENT_AFTER_SEC = 0.35;
const SAME_EVENT_SEC = 0.3;
const EVENT_SHEET = { columns: 2, rows: 6, prefix: 'events' };
// Pictures are spread across the video instead of taken from the strongest events alone
const OPENING_SEC = 15;
const PER_MOTION_PICTURES = 3;
const FRAME_SHEET = { columns: SHEET_COLUMNS, rows: SHEET_ROWS, prefix: 'sheet' };

const round = (n) => Number(n.toFixed(2));
const NOTE =
  'Speech spans are a guess from loudness. With music or noise under the speech they are rough; they are measured again from the clean voice after isolation.';

export function defaultFrameCount(duration) {
  const wanted = Math.round((duration / 60) * FRAMES_PER_MINUTE);
  return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, wanted));
}

// Shots are the stretches between cuts. Very short ones are merged into the previous shot.
export function shotsFrom(cuts, duration) {
  const edges = [0, ...cuts.filter((c) => c > 0 && c < duration), duration].sort((a, b) => a - b);
  const shots = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const [start, end] = [edges[i], edges[i + 1]];
    const last = shots.at(-1);
    if (last && end - start < MIN_SHOT_SEC) last.end = end;
    else shots.push({ start, end });
  }
  return shots;
}

// The middle of the longest shots, then spread the rest evenly if there are too few shots.
export function pickFrameTimes(shots, duration, count) {
  const middles = shots
    .map((s) => ({ time: (s.start + s.end) / 2, length: s.end - s.start }))
    .sort((a, b) => b.length - a.length)
    .slice(0, count)
    .map((s) => s.time);
  const times = middles.map((t) => round(Math.min(t, duration - 0.05)));
  for (let i = 0; i < count && times.length < count; i++) {
    const even = round(((i + 0.5) * duration) / count);
    if (times.every((t) => Math.abs(t - even) >= MIN_SHOT_SEC)) times.push(even);
  }
  return times.sort((a, b) => a - b);
}

async function findCuts(videoPath, threshold) {
  const stderr = await runFfmpeg(
    ['-i', videoPath, '-an', '-vf', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'],
    { loglevel: 'info' }
  );
  return [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]));
}

// Every frame whose scene score is above the threshold, as { time, score }
export function parseSceneScores(stderr) {
  return [...stderr.matchAll(/pts_time:([0-9.]+)[^\n]*\n[^\n]*lavfi\.scene_score=([0-9.]+)/g)].map(
    (m) => ({ time: Number(m[1]), score: Number(m[2]) })
  );
}

// Changes that are close together are one event (a slide in takes a few frames). The strongest
// score of the group stands for it. A score above the cut threshold is a cut, below it a change.
// How big a change is: a whole new screen, a block or a map, or a small label
export function eventSize(score) {
  if (score >= 0.15) return 'large';
  return score >= 0.06 ? 'medium' : 'small';
}

// A whole new screen is a transition and gets its own sound
const TRANSITION_SCORE = 0.15;
const TRANSITION_CELL_SHARE = 0.6;
const FRAME_CELLS = 576;

export function eventType(score, cutThreshold) {
  if (score > cutThreshold) return 'cut';
  return score >= TRANSITION_SCORE ? 'transition' : 'change';
}

export function mergeEvents(scores, cutThreshold, max = MAX_EVENTS) {
  const merged = [];
  for (const { time, score } of [...scores].sort((a, b) => a.time - b.time)) {
    const last = merged.at(-1);
    if (last && time - last.end <= EVENT_MERGE_SEC) {
      last.end = time;
      last.score = Math.max(last.score, score);
    } else {
      merged.push({ time, score, end: time });
    }
  }
  return merged
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .sort((a, b) => a.time - b.time)
    .map(({ time, score, end }) => ({
      time: round(time),
      end: round(end),
      score: Number(score.toFixed(3)),
      type: eventType(score, cutThreshold),
      size: eventSize(score),
      motion: eventType(score, cutThreshold) === 'change' ? 'change' : 'transition',
    }));
}

// Rank for keeping the most important events when there are too many: cuts, then big changes
const importance = (e) => {
  const rank =
    e.type === 'cut' || e.type === 'transition' ? 3 : { large: 2, medium: 1, small: 0 }[e.size];
  return rank * 1000 + (e.cells ?? (e.score ?? 0) * 576);
};

const SHAPE_FIELDS = ['x', 'y', 'w', 'h', 'drift', 'direction', 'duration', 'salience', 'cells'];

const shapeOf = (event) =>
  Object.fromEntries(SHAPE_FIELDS.filter((k) => event[k] !== undefined).map((k) => [k, event[k]]));

// Whole picture changes (scene score) and small things appearing (local cells) in one list. A
// local event next to a scene event is the same moment, so the scene event keeps it.
export function combineEvents(scene, local, max = MAX_EVENTS) {
  const all = scene.map((e) => ({ ...e, source: 'scene' }));
  for (const e of local) {
    const full = e.cells >= FRAME_CELLS * TRANSITION_CELL_SHARE;
    const same = all.find((s) => Math.abs(s.time - e.time) <= SAME_EVENT_SEC);
    if (same) {
      // The scene event keeps the moment, but a full screen change is a transition
      if (full && same.type === 'change') {
        Object.assign(same, { type: 'transition', size: 'large', end: Math.max(same.end, e.end) });
      }
      // The scene score says nothing about where or how. The local event does, so keep its shape.
      Object.assign(same, shapeOf(e), { motion: same.type === 'change' ? e.motion : 'transition' });
      continue;
    }
    all.push({
      ...e,
      type: full ? 'transition' : 'change',
      motion: full ? 'transition' : (e.motion ?? 'change'),
      source: 'local',
    });
  }
  return all
    .sort((a, b) => importance(b) - importance(a))
    .slice(0, max)
    .sort((a, b) => a.time - b.time);
}

async function findEvents(videoPath, threshold, cutThreshold, { max, minCells }) {
  const stderr = await runFfmpeg(
    [
      ...['-i', videoPath, '-an', '-vf'],
      `select='gt(scene,${threshold})',metadata=print:key=lavfi.scene_score`,
      ...['-f', 'null', '-'],
    ],
    { loglevel: 'info', keep: 4_000_000 }
  );
  const scene = mergeEvents(parseSceneScores(stderr), cutThreshold, 500);
  const local = await findLocalEvents(videoPath, { minCells });
  return combineEvents(scene, local, max);
}

async function meanVolume(videoPath) {
  const stderr = await runFfmpeg(
    ['-i', videoPath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    {
      loglevel: 'info',
    }
  );
  const match = /mean_volume: (-?[0-9.]+) dB/.exec(stderr);
  return match ? Number(match[1]) : null;
}

function emptyFolder(folder) {
  if (existsSync(folder)) {
    if (!statSync(folder).isDirectory()) fail('--out must be a folder.');
    if (readdirSync(folder).length > 0)
      fail(`${folder} is not empty. Choose a new folder with --out.`);
  } else {
    mkdirSync(folder, { recursive: true });
  }
}

const labelFilter = (time) =>
  `drawtext=text='${time.toFixed(1)}s':x=4:y=4:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6`;

// drawtext needs a font; some ffmpeg builds have none. Then the sheet has no labels and the
// times come from the JSON instead.
async function canLabel() {
  try {
    await runFfmpeg([
      ...['-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.1'],
      ...['-vf', labelFilter(1), '-frames:v', '1', '-f', 'null', '-'],
    ]);
    return true;
  } catch {
    return false;
  }
}

// ffmpeg's concat list quotes with ', so a ' in the path is closed, escaped and reopened
export function concatLine(file) {
  return `file '${file
    .split(path.sep)
    .join('/')
    .replaceAll("'", String.raw`'\''`)}'`;
}

// Contact sheets of up to 5 x 4 pictures, in time order, left to right and top to bottom.
async function writeSheets(frames, folder, layout = FRAME_SHEET) {
  const per = layout.columns * layout.rows;
  const sheets = [];
  for (let from = 0; from < frames.length; from += per) {
    const group = frames.slice(from, from + per);
    const columns = Math.min(layout.columns, group.length);
    const rows = Math.ceil(group.length / columns);
    const list = path.join(folder, '.frames', `${layout.prefix}${sheets.length}.txt`);
    const lines = group.flatMap((f) => [concatLine(f.file), 'duration 1']);
    writeFileSync(list, lines.join('\n'));
    const file = path.join(
      folder,
      `${layout.prefix}_${String(sheets.length + 1).padStart(2, '0')}.jpg`
    );
    await runFfmpeg([
      ...['-f', 'concat', '-safe', '0', '-i', list],
      ...['-vf', `tile=${columns}x${rows}:padding=2:margin=2`, '-frames:v', '1', '-q:v', '4', file],
    ]);
    sheets.push({ file, columns, rows, times: group.map((f) => f.time) });
  }
  return sheets;
}

// Which events get a picture. Taking the strongest skews to the big late ones and misses the
// opening, where an explainer pops a dozen small things in. So: everything in the opening, then a
// few of every kind of movement, then the strongest of the rest.
export function pickEventPictures(events, max = MAX_EVENT_PICTURES) {
  const chosen = new Set();
  const add = (event) => {
    if (chosen.size < max) chosen.add(event);
  };
  const strongestFirst = (list) => [...list].sort((a, b) => importance(b) - importance(a));
  for (const event of events.filter((e) => e.time <= OPENING_SEC)) add(event);
  const kinds = new Map();
  for (const event of events) {
    const kind = event.motion ?? 'change';
    kinds.set(kind, [...(kinds.get(kind) ?? []), event]);
  }
  for (const list of kinds.values()) {
    for (const event of strongestFirst(list).slice(0, PER_MOTION_PICTURES)) add(event);
  }
  for (const event of strongestFirst(events)) add(event);
  return [...chosen].sort((a, b) => a.time - b.time);
}

// One small picture per event: the frame just before it next to the frame just after it
async function writeEventSheets(videoPath, allEvents, folder, duration, labelled) {
  const events = pickEventPictures(allEvents);
  const work = path.join(folder, '.frames');
  const strips = [];
  for (const [n, event] of events.entries()) {
    const before = Math.max(0, event.time - EVENT_BEFORE_SEC);
    const after = Math.min(duration - 0.05, event.time + EVENT_AFTER_SEC);
    const out = path.join(work, `event_${String(n + 1).padStart(2, '0')}.jpg`);
    const label = labelled ? `,${labelFilter(event.time)}` : '';
    const scale = `scale=${EVENT_STRIP_WIDTH}:-2`;
    await runFfmpeg([
      ...['-ss', String(before), '-i', videoPath],
      ...['-ss', String(after), '-i', videoPath],
      ...['-filter_complex', `[0:v]${scale}[a];[1:v]${scale}[b];[a][b]hstack${label}`],
      ...['-frames:v', '1', '-q:v', '4', out],
    ]);
    strips.push({ time: event.time, file: out });
  }
  return writeSheets(strips, folder, EVENT_SHEET);
}

export async function probeVideo(values) {
  if (!values.video || !values.out) fail('Give --video and --out.');
  const videoPath = path.resolve(values.video);
  if (!existsSync(videoPath) || !statSync(videoPath).isFile())
    fail('The video file does not exist.');
  const info = probe(videoPath, 'video');
  if (!info.hasVideo || !info.duration) fail('The video file has no picture to use.');
  const count = number(
    values.frames,
    '--frames',
    1,
    MAX_SHOT_FRAMES,
    defaultFrameCount(info.duration)
  );
  const threshold = number(values['cut-threshold'], '--cut-threshold', 0.05, 0.95, 0.35);
  const folder = path.resolve(values.out);
  emptyFolder(folder);

  const wantEvents = Boolean(values.events);
  const eventThreshold = number(
    values['event-threshold'],
    '--event-threshold',
    0.01,
    0.34,
    EVENT_THRESHOLD
  );
  // One pass over the picture finds both: the cuts are the events that score above the cut threshold.
  const maxEvents = number(values['max-events'], '--max-events', 1, 200, MAX_EVENTS);
  const minCells = number(values['min-change'], '--min-change', 1, 100, MIN_CELLS);
  const events = wantEvents
    ? await findEvents(videoPath, eventThreshold, threshold, { max: maxEvents, minCells })
    : [];
  const cuts = wantEvents
    ? events.filter((e) => e.type === 'cut').map((e) => e.time)
    : (await findCuts(videoPath, threshold)).map(round);
  const shots = shotsFrom(wantEvents ? events.map((e) => e.time) : cuts, info.duration);
  const wanted = values['per-shot'] ? Math.min(MAX_SHOT_FRAMES, Math.max(1, shots.length)) : count;
  const times = pickFrameTimes(shots, info.duration, wanted);
  const sheet = Boolean(values.sheet);
  const labelled = (sheet || wantEvents) && (await canLabel());
  // With --sheet the single pictures are only a step on the way, so they go in a work folder
  // inside --out and are removed again.
  const work = path.join(folder, '.frames');
  const frameFolder = sheet ? work : folder;
  if (sheet || wantEvents) mkdirSync(work);
  const frames = [];
  try {
    for (const [n, time] of times.entries()) {
      const file = path.join(
        frameFolder,
        `frame_${String(n + 1).padStart(2, '0')}_${time.toFixed(1)}s.jpg`
      );
      const width = sheet ? SHEET_TILE_WIDTH : FRAME_WIDTH;
      const label = labelled ? `,${labelFilter(time)}` : '';
      await runFfmpeg([
        ...['-ss', String(time), '-i', videoPath, '-frames:v', '1'],
        ...['-vf', `scale=${width}:-2${label}`, '-q:v', '4', file],
      ]);
      frames.push({ time, file });
    }
    const sheets = sheet ? await writeSheets(frames, folder) : undefined;
    const eventSheets = wantEvents
      ? await writeEventSheets(videoPath, events, folder, info.duration, labelled)
      : undefined;
    return await describe({
      ...{ info, videoPath, cuts, shots, sheets },
      ...{ frames: sheet ? [] : frames, events: wantEvents ? events : undefined, eventSheets },
    });
  } finally {
    if (sheet || wantEvents) rmSync(work, { recursive: true, force: true });
  }
}

async function describe({ info, videoPath, cuts, shots, frames, sheets, events, eventSheets }) {
  const meanDb = info.hasAudio ? await meanVolume(videoPath) : null;
  const audio =
    info.hasAudio && meanDb !== null && meanDb >= -60
      ? await analyseAudio(videoPath, info.duration)
      : null;
  const type = classify({
    hasAudio: info.hasAudio,
    meanDb,
    spans: audio?.spans ?? [],
    floorDb: audio?.floor_db ?? -120,
  });
  return {
    duration_seconds: round(info.duration),
    width: info.width,
    height: info.height,
    megabytes: round(info.bytes / 1_000_000),
    has_audio: info.hasAudio,
    mean_volume_db: meanDb,
    audio_type: type,
    speech_spans: audio?.spans ?? [],
    speech_seconds: audio?.speech_seconds ?? 0,
    speech_note: NOTE,
    cuts,
    shots: shots.map((s) => ({ start: round(s.start), end: round(s.end) })),
    frames,
    ...(sheets ? { sheets } : {}),
    ...(events ? { events, event_sheets: eventSheets } : {}),
  };
}

const OPTIONS = {
  video: { type: 'string' },
  out: { type: 'string' },
  frames: { type: 'string' },
  'per-shot': { type: 'boolean' },
  sheet: { type: 'boolean' },
  events: { type: 'boolean' },
  'event-threshold': { type: 'string' },
  'max-events': { type: 'string' },
  'min-change': { type: 'string' },
  'cut-threshold': { type: 'string' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await probeVideo(values)));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
