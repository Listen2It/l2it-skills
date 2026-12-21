#!/usr/bin/env node
// Puts voice lines, sound effects and music on a video that is on this computer, with the local
// ffmpeg, so the video never has to be uploaded. The mix values follow the soundtrack research
// engine (engine/config/engine.yaml): voice about -16 LUFS, music under it, ducked while speech plays.
//
//   node mix_timeline.mjs --video in.mp4 --timeline timeline.json [--out result.mp4]
//
// timeline.json:
//   { "tracks": [
//       { "kind": "voice", "file": "line1.mp3", "start": 1.0, "end": 4.0 },   // end = the slot the line must fit
//       { "kind": "sfx", "file": "whoosh.mp3", "start": 7.5, "volume": 0.8 },
//       { "kind": "music", "file": "bed.mp3", "fade_in": 1, "fade_out": 3 } ],
//     "duck_db": 8, "music_lufs": -24, "voice_lufs": -16, "target_lufs": -16,
//     "keep_video_audio": false, "video_volume": 0.3 }
//
// For a video that already has speech, add a dialogue track (the clean voice, from 0, never fitted):
//   { "kind": "dialogue", "file": "voice.wav", "spans": [{ "start": 1, "end": 3.2 }] }
// Narration is then kept out of the dialogue. Background sound and music cues:
//   { "kind": "ambience", "file": "wind.mp3", "start": 0, "end": 30, "fade_in": 1, "fade_out": 1 }
//   { "kind": "music", "file": "calm.mp3", "start": 0, "end": 40, "crossfade": 2 }
//   { "kind": "music", "file": "tense.mp3", "start": 40, "end": 80 }
// Music, background sound and (with a dialogue track) sound effects are lowered under all speech.
// Sound effects can also come from a cue sheet made by cue_sheet.mjs, which carries the pan, the
// pitch and the length of every hit:
//   { "cues_file": "cues.json", "tracks": [ ... ] }

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number, probe, runFfmpeg } from './common.mjs';
import { fitLines } from './fit_lines.mjs';
import { findHit } from './sfx_hit.mjs';
import { pitchFilters } from './sfx_kit.mjs';

const SAMPLE_RATE = 44100;
const KINDS = ['dialogue', 'voice', 'ambience', 'sfx', 'music'];
const GROUPS = ['dialogue', 'voice', 'ambience', 'sfx', 'sfxfree', 'music'];
const COPYABLE = new Set(['h264', 'hevc']);
const DUCK_ATTACK_SEC = 0.15;
const DUCK_RELEASE_SEC = 0.45;
const DUCK_HOLD_SEC = 0.2;
const AMBIENCE_DUCK_DB = 4;
const SFX_TARGET_PEAK_DB = -20;
const SFX_MAX_BOOST_DB = 12;
const SFX_MAX_CUT_DB = 24;
const SFX_DUCK_DB = 4;
const MAX_TRACKS = 400;
// A long story has a long graph. It goes in a file, so no command line limit applies.
const MAX_GRAPH_CHARS = 2_000_000;
const MAX_LOOP_COPIES = 60;
const DEFAULT_CROSSFADE_SEC = 2;
const JOIN_SPANS_SEC = 0.6;
const MAX_LOOP_SAMPLES = 2_000_000_000;

// Where a sound sits across the picture. A balance, not a true pan: nothing is ever boosted, and
// nothing is ever hard panned, which on laptop speakers reads as a mistake.
export const panFilter = (pan) =>
  `pan=stereo|c0=${Math.min(1, 1 - pan).toFixed(3)}*c0|c1=${Math.min(1, 1 + pan).toFixed(3)}*c1`;

const sec = (n) => Number(n).toFixed(3);
const ms = (n) => Math.max(0, Math.round(n * 1000));
const stereo = `aresample=${SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo`;
// loudnorm hands on a layout that a bare aresample cannot negotiate in ffmpeg 4.4, which is what
// the desktop sandbox has: it stops with "Cannot select channel layout". Saying the format
// outright works on 4.4 and on 8.
const settle = `aformat=sample_fmts=fltp:sample_rates=${SAMPLE_RATE}:channel_layouts=stereo`;
const normalise = (lufs) => `loudnorm=I=${lufs}:TP=-1.5:LRA=11,${settle}`;

// Music gain while the voice speaks: 1 in the gaps, down by duckDb during a line with a short
// ramp each side. The ramps and the hold follow voice_mix.py in the research engine.
export function duckExpression(spans, duckDb) {
  const terms = spans.map(({ start, end }) => {
    const rise = `(t-${sec(start - DUCK_HOLD_SEC - DUCK_ATTACK_SEC)})/${DUCK_ATTACK_SEC}`;
    const fall = `(${sec(end + DUCK_HOLD_SEC + DUCK_RELEASE_SEC)}-t)/${DUCK_RELEASE_SEC}`;
    return `clip(min(${rise},${fall}),0,1)`;
  });
  const envelope = terms.reduce((acc, term) => (acc === null ? term : `max(${acc},${term})`), null);
  return `pow(10,-${duckDb}*${envelope}/20)`;
}

// Speech spans that nearly touch are one span, which keeps the duck expression short.
export function joinSpans(spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const joined = [];
  for (const s of sorted) {
    const last = joined.at(-1);
    if (last && s.start - last.end < JOIN_SPANS_SEC) last.end = Math.max(last.end, s.end);
    else joined.push({ start: s.start, end: s.end });
  }
  return joined;
}

const groupMix = (labels, out) =>
  labels.length === 1
    ? `[${labels[0]}]anull[${out}]`
    : `${labels.map((l) => `[${l}]`).join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0[${out}]`;

// tracks: [{ kind, index (ffmpeg input number), start, volume, fade_in, fade_out, duration, tempo }]
// Pure, so the graph can be tested without ffmpeg.
export function buildFilterGraph(tracks, opts) {
  const { videoDuration, keepVideoAudio, videoVolume, duckDb, voiceLufs, musicLufs, targetLufs } =
    opts;
  const ambienceLufs = opts.ambienceLufs ?? -34;
  const graph = [];
  const groups = Object.fromEntries(GROUPS.map((g) => [g, []]));
  const spans = [...(opts.dialogueSpans ?? [])];

  tracks.forEach((t, n) => {
    const label = `t${n}`;
    const chain = [stereo];
    const loops = t.kind === 'music' || t.kind === 'ambience';
    const slot = t.length ?? videoDuration - t.start;
    const curve = t.crossfaded ? ':curve=qsin' : '';
    if (loops) {
      const samples = Math.min(MAX_LOOP_SAMPLES, Math.ceil(t.duration * SAMPLE_RATE));
      chain.push(`aloop=loop=-1:size=${samples}`, `atrim=duration=${sec(slot)}`);
      chain.push('asetpts=PTS-STARTPTS', normalise(t.kind === 'music' ? musicLufs : ambienceLufs));
    } else if (t.tempo > 1.001) {
      chain.push(`atempo=${t.tempo}`);
    }
    if (t.head > 0) chain.push(`atrim=start=${sec(t.head)}`, 'asetpts=PTS-STARTPTS');
    if (t.fade_in > 0) chain.push(`afade=t=in:d=${sec(t.fade_in)}${curve}`);
    if (t.fade_out > 0) {
      const length = loops ? slot : t.duration / (t.tempo || 1);
      chain.push(
        `afade=t=out:st=${sec(Math.max(0, length - t.fade_out))}:d=${sec(t.fade_out)}${curve}`
      );
    }
    chain.push(`volume=${t.volume}`);
    if (t.pan) chain.push(panFilter(t.pan));
    if (t.kind === 'voice') spans.push({ start: t.start, end: t.start + t.duration / t.tempo });
    graph.push(`[${t.index}:a]${chain.join(',')}[${label}]`);
    const group = t.kind === 'sfx' && !t.duckUnderSpeech ? 'sfxfree' : t.kind;
    groups[group].push({ label, start: t.start });
  });
  const speech = joinSpans(spans);

  const delayed = (g, name) =>
    g.map((item, n) => {
      const out = `${name}${n}`;
      graph.push(`[${item.label}]adelay=${ms(item.start)}|${ms(item.start)}[${out}]`);
      return out;
    });
  const finals = [];
  const ducks = { music: duckDb, ambience: AMBIENCE_DUCK_DB, sfx: SFX_DUCK_DB };
  for (const kind of GROUPS) {
    if (groups[kind].length === 0) continue;
    const labels = delayed(groups[kind], `${kind}d`);
    graph.push(groupMix(labels, `${kind}m`));
    let last = `${kind}m`;
    if (kind === 'voice' || kind === 'dialogue') {
      graph.push(`[${last}]${normalise(voiceLufs)}[${kind}]`);
      last = kind;
    }
    if (ducks[kind] > 0 && speech.length > 0) {
      const gain = duckExpression(speech, ducks[kind]);
      graph.push(`[${last}]volume=volume='${gain}':eval=frame[${kind}duck]`);
      last = `${kind}duck`;
    }
    finals.push(last);
  }
  if (keepVideoAudio) {
    graph.push(`[0:a]${stereo},volume=${videoVolume}[bed]`);
    finals.push('bed');
  }
  const mixed = finals.length === 1 ? `[${finals[0]}]anull` : groupMixLabels(finals);
  graph.push(
    `${mixed},${opts.finalNorm ?? normalise(targetLufs)},alimiter=limit=0.95:level=disabled,atrim=duration=${sec(videoDuration)}[a]`
  );
  return graph.join(';');
}

const groupMixLabels = (labels) =>
  `${labels.map((l) => `[${l}]`).join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0`;

const inputArgs = (videoPath, trackFiles) => [
  '-i',
  videoPath,
  ...trackFiles.flatMap((f) => ['-i', f]),
];

// loudnorm in two passes: the first only measures, the second applies one steady gain
export const measureNorm = (lufs) =>
  `loudnorm=I=${lufs}:TP=-1.5:LRA=11:print_format=json,${settle}`;

export function readNormStats(stderr) {
  const block = stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1);
  try {
    const data = JSON.parse(block);
    const stats = {
      i: Number(data.input_i),
      tp: Number(data.input_tp),
      lra: Number(data.input_lra),
      thresh: Number(data.input_thresh),
      offset: Number(data.target_offset),
    };
    return Object.values(stats).every(Number.isFinite) ? stats : null;
  } catch {
    return null;
  }
}

// With no usable measurement (a silent mix), the one pass filter is used as before
export const applyNorm = (lufs, stats) =>
  stats
    ? `loudnorm=I=${lufs}:TP=-1.5:LRA=11:measured_I=${stats.i}:measured_TP=${stats.tp}:measured_LRA=${stats.lra}:measured_thresh=${stats.thresh}:offset=${stats.offset}:linear=true,${settle}`
    : normalise(lufs);

function graphFile(work, name, graph) {
  if (graph.length > MAX_GRAPH_CHARS) {
    fail(
      'The timeline is too big for one mix. Use fewer sound effects or split the video in parts.'
    );
  }
  const out = path.join(work, `${name}.ffgraph`);
  writeFileSync(out, graph);
  return out;
}

export function buildMixArgs({ videoPath, trackFiles, graphFile, outPath, video }) {
  const inputs = inputArgs(videoPath, trackFiles);
  const picture = COPYABLE.has(video.codec)
    ? ['-c:v', 'copy']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'];
  return [
    ...inputs,
    '-filter_complex_script',
    graphFile,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    ...picture,
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-t',
    sec(video.duration),
    '-movflags',
    '+faststart',
    outPath,
  ];
}

// One effect for every event the probe found, so none is left out. The sound depends on how big
// the change is, and a full screen transition gets its own sound. Each effect lands on the event
// (its hit is put there, see sfx_hit.mjs). An effect placed by hand within 0.4 s of an event
// stands in for it.
//   "auto_effects": { "events_file": "probe.json", "sounds": { "transition": "riser.wav",
//     "large": "whoosh.mp3", "medium": "swish.mp3", "small": "pop.mp3" }, "lead": 0.04 }
const AUTO_VOLUME = { large: 1, medium: 0.8, small: 0.6 };
const AUTO_SKIP_NEAR_SEC = 0.4;
const SIZES = ['large', 'medium', 'small'];
const TRANSITION_HIT_MAX_SEC = 0.5;
const NEAR_TRANSITION_SEC = 0.25;
const SAME_SOUND_GAP_SEC = 0.3;

// A size with no sound of its own uses the nearest size that has one
function nearestSize(size, available) {
  if (available.includes(size)) return size;
  return available.reduce((best, s) =>
    Math.abs(SIZES.indexOf(s) - SIZES.indexOf(size)) <
    Math.abs(SIZES.indexOf(best) - SIZES.indexOf(size))
      ? s
      : best
  );
}

export function expandAutoEffects(timeline) {
  const manual = Array.isArray(timeline.tracks) ? timeline.tracks : [];
  const auto = timeline.auto_effects;
  if (!auto) return manual;
  const sounds = auto.sounds ?? {};
  const available = SIZES.filter((size) => typeof sounds[size] === 'string');
  const hasTransition = typeof sounds.transition === 'string';
  if (available.length === 0 && !hasTransition) {
    fail('auto_effects needs at least one sound in sounds.');
  }
  let events = auto.events;
  if (auto.events_file) {
    try {
      const data = JSON.parse(readFileSync(auto.events_file, 'utf8'));
      events = Array.isArray(data) ? data : data.events;
    } catch {
      fail('auto_effects: the events file cannot be read.');
    }
  }
  if (!Array.isArray(events)) fail('auto_effects needs events or an events_file.');
  const lead = number(auto.lead, 'auto_effects lead', 0, 2, 0.04);
  const handPlaced = manual.filter((t) => t.kind === 'sfx').map((t) => Number(t.start));
  const valid = events.filter((e) => Number.isFinite(Number(e?.time)) && Number(e.time) >= 0);
  const span = (e) => ({
    from: Number(e.time),
    to: Math.max(Number(e.time), Number(e.end ?? e.time)),
  });
  const transitions = hasTransition
    ? valid.filter((e) => e.type === 'transition' || e.type === 'cut')
    : [];
  const cover = transitions.map(span);
  const made = [];
  for (const e of transitions) {
    const { from, to } = span(e);
    // A wipe peaks as it finishes. A cut has no length, so it peaks on the cut itself.
    const hit = Math.min(TRANSITION_HIT_MAX_SEC, Math.max(0, to - from));
    made.push({ kind: 'sfx', file: sounds.transition, start: from + hit, volume: 1 });
  }
  for (const event of valid) {
    if (transitions.includes(event)) continue;
    const time = Number(event.time);
    // A pop right at a transition would only muddy it
    if (
      cover.some((c) => time >= c.from - NEAR_TRANSITION_SEC && time <= c.to + NEAR_TRANSITION_SEC)
    ) {
      continue;
    }
    const start = Math.max(0, time - lead);
    const size = SIZES.includes(event.size) ? event.size : 'medium';
    // With a transition sound, a big change that is not a transition uses the lighter swish
    const wanted =
      hasTransition && size === 'large' && available.includes('medium') ? 'medium' : size;
    const use = nearestSize(wanted, available);
    made.push({ kind: 'sfx', file: sounds[use], start, volume: AUTO_VOLUME[size] });
  }
  made.sort((x, y) => x.start - y.start);
  // The same sound twice within a moment is one hit, so keep the stronger
  const kept = [];
  for (const m of made) {
    const prev = kept.at(-1);
    if (prev && prev.file === m.file && m.start - prev.start < SAME_SOUND_GAP_SEC) {
      if (m.volume > prev.volume) kept[kept.length - 1] = m;
      continue;
    }
    kept.push(m);
  }
  const free = kept.filter(
    (m) => !handPlaced.some((s) => Math.abs(s - m.start) <= AUTO_SKIP_NEAR_SEC)
  );
  return [...manual, ...free];
}

function readTimeline(file) {
  if (!file || !existsSync(file) || !statSync(file).isFile())
    fail('The timeline file does not exist.');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail('The timeline file is not valid JSON.');
  }
  data.tracks = [...expandAutoEffects(data), ...readCues(data)];
  if (data.tracks.length === 0) fail('The timeline has no tracks.');
  if (data.tracks.length > MAX_TRACKS) fail(`The timeline has more than ${MAX_TRACKS} tracks.`);
  return data;
}

// A cue sheet is a plain list of sound effect tracks. Keeping it in its own file means the cues
// can be rebuilt and the mix run again without the rest of the timeline being touched.
function readCues(timeline) {
  let cues = timeline.cues;
  if (timeline.cues_file) {
    try {
      const data = JSON.parse(readFileSync(timeline.cues_file, 'utf8'));
      cues = Array.isArray(data) ? data : data.cues;
    } catch {
      fail('The cues file cannot be read.');
    }
  }
  if (cues === undefined) return [];
  if (!Array.isArray(cues)) fail('cues must be a list of sound effects.');
  return cues;
}

function readTrack(raw, n, videoDuration) {
  const name = `Track ${n + 1}`;
  if (!KINDS.includes(raw.kind)) fail(`${name}: kind must be ${KINDS.join(', ')}.`);
  if (typeof raw.file !== 'string' || !existsSync(raw.file) || !statSync(raw.file).isFile()) {
    fail(`${name}: the audio file does not exist.`);
  }
  const free = raw.kind === 'music' || raw.kind === 'ambience' || raw.kind === 'dialogue';
  const start =
    raw.kind === 'dialogue' ? 0 : number(raw.start, `${name} start`, 0, videoDuration, 0);
  if (!free && raw.start === undefined) fail(`${name}: give a start time.`);
  const end = raw.end === undefined ? undefined : number(raw.end, `${name} end`, 0, 86400);
  if (end !== undefined && end <= start) fail(`${name}: end must be after start.`);
  return {
    kind: raw.kind,
    file: path.resolve(raw.file),
    start,
    end,
    volume: number(raw.volume, `${name} volume`, 0, 4, 1),
    fade_in: number(raw.fade_in, `${name} fade_in`, 0, 60, raw.kind === 'ambience' ? 0.5 : 0),
    fade_out: number(raw.fade_out, `${name} fade_out`, 0, 60, raw.kind === 'ambience' ? 0.5 : 0),
    crossfade:
      raw.crossfade === undefined ? undefined : number(raw.crossfade, `${name} crossfade`, 0, 30),
    duckUnderSpeech:
      raw.duck_under_speech === undefined ? undefined : Boolean(raw.duck_under_speech),
    pan: number(raw.pan, `${name} pan`, -1, 1, 0),
    pitch: number(raw.pitch, `${name} pitch`, -12, 12, 0),
    stretch: number(raw.stretch, `${name} stretch`, 0.5, 2, 1),
    hit: raw.hit === undefined ? undefined : number(raw.hit, `${name} hit`, 0, 60),
    matchPeak: raw.match_peak === undefined ? true : Boolean(raw.match_peak),
    spans: raw.kind === 'dialogue' ? readSpans(raw, name) : [],
  };
}

function readSpans(raw, name) {
  let list = raw.spans ?? [];
  if (raw.spans_file) {
    try {
      const data = JSON.parse(readFileSync(raw.spans_file, 'utf8'));
      list = Array.isArray(data) ? data : (data.spans ?? []);
    } catch {
      fail(`${name}: the spans file cannot be read.`);
    }
  }
  if (!Array.isArray(list)) fail(`${name}: spans must be a list of { start, end }.`);
  return list.map((sp) => {
    const start = number(sp?.start, `${name} span start`, 0, 86400);
    const end = number(sp?.end, `${name} span end`, 0, 86400);
    if (start === undefined || end === undefined || end <= start) {
      fail(`${name}: each span needs a start and a later end.`);
    }
    return { start, end };
  });
}

// Trims the silence off both ends of a voice line, so the slot and the length compare fairly
async function trimVoice(track, folder, n) {
  const out = path.join(folder, `voice${n}.wav`);
  const cut = 'silenceremove=start_periods=1:start_threshold=-40dB:detection=peak';
  await runFfmpeg(['-i', track.file, '-af', `${cut},areverse,${cut},areverse`, out]);
  const info = probe(out, 'trimmed voice');
  return { file: out, duration: info.duration };
}

export async function mixTimeline(values) {
  const videoPath = values.video
    ? path.resolve(values.video)
    : fail('Give --video and --timeline.');
  if (!existsSync(videoPath) || !statSync(videoPath).isFile())
    fail('The video file does not exist.');
  const video = probe(videoPath, 'video');
  if (!video.hasVideo || !video.duration) fail('The video file has no picture to use.');
  const timeline = readTimeline(values.timeline);
  const { dir, name } = path.parse(videoPath);
  const outPath = path.resolve(values.out ?? path.join(dir, `${name}-soundtrack.mp4`));
  if (outPath === videoPath) fail('The output must be a new file, never the original video.');
  if (existsSync(outPath)) fail(`${outPath} already exists. Choose another name with --out.`);

  const tracks = timeline.tracks.map((raw, n) => readTrack(raw, n, video.duration));
  const dialogue = tracks.filter((t) => t.kind === 'dialogue');
  if (dialogue.length > 1) fail('Use one dialogue track: the whole clean voice, from the start.');
  const dialogueSpans = dialogue.flatMap((t) => t.spans);
  // An effect is lowered under any speech unless it asks not to be, so it never hides a line.
  for (const t of tracks) t.duckUnderSpeech ??= true;
  const keepVideoAudio = Boolean(timeline.keep_video_audio) && video.hasAudio;
  const warnings = [];
  let measured = null;
  const work = mkdtempSync(path.join(tmpdir(), 'soundtrack-'));
  const partial = `${outPath}.part${process.pid}.mp4`;
  try {
    await prepareTracks(tracks, work, video.duration, warnings, dialogueSpans);
    const graphOptions = (finalNorm) => ({
      finalNorm,
      videoDuration: video.duration,
      dialogueSpans,
      ambienceLufs: number(timeline.ambience_lufs, 'ambience_lufs', -50, -5, -34),
      keepVideoAudio,
      videoVolume: number(timeline.video_volume, 'video_volume', 0, 4, 1),
      duckDb: number(timeline.duck_db, 'duck_db', 0, 30, 8),
      voiceLufs: number(timeline.voice_lufs, 'voice_lufs', -40, -5, -16),
      musicLufs: number(timeline.music_lufs, 'music_lufs', -40, -5, -24),
      targetLufs: number(timeline.target_lufs, 'target_lufs', -40, -5, -16),
    });
    const placed = tracks.map((t, n) => ({ ...t, index: n + 1 }));
    const trackFiles = tracks.map((t) => t.playFile);
    const target = graphOptions().targetLufs;
    // Loudness is set in two passes. One pass cannot hold the level when the voice comes and goes.
    const firstGraph = buildFilterGraph(placed, graphOptions(measureNorm(target)));
    const first = await runFfmpeg(
      [
        ...inputArgs(videoPath, trackFiles),
        '-filter_complex_script',
        graphFile(work, 'first', firstGraph),
        '-map',
        '[a]',
        '-f',
        'null',
        '-',
      ],
      { loglevel: 'info', keep: 4_000_000 }
    );
    const graph = buildFilterGraph(placed, graphOptions(applyNorm(target, readNormStats(first))));
    const args = buildMixArgs({
      videoPath,
      trackFiles,
      graphFile: graphFile(work, 'final', graph),
      outPath: partial,
      video,
    });
    await runFfmpeg(args);
    measured = await measureLoudness(partial);
    if (existsSync(outPath)) fail(`${outPath} already exists. Choose another name with --out.`);
    renameSync(partial, outPath);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return {
    output: outPath,
    duration_seconds: Number(video.duration.toFixed(2)),
    reencoded: !COPYABLE.has(video.codec),
    tracks: tracks.map((t) => ({ kind: t.kind, start: t.start, ...(t.fit ?? {}) })),
    levels: levelsReport(timeline, measured),
    warnings,
  };
}

// What the balance is. The measured number is the finished mix. The others are the settings that
// decide how far the music sits under the voice, so a bad balance shows in the report.
function levelsReport(timeline, measured) {
  const voice = number(timeline.voice_lufs, 'voice_lufs', -40, -5, -16);
  const music = number(timeline.music_lufs, 'music_lufs', -40, -5, -24);
  const duck = number(timeline.duck_db, 'duck_db', 0, 30, 8);
  return {
    measured_lufs: measured,
    music_below_voice_in_gaps_db: round1(voice - music),
    music_below_voice_under_speech_db: round1(voice - music + duck),
  };
}

const round1 = (n) => Number(n.toFixed(1));

// Integrated loudness of a finished file, in LUFS (null when it cannot be read)
async function measureLoudness(file) {
  const stderr = await runFfmpeg(['-i', file, '-vn', '-af', 'ebur128', '-f', 'null', '-'], {
    loglevel: 'info',
    keep: 4_000_000,
  });
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const match = /I:\s+(-?[0-9.]+) LUFS/.exec(summary);
  return match ? Number(match[1]) : null;
}

// Highest sample of a sound in dB, so a quiet effect and a loud one can be brought near each other
async function peakDb(file) {
  const stderr = await runFfmpeg(['-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], {
    loglevel: 'info',
  });
  const match = /max_volume: (-?[0-9.]+) dB/.exec(stderr);
  return match ? Number(match[1]) : null;
}

// Fills duration, playFile, tempo and the final start of every track. Voice lines are trimmed
// and fitted to their slots, music is looped by the graph when it is shorter than the video.
async function prepareTracks(tracks, work, videoDuration, warnings, dialogueSpans = []) {
  const voices = tracks.filter((t) => t.kind === 'voice').sort((a, b) => a.start - b.start);
  for (const [n, t] of voices.entries()) {
    const trimmed = await trimVoice(t, work, n);
    t.playFile = trimmed.file;
    t.duration = trimmed.duration;
    if (!t.duration) fail(`The voice line at ${t.start} s is silent.`);
  }
  const slotted = voices.map((t) => ({
    start: t.start,
    end: t.end ?? t.start + t.duration,
    duration: t.duration,
  }));
  fitLines(slotted, videoDuration, { blocked: dialogueSpans }).forEach((fit, n) => {
    const t = voices[n];
    t.start = fit.start;
    t.tempo = fit.tempo;
    t.fit = { status: fit.status, tempo: fit.tempo };
    if (fit.status === 'too long') {
      const hit = (fit.collides ?? []).map((c) => `${c.start}-${c.end} s`).join(', ');
      warnings.push(
        `The voice line at ${slotted[n].start} s needs ${fit.short_by} s more room` +
          (hit ? ` and runs into the dialogue at ${hit}.` : '.')
      );
    }
    if (t.start + t.duration / t.tempo > videoDuration) {
      warnings.push(`The voice line at ${slotted[n].start} s runs past the end of the video.`);
    }
  });
  const peaks = new Map();
  const hits = new Map();
  const variants = new Map();
  planMusicCues(tracks, videoDuration);
  for (const [n, t] of tracks.entries()) {
    if (t.kind === 'voice') continue;
    const info = probe(t.file, `${t.kind} audio`);
    if (!info.hasAudio || !info.duration) fail(`The ${t.kind} file ${t.file} has no sound.`);
    t.playFile = t.file;
    t.duration = info.duration;
    t.tempo = 1;
    if (t.kind === 'sfx') await applyVariant(t, variants, work);
    if (t.kind === 'ambience') t.length = (t.end ?? videoDuration) - t.start;
    const needed = t.length ?? videoDuration - t.start;
    if (t.crossfaded || t.kind === 'ambience') {
      await loopSmoothly(t, needed, work, n, warnings);
    } else if (t.kind === 'music' && info.duration < needed - 0.5) {
      warnings.push(
        `The music is ${info.duration.toFixed(0)} s, shorter than the video, so it loops.`
      );
    }
    // A made library levels its sounds against each other. Matching their peaks here would flatten
    // that, so a track can say not to.
    if (t.kind === 'sfx' && t.matchPeak) {
      if (!peaks.has(t.playFile)) peaks.set(t.playFile, await peakDb(t.playFile));
      const peak = peaks.get(t.playFile);
      if (peak !== null) {
        const gain = Math.max(
          -SFX_MAX_CUT_DB,
          Math.min(SFX_MAX_BOOST_DB, SFX_TARGET_PEAK_DB - peak)
        );
        t.volume *= 10 ** (gain / 20);
      }
    }
    if (t.kind === 'sfx') {
      // start is where the sound should land. The file starts earlier by its lead-in.
      // A sound that knows where it lands says so; the rest are measured
      if (t.hit === undefined && !hits.has(t.playFile)) {
        hits.set(t.playFile, await findHit(t.playFile));
      }
      const hit = t.hit ?? hits.get(t.playFile);
      const fileStart = t.start - hit;
      t.head = Math.max(0, -fileStart);
      t.start = Math.max(0, fileStart);
      if (t.start + t.duration - t.head > videoDuration + 0.05) {
        warnings.push(`The sound effect at ${t.start} s is cut at the end of the video.`);
      }
    }
  }
}

// The same kit sound is played at a slightly different pitch and length each time, so a hundred
// pops are not one pop repeated. It is baked into a file, once per combination, because the hit
// and the peak have to be measured from what is actually played.
async function applyVariant(track, variants, work) {
  const pitch = track.pitch ?? 0;
  const stretch = track.stretch ?? 1;
  const stretched = Math.abs(stretch - 1) > 0.001;
  if (!pitch && !stretched) return;
  const key = `${track.file}|${pitch}|${stretch}`;
  if (!variants.has(key)) {
    const out = path.join(work, `sfx${variants.size}.wav`);
    const filters = [...pitchFilters(pitch), ...(stretched ? [`atempo=${stretch}`] : [])];
    await runFfmpeg(['-i', track.file, '-vn', '-af', filters.join(','), out]);
    variants.set(key, out);
  }
  track.playFile = variants.get(key);
  track.duration = probe(track.playFile, 'sound effect').duration;
}

// Music with times is a list of cues. Neighbouring cues overlap by their crossfade, with
// equal-power fades, so the music changes without a gap or a jump.
function planMusicCues(tracks, videoDuration) {
  const cues = tracks.filter((t) => t.kind === 'music');
  if (!cues.some((t) => t.end !== undefined || t.start > 0)) return;
  cues.sort((a, b) => a.start - b.start);
  const bounds = cues.map((c, i) => ({
    start: c.start,
    end: c.end ?? cues[i + 1]?.start ?? videoDuration,
  }));
  const xf = cues.map((c, i) =>
    i === 0
      ? 0
      : Math.min(
          c.crossfade ?? DEFAULT_CROSSFADE_SEC,
          (bounds[i].end - bounds[i].start) / 2,
          (bounds[i - 1].end - bounds[i - 1].start) / 2
        )
  );
  cues.forEach((c, i) => {
    const into = xf[i];
    const out = i + 1 < cues.length ? xf[i + 1] : 0;
    c.crossfaded = true;
    c.start = Math.max(0, bounds[i].start - into / 2);
    c.length = Math.min(videoDuration, bounds[i].end + out / 2) - c.start;
    if (into > 0) c.fade_in = into;
    if (out > 0) c.fade_out = out;
  });
}

// A sound shorter than its slot is repeated with a crossfade at each join. A very short sound
// would need too many copies, so it keeps the plain loop in the graph.
async function loopSmoothly(t, needed, work, n, warnings) {
  if (t.duration >= needed) return;
  const xf = Math.min(2, t.duration / 4);
  const step = t.duration - xf;
  const copies = Math.max(2, Math.ceil((needed - xf) / step));
  if (copies > MAX_LOOP_COPIES) {
    warnings.push(`A ${t.kind} sound of ${t.duration.toFixed(1)} s loops with a hard join.`);
    return;
  }
  const out = path.join(work, `loop${n}.wav`);
  const inputs = Array.from({ length: copies }, () => ['-i', t.file]).flat();
  const prepared = Array.from({ length: copies }, (_, k) => `[${k}:a]${stereo}[p${k}]`);
  const joins = [];
  let last = 'p0';
  for (let k = 1; k < copies; k++) {
    joins.push(`[${last}][p${k}]acrossfade=d=${sec(xf)}:c1=qsin:c2=qsin[x${k}]`);
    last = `x${k}`;
  }
  const graph = [...prepared, ...joins].join(';');
  await runFfmpeg([...inputs, '-filter_complex', graph, '-map', `[${last}]`, out]);
  t.playFile = out;
  t.duration = probe(out, 'looped sound').duration;
}

const OPTIONS = {
  video: { type: 'string' },
  timeline: { type: 'string' },
  out: { type: 'string' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await mixTimeline(values)));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
