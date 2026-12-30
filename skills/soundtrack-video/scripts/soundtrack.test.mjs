import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_SECONDS, splitPlan } from './extract_dialogue.mjs';
import { fitLines } from './fit_lines.mjs';
import {
  ChangeDetector,
  clusterOnsets,
  directionOf,
  mergeDraws,
  motionOf,
  sizeFromCells,
} from './local_events.mjs';
import { checkPlan, eventsWithoutEffect } from './plan_check.mjs';
import { buildFilterGraph, duckExpression, expandAutoEffects, panFilter } from './mix_timeline.mjs';
import {
  SNAP_SEC,
  buildCues,
  defaultClass,
  landingTime,
  matchRule,
  snapToGrid,
  stretchFor,
} from './cue_sheet.mjs';
import { BRIEFS, bpmFor, briefFor, briefText } from './music_brief.mjs';
import {
  HOP,
  HOP_RATE,
  confirmTempo,
  correlationAt,
  findPhase,
  fluxRatio,
  onsetEnvelope,
} from './beat_grid.mjs';
import {
  MAX_SECTION_SEC,
  candidateBoundaries,
  chooseBoundaries,
  splitScenes,
} from './scene_split.mjs';
import {
  CLASSES,
  CLASS_SOURCES,
  PALETTES,
  importKit,
  kitPlan,
  promptFor,
  weightOf,
} from './sfx_kit.mjs';
import { hitTime } from './sfx_hit.mjs';
import {
  combineEvents,
  concatLine,
  defaultFrameCount,
  eventType,
  mergeEvents,
  parseSceneScores,
  pickFrameTimes,
  shotsFrom,
} from './probe_video.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const opts = { skip: !hasFfmpeg && 'ffmpeg is not installed' };

let dir;
const file = (name) => path.join(dir, name);

function ffmpeg(args) {
  const res = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  assert.equal(res.status, 0, String(res.stderr));
}

function script(name, args) {
  const res = spawnSync(process.execPath, [path.join(HERE, name), ...args], { encoding: 'utf8' });
  return {
    code: res.status,
    out: res.stdout.trim() ? JSON.parse(res.stdout) : null,
    err: res.stderr.trim(),
  };
}

function durationOf(p) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p],
    { encoding: 'utf8' }
  );
  return Number(res.stdout);
}

// Mean level of one band of the output between two times, in dB
function level(p, from, to, band) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-ss',
      String(from),
      '-to',
      String(to),
      '-i',
      p,
      '-vn',
      '-af',
      `${band},volumedetect`,
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' }
  );
  return Number(/mean_volume: (-?[0-9.]+) dB/.exec(res.stderr)?.[1]);
}

const timeline = (name, data) => {
  writeFileSync(file(name), JSON.stringify(data));
  return file(name);
};

before(() => {
  if (!hasFfmpeg) return;
  dir = mkdtempSync(path.join(tmpdir(), 'soundtrack-test-'));
  const tone = (hz, seconds, volume, out) =>
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${hz}:duration=${seconds}`,
      '-af',
      `volume=${volume}`,
      file(out),
    ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=25'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=200:duration=20'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file('video.mp4')],
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=25', '-an'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', file('silent.mp4')],
  ]);
  tone(500, 3, 0.5, 'line1.wav');
  tone(600, 3.4, 0.5, 'line2.wav');
  tone(600, 6, 0.5, 'long.wav');
  tone(1200, 0.5, 0.6, 'sfx.wav');
  tone(110, 12, 0.5, 'music.wav');
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('a line that fits stays where it is', () => {
  const [a] = fitLines([{ start: 2, end: 5, duration: 2.8 }], 20);
  assert.deepEqual([a.start, a.tempo, a.status], [2, 1, 'fits']);
});

test('a line a little too long is sped up, never cut', () => {
  const [a] = fitLines([{ start: 2, end: 5, duration: 3.15 }], 20);
  assert.equal(a.status, 'sped up');
  assert.ok(a.tempo > 1 && a.tempo <= 1.07);
  assert.ok(Math.abs(a.length - 3) < 0.01);
});

test('a longer line runs into the gap after it when there is room', () => {
  const [a] = fitLines([{ start: 2, end: 5, duration: 4.5 }], 20);
  assert.deepEqual([a.status, a.tempo], ['uses gap after', 1]);
});

test('a line with no room after it starts earlier', () => {
  const lines = [
    { start: 1, end: 3, duration: 1 },
    { start: 8, end: 10, duration: 1 },
    { start: 10.5, end: 12, duration: 2.9 },
    { start: 13, end: 15, duration: 1 },
  ];
  const [, , c] = fitLines(lines, 20);
  assert.equal(c.status, 'starts earlier');
  assert.ok(c.start < 10.5);
});

test('a line that cannot fit is flagged with the missing time', () => {
  const lines = [
    { start: 1, end: 3, duration: 2 },
    { start: 3.2, end: 5, duration: 6 },
    { start: 5.4, end: 8, duration: 2 },
  ];
  const [, b] = fitLines(lines, 20);
  assert.equal(b.status, 'too long');
  assert.ok(b.short_by > 0);
  assert.ok(b.tempo <= 1.07);
});

test('the duck expression is 1 in gaps and lowers during a line', () => {
  const expr = duckExpression([{ start: 5, end: 8 }], 6);
  assert.match(expr, /^pow\(10,-6\*/);
  assert.match(expr, /clip\(min\(/);
  assert.ok(!expr.includes('undefined') && !expr.includes('NaN'));
});

test('the graph ducks the music only when there is a voice', () => {
  const base = {
    videoDuration: 20,
    keepVideoAudio: false,
    videoVolume: 1,
    duckDb: 6,
    voiceLufs: -16,
    musicLufs: -18,
    targetLufs: -16,
  };
  const music = {
    kind: 'music',
    index: 2,
    start: 0,
    volume: 1,
    fade_in: 0,
    fade_out: 0,
    duration: 12,
    tempo: 1,
  };
  const voice = {
    kind: 'voice',
    index: 1,
    start: 2,
    volume: 1,
    fade_in: 0,
    fade_out: 0,
    duration: 3,
    tempo: 1,
  };
  assert.match(buildFilterGraph([voice, music], base), /musicduck/);
  assert.doesNotMatch(buildFilterGraph([music], base), /musicduck/);
  assert.doesNotMatch(buildFilterGraph([voice, music], { ...base, duckDb: 0 }), /musicduck/);
});

test('shots and picture times follow the cuts', () => {
  const shots = shotsFrom([6, 12, 12.2], 18);
  assert.equal(shots.length, 3);
  const times = pickFrameTimes(shots, 18, 3);
  assert.deepEqual(times, [3, 9.1, 15.1]);
  assert.equal(defaultFrameCount(10), 6);
  assert.equal(defaultFrameCount(600), 20);
});

test('probe finds the cuts and writes pictures', opts, () => {
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=25'],
    ...['-f', 'lavfi', '-i', 'smptebars=duration=4:size=320x240:rate=25'],
    ...['-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', file('cuts.mp4')],
  ]);
  const res = script('probe_video.mjs', [
    '--video',
    file('cuts.mp4'),
    '--out',
    file('frames'),
    '--frames',
    '4',
  ]);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(res.out.cuts, [4]);
  assert.equal(res.out.frames.length, 4);
  assert.equal(readdirSync(file('frames')).length, 4);
  assert.equal(res.out.has_audio, false);
});

test('probe refuses a folder that already has files', opts, () => {
  const res = script('probe_video.mjs', ['--video', file('cuts.mp4'), '--out', file('frames')]);
  assert.equal(res.code, 1);
  assert.match(res.err, /not empty/);
});

test('mix puts everything on the video and copies the picture', opts, () => {
  const tl = timeline('a.json', {
    tracks: [
      { kind: 'voice', file: file('line1.wav'), start: 2, end: 5 },
      { kind: 'voice', file: file('line2.wav'), start: 10, end: 13.5 },
      { kind: 'sfx', file: file('sfx.wav'), start: 7.5 },
      { kind: 'music', file: file('music.wav'), fade_in: 1, fade_out: 2 },
    ],
  });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('video.mp4'),
    '--timeline',
    tl,
    '--out',
    file('a.mp4'),
  ]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.reencoded, false);
  assert.ok(Math.abs(durationOf(file('a.mp4')) - 20) < 0.3);
  assert.ok(res.out.warnings.some((w) => /loops/.test(w)));
  // the video's own 200 Hz sound is gone, the 500 Hz voice is there
  const voice = level(file('a.mp4'), 2.5, 4.5, 'bandpass=f=500:width_type=h:w=100');
  const original = level(file('a.mp4'), 2.5, 4.5, 'bandpass=f=200:width_type=h:w=20');
  assert.ok(voice - original > 20, `voice ${voice} dB, original sound ${original} dB`);
});

test('music is quieter while the voice speaks than in the gaps', opts, () => {
  const band = 'lowpass=f=150';
  const gap = level(file('a.mp4'), 6, 7, band);
  const under = level(file('a.mp4'), 2.7, 4.5, band);
  assert.ok(gap - under > 4, `gap ${gap} dB, under voice ${under} dB`);
});

test('without a voice the music is not ducked', opts, () => {
  const tl = timeline('b.json', { tracks: [{ kind: 'music', file: file('music.wav') }] });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('video.mp4'),
    '--timeline',
    tl,
    '--out',
    file('b.mp4'),
  ]);
  assert.equal(res.code, 0, res.err);
  const band = 'lowpass=f=150';
  assert.ok(
    Math.abs(level(file('b.mp4'), 2.7, 4.5, band) - level(file('b.mp4'), 6, 7, band)) < 1.5
  );
});

test('a line far too long is flagged in the warnings', opts, () => {
  const tl = timeline('c.json', {
    tracks: [
      { kind: 'voice', file: file('line1.wav'), start: 1, end: 3 },
      { kind: 'voice', file: file('long.wav'), start: 3.2, end: 5 },
      { kind: 'voice', file: file('line2.wav'), start: 5.4, end: 9 },
    ],
  });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('video.mp4'),
    '--timeline',
    tl,
    '--out',
    file('c.mp4'),
  ]);
  assert.equal(res.code, 0, res.err);
  assert.ok(
    res.out.warnings.some((w) => /needs .* s more/.test(w)),
    res.out.warnings.join('|')
  );
});

test('keep_video_audio keeps the original sound', opts, () => {
  const tl = timeline('d.json', {
    tracks: [{ kind: 'sfx', file: file('sfx.wav'), start: 7.5 }],
    keep_video_audio: true,
    video_volume: 1,
  });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('video.mp4'),
    '--timeline',
    tl,
    '--out',
    file('d.mp4'),
  ]);
  assert.equal(res.code, 0, res.err);
  assert.ok(level(file('d.mp4'), 2, 4, 'bandpass=f=200:width_type=h:w=20') > -40);
});

test('a video with no sound works and keep_video_audio is ignored', opts, () => {
  const tl = timeline('e.json', {
    tracks: [{ kind: 'music', file: file('music.wav') }],
    keep_video_audio: true,
  });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('silent.mp4'),
    '--timeline',
    tl,
    '--out',
    file('e.mp4'),
  ]);
  assert.equal(res.code, 0, res.err);
});

test('it never overwrites and leaves no partial file', opts, () => {
  const tl = timeline('f.json', { tracks: [{ kind: 'music', file: file('music.wav') }] });
  const res = script('mix_timeline.mjs', [
    '--video',
    file('video.mp4'),
    '--timeline',
    tl,
    '--out',
    file('a.mp4'),
  ]);
  assert.equal(res.code, 1);
  assert.match(res.err, /already exists/);
  assert.ok(!readdirSync(dir).some((n) => n.includes('.part')));
});

test('bad timelines are refused in plain words', opts, () => {
  const cases = [
    [{ tracks: [] }, /no tracks/],
    [{ tracks: [{ kind: 'drums', file: file('sfx.wav'), start: 1 }] }, /kind must be/],
    [{ tracks: [{ kind: 'sfx', file: file('missing.wav'), start: 1 }] }, /does not exist/],
    [{ tracks: [{ kind: 'sfx', file: file('sfx.wav') }] }, /give a start time/],
    [{ tracks: [{ kind: 'sfx', file: file('sfx.wav'), start: 99 }] }, /start must be a number/],
    [
      { tracks: [{ kind: 'voice', file: file('line1.wav'), start: 5, end: 4 }] },
      /end must be after start/,
    ],
  ];
  for (const [data, pattern] of cases) {
    const res = script('mix_timeline.mjs', [
      ...['--video', file('video.mp4'), '--timeline', timeline('bad.json', data)],
      ...['--out', file('bad.mp4')],
    ]);
    assert.equal(res.code, 1);
    assert.match(res.err, pattern);
    assert.ok(!existsSync(file('bad.mp4')));
  }
});

// ---- videos that already have dialogue ----

// Highest sample level of the file between two times, in dB
function peak(p) {
  const res = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-i', p, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8' }
  );
  return Number(/max_volume: (-?[0-9.]+) dB/.exec(res.stderr)?.[1]);
}

function loudness(p) {
  const res = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-i', p, '-vn', '-af', 'ebur128', '-f', 'null', '-'],
    {
      encoding: 'utf8',
    }
  );
  const summary = res.stderr.slice(res.stderr.lastIndexOf('Summary:'));
  return Number(/I:\s+(-?[0-9.]+) LUFS/.exec(summary)?.[1]);
}

const SPEECH = [
  { start: 2, end: 4 },
  { start: 9, end: 12 },
];

before(() => {
  if (!hasFfmpeg) return;
  // sine "speech": a 1 kHz tone in two bursts, silent in between
  const bursts = 'volume=0.5*(between(t\\,2\\,4)+between(t\\,9\\,12)):eval=frame';
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'sine=frequency=1000:duration=20'],
    '-af',
    bursts,
    file('dlg.wav'),
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=25'],
    ...['-i', file('dlg.wav'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
    file('story.mp4'),
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=25'],
    ...['-i', file('dlg.wav'), '-f', 'lavfi', '-i', 'sine=frequency=500:duration=20'],
    ...[
      '-filter_complex',
      '[2:a]volume=0.4[b];[1:a]volume=4[s];[s][b]amix=inputs=2:normalize=0[a]',
    ],
    ...['-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
    file('story_bed.mp4'),
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=25'],
    ...['-f', 'lavfi', '-i', 'smptebars=duration=4:size=320x240:rate=25'],
    ...['-f', 'lavfi', '-i', 'color=c=green:duration=4:size=320x240:rate=25'],
    ...['-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]'],
    ...['-pix_fmt', 'yuv420p', file('shots3.mp4')],
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'sine=frequency=700:duration=3'],
    '-af',
    'volume=0.5',
    file('wind.wav'),
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'sine=frequency=140:duration=30'],
    '-af',
    'volume=0.5',
    file('cue2.wav'),
  ]);
});

test('probe says mute for a video with no sound', opts, () => {
  const res = script('probe_video.mjs', ['--video', file('silent.mp4'), '--out', file('p-mute')]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.audio_type, 'mute');
  assert.deepEqual(res.out.speech_spans, []);
});

test('probe finds speech bursts and says dialogue', opts, () => {
  const res = script('probe_video.mjs', ['--video', file('story.mp4'), '--out', file('p-dlg')]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.audio_type, 'dialogue');
  assert.equal(res.out.speech_spans.length, 2);
  res.out.speech_spans.forEach((span, n) => {
    assert.ok(Math.abs(span.start - SPEECH[n].start) < 0.4, JSON.stringify(span));
    assert.ok(Math.abs(span.end - SPEECH[n].end) < 0.5, JSON.stringify(span));
  });
  assert.match(res.out.speech_note, /guess/);
});

test('probe says dialogue_with_bed when a constant sound runs under the speech', opts, () => {
  const res = script('probe_video.mjs', ['--video', file('story_bed.mp4'), '--out', file('p-bed')]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.audio_type, 'dialogue_with_bed');
  assert.equal(res.out.speech_spans.length, 2);
});

test('probe writes a contact sheet and no single pictures', opts, () => {
  const res = script('probe_video.mjs', [
    ...['--video', file('shots3.mp4'), '--out', file('p-sheet'), '--sheet', '--per-shot'],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.frames.length, 0);
  assert.equal(res.out.sheets.length, 1);
  const [sheet] = res.out.sheets;
  assert.equal(sheet.times.length, 3);
  assert.deepEqual(readdirSync(file('p-sheet')), ['sheet_01.jpg']);
  const size = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', sheet.file],
    { encoding: 'utf8' }
  );
  const [width] = size.stdout.trim().split(',').map(Number);
  assert.ok(width >= 3 * 288 && width < 3 * 288 + 20, `sheet is ${width} px wide`);
});

test('narration is never placed over blocked dialogue', () => {
  const lines = [
    { start: 1, end: 3, duration: 2.2 },
    { start: 5, end: 8, duration: 2.5 },
    { start: 13, end: 15, duration: 1.8 },
  ];
  const blocked = [{ start: 3.2, end: 4.6 }, ...SPEECH.slice(1)];
  const placed = fitLines(lines, 20, { blocked });
  placed.forEach((p) => {
    assert.notEqual(p.status, 'too long');
    for (const b of blocked) {
      assert.ok(
        p.start + p.length <= b.start - 0.3 + 1e-6 || p.start >= b.end + 0.3 - 1e-6,
        JSON.stringify(p)
      );
    }
  });
});

test('a line moves up to 1.5 s into the nearest free gap', () => {
  // the slot 4 to 6 starts inside dialogue, so the line moves later into the gap
  const [a] = fitLines([{ start: 4, end: 6, duration: 2 }], 20, {
    blocked: [{ start: 3, end: 4.5 }],
  });
  assert.equal(a.status, 'moved');
  assert.ok(a.start >= 4.8 - 1e-6 && a.start - 4 <= 1.5 + 1e-6, JSON.stringify(a));
});

test('a line that cannot fit names the dialogue it runs into', () => {
  const [a] = fitLines([{ start: 2, end: 5, duration: 4.5 }], 20, {
    blocked: [{ start: 5, end: 8 }],
  });
  assert.equal(a.status, 'too long');
  assert.ok(a.short_by > 1);
  assert.deepEqual(a.collides, [{ start: 5, end: 8 }]);
});

test('fit_lines without dialogue gives the same result as before', () => {
  const lines = [{ start: 2, end: 5, duration: 4.5 }];
  assert.deepEqual(fitLines(lines, 20), fitLines(lines, 20, { blocked: [] }));
});

const storyTimeline = (extra = []) => ({
  tracks: [
    { kind: 'dialogue', file: file('dlg.wav'), spans: SPEECH },
    { kind: 'music', file: file('music.wav'), start: 0, end: 10, crossfade: 2 },
    { kind: 'music', file: file('cue2.wav'), start: 10, end: 20 },
    { kind: 'ambience', file: file('wind.wav'), start: 0, end: 12, fade_in: 1, fade_out: 1 },
    ...extra,
  ],
});

test(
  'a story mix keeps the dialogue in time, ducks the music and loops the background sound',
  opts,
  () => {
    const tl = timeline('story.json', storyTimeline());
    const res = script('mix_timeline.mjs', [
      ...['--video', file('story.mp4'), '--timeline', tl, '--out', file('story-out.mp4')],
    ]);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out.reencoded, false);
    assert.ok(Math.abs(durationOf(file('story-out.mp4')) - 20) < 0.3);
    const tone = 'bandpass=f=1000:width_type=h:w=100';
    const inside = level(file('story-out.mp4'), 2.5, 3.5, tone);
    const gap = level(file('story-out.mp4'), 5, 8, tone);
    const next = level(file('story-out.mp4'), 9.5, 11.5, tone);
    const pre = level(file('story-out.mp4'), 1.2, 1.9, tone);
    assert.ok(inside - gap > 25, `speech ${inside} dB, gap ${gap} dB`);
    assert.ok(next - gap > 25, `second burst ${next} dB`);
    assert.ok(inside - pre > 25, `first burst starts at 2 s: ${inside} vs ${pre}`);
    // music (110 Hz) is lower under speech than in a gap
    const music = 'lowpass=f=150';
    const under = level(file('story-out.mp4'), 2.5, 3.8, music);
    const free = level(file('story-out.mp4'), 5, 8, music);
    assert.ok(free - under > 4, `music in the gap ${free} dB, under speech ${under} dB`);
    // the 3 s wind (700 Hz... 3 s file) fills its slot of 12 s and ends there
    const wind = 'bandpass=f=700:width_type=h:w=100';
    assert.ok(level(file('story-out.mp4'), 6, 8, wind) > -70, 'wind is still playing at 6 s');
    assert.ok(
      level(file('story-out.mp4'), 5, 8, wind) - level(file('story-out.mp4'), 14, 18, wind) > 15,
      'wind stops after its slot'
    );
  }
);

test('two music cues cross over with no gap and no clipping', opts, () => {
  const out = file('story-out.mp4');
  const band = 'lowpass=f=200';
  const mid = level(out, 9.6, 10.4, band);
  const left = level(out, 6, 8, band);
  const right = level(out, 14, 18, band);
  assert.ok(mid > Math.min(left, right) - 4, `join ${mid} dB, around it ${left} / ${right} dB`);
  assert.ok(peak(out) < -0.05, `peak ${peak(out)} dB`);
});

test('the story mix is as loud as the target and copies the picture', opts, () => {
  const lufs = loudness(file('story-out.mp4'));
  assert.ok(Math.abs(lufs - -16) <= 1, `${lufs} LUFS`);
});

test('narration that would run over dialogue is flagged with the dialogue it hits', opts, () => {
  const tl = timeline(
    'story2.json',
    storyTimeline([{ kind: 'voice', file: file('long.wav'), start: 1, end: 4 }])
  );
  const res = script('mix_timeline.mjs', [
    ...['--video', file('story.mp4'), '--timeline', tl, '--out', file('story2-out.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.ok(
    res.out.warnings.some((w) => /dialogue at 2-4 s/.test(w)),
    res.out.warnings.join(' | ')
  );
});

test('narration that fits in a gap is placed there and does not touch dialogue', opts, () => {
  const tl = timeline(
    'story3.json',
    storyTimeline([{ kind: 'voice', file: file('line1.wav'), start: 5, end: 8 }])
  );
  const res = script('mix_timeline.mjs', [
    ...['--video', file('story.mp4'), '--timeline', tl, '--out', file('story3-out.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(res.out.warnings, []);
  const voice = res.out.tracks.find((t) => t.kind === 'voice');
  assert.ok(voice.start >= 4.3 && voice.start + 3 <= 8.7, JSON.stringify(voice));
});

test('a timeline with two dialogue tracks is refused', opts, () => {
  const tl = timeline('two.json', {
    tracks: [
      { kind: 'dialogue', file: file('dlg.wav') },
      { kind: 'dialogue', file: file('dlg.wav') },
    ],
  });
  const res = script('mix_timeline.mjs', [
    ...['--video', file('story.mp4'), '--timeline', tl, '--out', file('two.mp4')],
  ]);
  assert.equal(res.code, 1);
  assert.match(res.err, /one dialogue track/);
});

test('a long sound is split in parts under the isolation limits', () => {
  assert.equal(splitPlan(300).length, 1);
  const parts = splitPlan(1300);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= MAX_SECONDS));
  assert.ok(Math.abs(parts.reduce((sum, p) => sum + p.length, 0) - 1300) < 0.1);
});

test('extract_dialogue takes the sound out as flac and refuses a mute video', opts, () => {
  const res = script('extract_dialogue.mjs', [
    ...['--mode', 'extract', '--video', file('story.mp4'), '--out', file('audio-out')],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.parts.length, 1);
  assert.ok(res.out.parts[0].file.endsWith('.flac'));
  assert.ok(res.out.parts[0].megabytes < 50);
  const mute = script('extract_dialogue.mjs', [
    ...['--mode', 'extract', '--video', file('silent.mp4'), '--out', file('audio-mute')],
  ]);
  assert.equal(mute.code, 1);
  assert.match(mute.err, /no sound/);
});

test('extract_dialogue measures spans of a clean voice and joins parts', opts, () => {
  const out = file('dialogue_spans.json');
  const res = script('extract_dialogue.mjs', [
    ...['--mode', 'spans', '--audio', file('dlg.wav'), '--out', out],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.spans.length, 2);
  assert.ok(Math.abs(res.out.spans[0].start - 2) < 0.4);
  const joined = script('extract_dialogue.mjs', [
    ...['--mode', 'join', '--parts', file('line1.wav'), '--parts', file('line2.wav')],
    ...['--out', file('joined.wav')],
  ]);
  assert.equal(joined.code, 0, joined.err);
  assert.ok(Math.abs(joined.out.duration_seconds - 6.4) < 0.2);
  // the spans file can feed the mix as it is
  const tl = timeline('spansfile.json', {
    tracks: [{ kind: 'dialogue', file: file('dlg.wav'), spans_file: out }],
  });
  const mix = script('mix_timeline.mjs', [
    ...['--video', file('story.mp4'), '--timeline', tl, '--out', file('spansfile.mp4')],
  ]);
  assert.equal(mix.code, 0, mix.err);
});

// ---- levels ----

test(
  'the music sits well under the voice, and further under it while the voice speaks',
  opts,
  () => {
    const tl = timeline('balance.json', {
      tracks: [
        { kind: 'voice', file: file('line1.wav'), start: 2, end: 5.5 },
        { kind: 'music', file: file('music.wav') },
      ],
    });
    const res = script('mix_timeline.mjs', [
      ...['--video', file('video.mp4'), '--timeline', tl, '--out', file('balance.mp4')],
    ]);
    assert.equal(res.code, 0, res.err);
    const voice = level(file('balance.mp4'), 2.5, 4.5, 'bandpass=f=500:width_type=h:w=100');
    const under = level(file('balance.mp4'), 2.5, 4.5, 'lowpass=f=150');
    const gap = level(file('balance.mp4'), 9, 12, 'lowpass=f=150');
    assert.ok(voice - under >= 12, `music under speech is ${voice - under} dB below the voice`);
    assert.ok(voice - gap >= 6, `music in a gap is ${voice - gap} dB below the voice`);
    assert.ok(gap - under >= 5, `music drops ${gap - under} dB under the voice`);
  }
);

test('the report says how loud the mix is and how far the music sits under the voice', opts, () => {
  const tl = timeline('report.json', {
    tracks: [
      { kind: 'voice', file: file('line1.wav'), start: 2, end: 5.5 },
      { kind: 'music', file: file('music.wav') },
    ],
  });
  const res = script('mix_timeline.mjs', [
    ...['--video', file('video.mp4'), '--timeline', tl, '--out', file('report.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  const { levels } = res.out;
  assert.ok(Math.abs(levels.measured_lufs - loudness(file('report.mp4'))) < 0.2);
  assert.ok(Math.abs(levels.measured_lufs - -16) <= 1, `${levels.measured_lufs} LUFS`);
  assert.equal(levels.music_below_voice_in_gaps_db, 8);
  assert.equal(levels.music_below_voice_under_speech_db, 16);
});

test('a loud and a quiet effect end up near each other', opts, () => {
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'sine=frequency=1500:duration=0.5'],
    '-af',
    'volume=0.3',
    file('quiet.wav'),
  ]);
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'sine=frequency=1500:duration=0.5'],
    '-af',
    'volume=6',
    file('loud.wav'),
  ]);
  const tl = timeline('sfxlevels.json', {
    tracks: [
      { kind: 'sfx', file: file('quiet.wav'), start: 3 },
      { kind: 'sfx', file: file('loud.wav'), start: 8 },
    ],
  });
  const res = script('mix_timeline.mjs', [
    ...['--video', file('silent.mp4'), '--timeline', tl, '--out', file('sfxlevels.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  const a = level(file('sfxlevels.mp4'), 3, 3.5, 'bandpass=f=1500:width_type=h:w=200');
  const b = level(file('sfxlevels.mp4'), 8, 8.5, 'bandpass=f=1500:width_type=h:w=200');
  assert.ok(Math.abs(a - b) < 3, `quiet ${a} dB, loud ${b} dB`);
});

// ---- plan check ----

test('plan_check reports voice coverage and the longest silent stretch', () => {
  const plan = {
    narration: [
      { start: 0, end: 30, words: 69 },
      { start: 32, end: 62, words: 69 },
      { start: 64, end: 100, words: 69 },
    ],
  };
  const res = checkPlan(plan, 100);
  assert.equal(res.words, 207);
  assert.equal(res.narration_credits, 207);
  assert.equal(res.voice_coverage_percent, 90);
  assert.equal(res.longest_gap_seconds, 6);
  assert.deepEqual(res.warnings, []);
});

test('plan_check warns about a long stretch with no voice unless it is a marked quiet beat', () => {
  const plan = {
    narration: [
      { start: 0, end: 20, words: 46 },
      { start: 40, end: 60, words: 46 },
    ],
  };
  const open = checkPlan(plan, 60, 0.5);
  assert.ok(
    open.warnings.some((w) => /No voice from 20 s to 40 s/.test(w)),
    open.warnings.join('|')
  );
  const marked = checkPlan({ ...plan, quiet_beats: [{ start: 20, end: 40 }] }, 60, 0.5);
  assert.deepEqual(marked.warnings, []);
});

test('plan_check warns when the voice covers too little, and says how many words are missing', () => {
  const plan = { narration: [{ start: 0, end: 20, words: 46 }] };
  const res = checkPlan(plan, 100);
  assert.ok(res.warnings.some((w) => /below the 70% target/.test(w)));
  assert.equal(res.words_needed_for_target, Math.round(0.7 * 100 * 2.3) - 46);
});

test('plan_check warns about a line that is too fast or too slow for its slot', () => {
  const plan = {
    narration: [
      { start: 0, end: 10, words: 30 },
      { start: 12, end: 22, words: 10 },
      { start: 24, end: 34, words: 23 },
    ],
  };
  const res = checkPlan(plan, 34, 0.1);
  assert.ok(res.warnings.some((w) => /Line 1 is 3 words per second/.test(w)));
  assert.ok(res.warnings.some((w) => /Line 2 is 1 words per second/.test(w)));
  assert.ok(!res.warnings.some((w) => /Line 3/.test(w)));
});

test('plan_check counts dialogue as voice and flags music that leaves a gap', () => {
  const plan = {
    dialogue: [{ start: 0, end: 80 }],
    music: [
      { start: 0, end: 40 },
      { start: 50, end: 100 },
    ],
  };
  const res = checkPlan(plan, 100);
  assert.equal(res.voice_coverage_percent, 80);
  assert.ok(res.warnings.some((w) => /No music from 40 s to 50 s/.test(w)));
});

test('plan_check refuses a missing plan or length', () => {
  const noPlan = script('plan_check.mjs', ['--plan', file('nope.json'), '--duration', '10']);
  assert.equal(noPlan.code, 1);
  assert.match(noPlan.err, /plan file does not exist/);
  writeFileSync(file('p.json'), JSON.stringify({ narration: [] }));
  const noLength = script('plan_check.mjs', ['--plan', file('p.json')]);
  assert.equal(noLength.code, 1);
  assert.match(noLength.err, /Give --duration/);
});

// ---- events (things that appear without a cut) ----

test('close changes merge into one event and a hard change is called a cut', () => {
  const events = mergeEvents(
    [
      { time: 5, score: 0.05 },
      { time: 5.2, score: 0.09 },
      { time: 5.5, score: 0.04 },
      { time: 12, score: 0.5 },
      { time: 20, score: 0.03 },
    ],
    0.35
  );
  assert.deepEqual(events, [
    { time: 5, end: 5.5, score: 0.09, type: 'change', size: 'medium', motion: 'change' },
    { time: 12, end: 12, score: 0.5, type: 'cut', size: 'large', motion: 'transition' },
    { time: 20, end: 20, score: 0.03, type: 'change', size: 'small', motion: 'change' },
  ]);
});

test('with too many events the strongest are kept, in time order', () => {
  const scores = Array.from({ length: 10 }, (_, i) => ({ time: i * 3, score: 0.1 + i / 100 }));
  const events = mergeEvents(scores, 0.35, 4);
  assert.deepEqual(
    events.map((e) => e.time),
    [18, 21, 24, 27]
  );
});

test('scene scores are read from the filter output', () => {
  const text = [
    '[Parsed_metadata_1 @ 0x1] frame:3 pts:75 pts_time:3',
    '[Parsed_metadata_1 @ 0x1] lavfi.scene_score=0.123456',
    '[Parsed_metadata_1 @ 0x1] frame:9 pts:200 pts_time:8.5',
    '[Parsed_metadata_1 @ 0x1] lavfi.scene_score=0.5',
  ].join('\n');
  assert.deepEqual(parseSceneScores(text), [
    { time: 3, score: 0.123456 },
    { time: 8.5, score: 0.5 },
  ]);
});

test(
  'probe finds elements that appear with no cut, and writes a before and after picture of each',
  opts,
  () => {
    ffmpeg([
      ...['-f', 'lavfi', '-i', 'color=c=0x224466:s=640x360:d=30:r=25'],
      ...[
        '-vf',
        "drawbox=x=50:y=50:w=150:h=100:color=white:t=fill:enable='gte(t,7)'," +
          "drawbox=x=300:y=180:w=200:h=120:color=yellow:t=fill:enable='gte(t,15)'," +
          "drawbox=x=400:y=30:w=120:h=90:color=white:t=fill:enable='gte(t,24)'",
      ],
      ...['-pix_fmt', 'yuv420p', file('appear.mp4')],
    ]);
    const plain = script('probe_video.mjs', [
      ...['--video', file('appear.mp4'), '--out', file('p-plain'), '--per-shot'],
    ]);
    assert.equal(plain.code, 0, plain.err);
    assert.deepEqual(plain.out.shots.length, 1, 'without --events it is one shot');

    const res = script('probe_video.mjs', [
      ...['--video', file('appear.mp4'), '--out', file('p-events'), '--events', '--sheet'],
      '--per-shot',
    ]);
    assert.equal(res.code, 0, res.err);
    const times = res.out.events.map((e) => e.time);
    assert.equal(times.length, 3, JSON.stringify(res.out.events));
    [7, 15, 24].forEach((t, n) => assert.ok(Math.abs(times[n] - t) < 0.4, `${times[n]} vs ${t}`));
    assert.equal(res.out.shots.length, 4, 'the events split the video into shots');
    assert.equal(res.out.event_sheets.length, 1);
    assert.deepEqual(res.out.event_sheets[0].times, times);
    assert.deepEqual(readdirSync(file('p-events')).sort(), ['events_01.jpg', 'sheet_01.jpg']);
  }
);

test('a video that never changes has no events', opts, () => {
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'color=c=0x224466:s=320x240:d=10:r=25'],
    ...['-pix_fmt', 'yuv420p', file('flat.mp4')],
  ]);
  const res = script('probe_video.mjs', [
    ...['--video', file('flat.mp4'), '--out', file('p-flat'), '--events'],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(res.out.events, []);
  assert.deepEqual(res.out.event_sheets, []);
});

test('hard cuts are still found as cuts with --events', opts, () => {
  const res = script('probe_video.mjs', [
    ...['--video', file('shots3.mp4'), '--out', file('p-cuts'), '--events'],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(res.out.cuts.length, 2);
  assert.equal(res.out.events.filter((e) => e.type === 'cut').length, 2);
});

test('a timeline with a hundred effects and a long list of lines still mixes', opts, () => {
  const tracks = [
    ...Array.from({ length: 100 }, (_, i) => ({
      kind: 'sfx',
      file: file('sfx.wav'),
      start: 0.5 + i * 0.18,
      volume: 0.5 + (i % 5) / 10,
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      kind: 'voice',
      file: file('line1.wav'),
      start: i * 3.3,
      end: i * 3.3 + 3.2,
    })),
    { kind: 'music', file: file('music.wav'), start: 0, end: 10 },
    { kind: 'music', file: file('cue2.wav'), start: 10, end: 20 },
    { kind: 'ambience', file: file('wind.wav'), start: 0, end: 20 },
  ];
  const tl = timeline('big.json', { tracks });
  const res = script('mix_timeline.mjs', [
    ...['--video', file('video.mp4'), '--timeline', tl, '--out', file('big.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.ok(Math.abs(durationOf(file('big.mp4')) - 20) < 0.3);
  assert.equal(res.out.tracks.length, 109);
});

// ---- no picture description, and an effect for every event ----

test('plan_check flags narration that describes the picture', () => {
  const plan = {
    narration: [
      { start: 0, end: 10, words: 23, text: 'A black flag filled the screen as the group grew.' },
      {
        start: 12,
        end: 22,
        words: 23,
        text: 'We see the map change as the borders no longer held.',
      },
      {
        start: 24,
        end: 34,
        words: 23,
        text: 'Power had moved, and nobody could easily take it back.',
      },
    ],
  };
  const res = checkPlan(plan, 34, 0.1);
  assert.ok(
    res.warnings.some((w) => /Line 1 describes the picture \("filled the"\)/.test(w)),
    res.warnings.join('|')
  );
  assert.ok(res.warnings.some((w) => /Line 2 describes the picture \("We see"\)/.test(w)));
  assert.ok(!res.warnings.some((w) => /Line 3/.test(w)));
});

test('plan_check lists the events that have no sound effect, unless auto_effects makes them', () => {
  const events = [{ time: 5 }, { time: 12 }, { time: 30 }];
  const effects = [{ start: 4.9 }, { start: 29.8 }];
  assert.deepEqual(eventsWithoutEffect(events, effects), [{ time: 12 }]);
  const plan = { narration: [{ start: 0, end: 40, words: 92 }], events, effects };
  const res = checkPlan(plan, 40, 0.1);
  assert.ok(res.warnings.some((w) => /1 events have no sound effect \(12 s\)/.test(w)));
  const auto = checkPlan({ ...plan, auto_effects: true }, 40, 0.1);
  assert.ok(!auto.warnings.some((w) => /no sound effect/.test(w)));
});

test('auto_effects makes one effect for every event, sized to the change', () => {
  const tracks = expandAutoEffects({
    tracks: [{ kind: 'music', file: 'm.mp3' }],
    auto_effects: {
      events: [
        { time: 3, size: 'large' },
        { time: 8, size: 'small' },
        { time: 12, size: 'medium' },
      ],
      sounds: { large: 'whoosh.mp3', medium: 'swish.mp3', small: 'pop.mp3' },
    },
  });
  const sfx = tracks.filter((t) => t.kind === 'sfx');
  assert.deepEqual(
    sfx.map((t) => [t.file, Number(t.start.toFixed(2)), t.volume]),
    [
      ['whoosh.mp3', 2.96, 1],
      ['pop.mp3', 7.96, 0.6],
      ['swish.mp3', 11.96, 0.8],
    ]
  );
  assert.equal(tracks.length, 4);
});

test('auto_effects falls back to the nearest sound, and a hand placed effect stands in for its event', () => {
  const tracks = expandAutoEffects({
    tracks: [{ kind: 'sfx', file: 'door.mp3', start: 7.8 }],
    auto_effects: {
      events: [
        { time: 3, size: 'small' },
        { time: 8, size: 'large' },
      ],
      sounds: { large: 'whoosh.mp3', medium: 'swish.mp3' },
    },
  });
  const auto = tracks.filter((t) => t.file !== 'door.mp3');
  assert.deepEqual(
    auto.map((t) => t.file),
    ['swish.mp3']
  );
  assert.equal(tracks.length, 2);
});

test('auto_effects needs a sound and a list of events', () => {
  assert.throws(
    () => expandAutoEffects({ tracks: [], auto_effects: { events: [] } }),
    /at least one sound/
  );
  assert.throws(
    () => expandAutoEffects({ tracks: [], auto_effects: { sounds: { small: 'p.mp3' } } }),
    /needs events/
  );
  assert.deepEqual(expandAutoEffects({ tracks: [{ kind: 'music', file: 'm.mp3' }] }).length, 1);
});

test('a timeline can make its effects from a probe file', opts, () => {
  writeFileSync(
    file('probe-events.json'),
    JSON.stringify({
      events: [
        { time: 4, size: 'small' },
        { time: 12, size: 'small' },
      ],
    })
  );
  const tl = timeline('auto.json', {
    tracks: [{ kind: 'music', file: file('music.wav') }],
    auto_effects: { events_file: file('probe-events.json'), sounds: { small: file('sfx.wav') } },
  });
  const res = script('mix_timeline.mjs', [
    ...['--video', file('video.mp4'), '--timeline', tl, '--out', file('auto.mp4')],
  ]);
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.tracks.filter((t) => t.kind === 'sfx').length, 2);
  const hit = level(file('auto.mp4'), 3.95, 4.45, 'bandpass=f=1200:width_type=h:w=100');
  const quiet = level(file('auto.mp4'), 7, 8, 'bandpass=f=1200:width_type=h:w=100');
  assert.ok(hit - quiet > 10, `effect at 4 s ${hit} dB, nothing at 8 s ${quiet} dB`);
});

// ---- small things that appear (local change) ----

const flatFrame = (fill = 100) => new Uint8Array(192 * 108).fill(fill);
const withBlock = (fill, x, y, w, h, value) => {
  const frame = flatFrame(fill);
  for (let row = y; row < y + h; row++) frame.fill(value, row * 192 + x, row * 192 + x + w);
  return frame;
};

test('the change detector notices a small block appearing, once, and not a still picture', () => {
  const detector = new ChangeDetector();
  const hits = [];
  for (let n = 0; n < 60; n++) {
    const frame = n < 30 ? flatFrame() : withBlock(100, 24, 24, 24, 24, 160);
    const hit = detector.push(frame);
    if (hit) hits.push({ frame: n, cells: hit.cells });
  }
  assert.ok(hits.length >= 1 && hits.length <= 3, JSON.stringify(hits));
  assert.ok(
    hits.every((h) => h.frame >= 30 && h.frame <= 33),
    JSON.stringify(hits)
  );
  assert.equal(
    hits.reduce((sum, h) => sum + h.cells, 0),
    16,
    'a 24 px block is 4 x 4 cells'
  );
});

test('a block that keeps moving over the same cells is not a new event every frame', () => {
  const detector = new ChangeDetector();
  let events = 0;
  for (let n = 0; n < 40; n++) {
    const value = n % 2 === 0 ? 100 : 170;
    if (detector.push(withBlock(100, 24, 24, 24, 24, value))) events++;
  }
  assert.ok(events <= 2, 'flicker in one place is one onset, not forty: ' + events);
});

test('onsets close together are one event, but a long run is split', () => {
  const run = Array.from({ length: 12 }, (_, i) => ({ time: i * 0.1, cells: 5, peak: 0.2 }));
  const events = clusterOnsets(run);
  assert.ok(events.length >= 2, 'a 1.1 s run is more than one event');
  assert.equal(
    events.reduce((sum, e) => sum + e.cells, 0),
    60
  );
  const apart = clusterOnsets([
    { time: 1, cells: 20, peak: 0.2 },
    { time: 3, cells: 30, peak: 0.2 },
  ]);
  assert.equal(apart.length, 2);
});

test('the size of a change comes from how much of the picture moved', () => {
  assert.equal(sizeFromCells(10), 'small');
  assert.equal(sizeFromCells(60), 'medium');
  assert.equal(sizeFromCells(120), 'large');
});

test('local events fill in around scene events, and the strongest are kept when there are too many', () => {
  const scene = [{ time: 10, score: 0.08, type: 'change', size: 'medium' }];
  const local = [
    { time: 10.2, cells: 30, size: 'medium' },
    { time: 20, cells: 15, size: 'small' },
    { time: 30, cells: 200, size: 'large' },
  ];
  const all = combineEvents(scene, local);
  assert.deepEqual(
    all.map((e) => [e.time, e.source]),
    [
      [10, 'scene'],
      [20, 'local'],
      [30, 'local'],
    ]
  );
  const few = combineEvents(scene, local, 2);
  assert.deepEqual(
    few.map((e) => e.time),
    [10, 30]
  );
});

test('probe finds a faint pop-up that the whole picture score misses', opts, () => {
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'color=c=0x224466:s=640x360:d=20:r=25'],
    ...[
      '-vf',
      "drawbox=x=100:y=60:w=110:h=80:color=0x3a5e80:t=fill:enable='gte(t,6)'," +
        "drawbox=x=400:y=200:w=110:h=80:color=0x3a5e80:t=fill:enable='gte(t,13)'",
    ],
    ...['-pix_fmt', 'yuv420p', file('faint.mp4')],
  ]);
  const res = script('probe_video.mjs', [
    ...['--video', file('faint.mp4'), '--out', file('p-faint'), '--events'],
  ]);
  assert.equal(res.code, 0, res.err);
  const times = res.out.events.map((e) => e.time);
  assert.ok(
    times.some((t) => Math.abs(t - 6) < 0.4),
    JSON.stringify(res.out.events)
  );
  assert.ok(times.some((t) => Math.abs(t - 13) < 0.4));
  assert.ok(
    res.out.events.every((e) => e.source === 'local'),
    'the scene score sees neither'
  );
});

test('a sound that starts with silence lands on its hit, a sweep on its peak', () => {
  const rate = 8000;
  const pop = new Float32Array(rate);
  pop[Math.round(0.4 * rate)] = 1;
  pop[Math.round(0.41 * rate)] = 0.6;
  assert.ok(Math.abs(hitTime(pop, rate) - 0.4) < 0.01);
  const sweep = Float32Array.from({ length: rate }, (_, i) => Math.min(i / (0.8 * rate), 1) * 0.9);
  sweep[Math.round(0.8 * rate)] = 1;
  assert.ok(Math.abs(hitTime(sweep, rate) - 0.8) < 0.01);
  assert.equal(hitTime(new Float32Array(100), rate), 0);
});

test('a full screen change is a transition, a smaller one a change', () => {
  assert.equal(eventType(0.2, 0.35), 'transition');
  assert.equal(eventType(0.08, 0.35), 'change');
  assert.equal(eventType(0.5, 0.35), 'cut');
  const [big, small] = combineEvents(
    [],
    [
      { time: 4, end: 4.3, cells: 560, size: 'large' },
      { time: 9, end: 9.1, cells: 150, size: 'large' },
    ]
  );
  assert.equal(big.type, 'transition');
  assert.equal(small.type, 'change');
});

test('a transition gets its own sound, and pops and double hits around it are dropped', () => {
  const tracks = expandAutoEffects({
    tracks: [],
    auto_effects: {
      events: [
        { time: 10, end: 10.4, type: 'transition', size: 'large' },
        { time: 10.2, size: 'small' },
        { time: 10.5, size: 'medium' },
        { time: 20, size: 'large' },
        { time: 30, size: 'small' },
        { time: 30.1, size: 'small' },
      ],
      sounds: {
        transition: 'riser.wav',
        large: 'whoosh.mp3',
        medium: 'swish.mp3',
        small: 'pop.mp3',
      },
    },
  });
  assert.deepEqual(
    tracks.map((t) => [t.file, Number(t.start.toFixed(2))]),
    [
      ['riser.wav', 10.4],
      ['swish.mp3', 19.96],
      ['pop.mp3', 29.96],
    ]
  );
});

test('a full screen local change next to a scene event makes it a transition', () => {
  const [event] = combineEvents(
    [{ time: 41.1, end: 41.8, score: 0.11, type: 'change', size: 'medium' }],
    [{ time: 41.05, end: 41.3, cells: 576, size: 'large' }]
  );
  assert.equal(event.type, 'transition');
  assert.equal(event.time, 41.1);
  assert.equal(event.end, 41.8);
});

test('plan_check warns when transitions have no sound of their own', () => {
  const plan = {
    narration: [{ start: 0, end: 60, words: 140 }],
    events: [{ time: 5, type: 'transition' }],
    auto_effects: { sounds: { small: 'pop.mp3' } },
  };
  assert.ok(checkPlan(plan, 60).warnings.some((w) => w.includes('transitions have no sound')));
  plan.auto_effects.sounds.transition = 'riser.wav';
  assert.ok(!checkPlan(plan, 60).warnings.some((w) => w.includes('transitions have no sound')));
});

// --- the sound kit, the cue sheet and the shape of an event ---

// A kit sound, without ffmpeg: enough for the cue sheet, which only reads lengths and names
const kitOf = (classes) => ({
  sounds: Object.fromEntries(
    classes.map((name) => [
      name,
      [1, 2, 3].map((n) => ({ file: `${name}_${n}.wav`, duration: 0.3, hit: 0.01 })),
    ])
  ),
});

const FULL_KIT = kitOf(Object.keys(CLASSES));

const anEvent = (over) => ({
  time: 1,
  end: 1.15,
  duration: 0.15,
  cells: 20,
  size: 'small',
  motion: 'pop',
  direction: 'none',
  x: 0.5,
  y: 0.5,
  salience: 0.5,
  type: 'change',
  ...over,
});

test('an onset says where it was, not only how much of the picture moved', () => {
  const detector = new ChangeDetector();
  let hit = null;
  for (let n = 0; n < 40 && !hit; n++) {
    const frame = n < 30 ? flatFrame() : withBlock(100, 120, 72, 24, 24, 170);
    hit = detector.push(frame);
  }
  assert.ok(hit, 'the block was found');
  // a 24 px block at x 120, y 72 is cells 20 to 23 across and 12 to 15 down
  assert.deepEqual([hit.x0, hit.x1, hit.y0, hit.y1], [20, 23, 12, 15]);
  assert.ok(hit.cx > 20 && hit.cx < 23, `middle across: ${hit.cx}`);
});

test('the kind of movement comes from how long it took and how far it went', () => {
  const still = { cx0: 10, cy0: 5, cx1: 10, cy1: 5, ox0: 10, oy0: 5, ox1: 12, oy1: 7 };
  const pop = { time: 1, end: 1.15, cells: 20, peak: 0.4, ...still, x0: 10, y0: 5, x1: 12, y1: 7 };
  assert.equal(motionOf(pop), 'pop');
  const slide = { ...pop, end: 1.4, cx1: 20, x1: 22 };
  assert.equal(motionOf(slide), 'slide');
  assert.equal(directionOf(slide), 'right');
  const draw = { ...pop, end: 2.2, x1: 30 };
  assert.equal(motionOf(draw), 'draw');
  const grow = { ...pop, end: 1.8, x1: 16, y1: 11 };
  assert.equal(motionOf(grow), 'grow');
  const fade = { ...pop, end: 1.8, peak: 0.05 };
  assert.equal(motionOf(fade), 'fade');
  assert.equal(motionOf({ ...pop, cells: 500 }), 'transition');
});

test('a slow drawing is joined back into one event, and separate pops are left alone', () => {
  const piece = (time, x1) => ({
    time,
    end: time + 0.5,
    cells: 20,
    peak: 0.3,
    cx0: 10,
    cy0: 5,
    cx1: 10,
    cy1: 5,
    ox0: 10,
    oy0: 5,
    ox1: 12,
    oy1: 5,
    x0: 10,
    y0: 5,
    x1,
    y1: 5,
  });
  const run = mergeDraws([piece(1, 14), piece(1.6, 20), piece(2.2, 26)]);
  assert.equal(run.length, 1, 'a touching run that lasts is one drawing');
  assert.equal(run[0].end, 2.7);
  const apart = mergeDraws([piece(1, 14), piece(5, 20)]);
  assert.equal(apart.length, 2, 'events far apart stay apart');
  const short = mergeDraws([piece(1, 14)]);
  assert.equal(short.length, 1);
});

test('every kit prompt says the sound starts at once and is dry, and fits the length cap', () => {
  const plan = kitPlan();
  assert.equal(plan.length, Object.keys(CLASSES).length * 3);
  for (const sound of plan) {
    assert.match(sound.prompt, /no silence at the start/);
    assert.match(sound.prompt, /no reverb/);
    assert.ok(sound.prompt.length <= 500, sound.id);
    assert.ok(sound.seconds >= 1 && sound.seconds <= 30, sound.id);
  }
  assert.notEqual(promptFor('pop_in', 0), promptFor('pop_in', 1), 'variants differ');
});

test('the class of a change follows the rules, and the last rule wins', () => {
  const scene = { index: 2 };
  const event = anEvent({ time: 12.4, motion: 'pop' });
  const rules = [
    { scene: 2, motion: 'pop', class: 'pop_in' },
    { at: 12.4, class: 'impact' },
  ];
  assert.equal(matchRule(event, rules, scene).class, 'impact');
  assert.equal(matchRule(anEvent({ time: 3 }), rules, scene).class, 'pop_in');
  assert.equal(matchRule(anEvent({ time: 3 }), rules, { index: 1 }), null);
});

test('with no rule the movement decides, and the size only when there is no movement', () => {
  assert.equal(defaultClass(anEvent({ motion: 'slide' })), 'slide_in');
  assert.equal(defaultClass(anEvent({ motion: 'draw' })), 'draw_on');
  assert.equal(defaultClass(anEvent({ type: 'cut' })), 'transition_cut');
  assert.equal(defaultClass(anEvent({ type: 'transition' })), 'transition_wipe');
  assert.equal(defaultClass({ time: 1, size: 'small' }), 'pop_in');
  assert.equal(defaultClass({ time: 1, size: 'large' }), 'slide_in');
});

test('a class of none is silence, and a suppressed class is not played either', () => {
  const events = [anEvent({ time: 1 }), anEvent({ time: 5 })];
  const plan = { event_classes: { rules: [{ at: 1, class: 'none' }] } };
  const { cues } = buildCues({ events, plan, kit: FULL_KIT, duration: 20 });
  assert.deepEqual(
    cues.map((c) => c.event_time),
    [5]
  );
  const sombre = { scenes: [{ start: 0, end: 20, palette: 'sombre' }] };
  const quiet = buildCues({ events, plan: sombre, kit: FULL_KIT, duration: 20 });
  assert.equal(quiet.cues.length, 0, 'sombre suppresses pop_in');
});

test('the same events always give the same cues', () => {
  const events = Array.from({ length: 12 }, (_, n) => anEvent({ time: 1 + n * 0.9 }));
  const once = buildCues({ events, plan: {}, kit: FULL_KIT, duration: 20 });
  const twice = buildCues({ events, plan: {}, kit: FULL_KIT, duration: 20 });
  assert.deepEqual(once.cues, twice.cues);
  assert.ok(once.cues.length > 0);
});

test('one sound never plays twice running, and the pitch is not always the same', () => {
  const events = Array.from({ length: 12 }, (_, n) => anEvent({ time: 1 + n * 0.9 }));
  const { cues, report } = buildCues({ events, plan: {}, kit: FULL_KIT, duration: 20 });
  assert.equal(report.adjacent_repeats, 0);
  for (const [n, cue] of cues.entries()) {
    if (n > 0) assert.notEqual(cues[n - 1].file, cue.file, `two of ${cue.file} running`);
  }
  assert.ok(new Set(cues.map((c) => c.pitch)).size > 1, 'the pitch moves about');
});

test('a crowded second is thinned to what the scene allows', () => {
  const events = Array.from({ length: 8 }, (_, n) =>
    anEvent({ time: 1 + n * 0.45, salience: 0.1 * n })
  );
  const plan = { scenes: [{ start: 0, end: 10, palette: 'sombre' }] };
  const dense = { scenes: [{ start: 0, end: 10, palette: 'playful' }] };
  const thin = buildCues({ events, plan, kit: FULL_KIT, duration: 10 });
  const busy = buildCues({ events, plan: dense, kit: FULL_KIT, duration: 10 });
  assert.ok(thin.cues.length < events.length, 'sombre drops the weakest');
  assert.ok(
    thin.report.busiest_second <= busy.report.busiest_second,
    `${thin.report.busiest_second} vs ${busy.report.busiest_second}`
  );
});

test('a scene that must avoid a sound refuses the class that is described with it', () => {
  const events = [anEvent({ time: 1 })];
  const plan = {
    scenes: [{ start: 0, end: 10, palette: 'neutral', avoid: ['bell'] }],
    event_classes: { rules: [{ at: 1, class: 'emphasis' }] },
  };
  assert.throws(() => buildCues({ events, plan, kit: FULL_KIT, duration: 10 }), /avoid "bell"/);
});

test('a sound meant to last is fitted to how long the thing on screen took', () => {
  const sound = { file: 'd.wav', duration: 2.5, hit: 0 };
  assert.equal(stretchFor(CLASSES.draw_on, sound, { duration: 2.5 }), 1);
  assert.equal(stretchFor(CLASSES.draw_on, sound, { duration: 5 }), 0.5, 'longer draw, slower');
  assert.equal(stretchFor(CLASSES.draw_on, sound, { duration: 1.25 }), 2, 'short draw, faster');
  assert.equal(stretchFor(CLASSES.pop_in, sound, { duration: 5 }), 1, 'a pop is never stretched');
});

test('a wipe peaks as it ends and a cut peaks on the cut', () => {
  assert.equal(landingTime({ time: 10, end: 10.4 }, 'transition_wipe'), 10.4);
  assert.equal(landingTime({ time: 10, end: 10 }, 'transition_cut'), 10);
  assert.equal(landingTime({ time: 10, end: 10 }, 'pop_in'), 9.96);
});

test('auto_effects puts a cut sound on the cut, not a moment after it', () => {
  const tracks = expandAutoEffects({
    tracks: [],
    auto_effects: {
      events: [{ time: 5, end: 5, type: 'cut', size: 'large' }],
      sounds: { transition: 'whoosh.mp3', small: 'pop.mp3' },
    },
  });
  assert.deepEqual(
    tracks.map((t) => [t.file, t.start]),
    [['whoosh.mp3', 5]]
  );
});

test('panning moves a sound across without ever making it louder', () => {
  assert.equal(panFilter(0), 'pan=stereo|c0=1.000*c0|c1=1.000*c1');
  assert.equal(panFilter(-0.4), 'pan=stereo|c0=1.000*c0|c1=0.600*c1');
  assert.equal(panFilter(0.4), 'pan=stereo|c0=0.600*c0|c1=1.000*c1');
});

test('plan_check warns when the effects never stop, and when nobody chose them', () => {
  const events = Array.from({ length: 40 }, (_, n) => anEvent({ time: 0.5 + n * 0.5 }));
  const plan = { scenes: [{ start: 0, end: 20, palette: 'playful' }], events };
  const { cues } = buildCues({ events, plan, kit: FULL_KIT, duration: 20 });
  const report = checkPlan({ ...plan, narration: [] }, 20, 0, cues);
  assert.ok(report.effects, 'the effects are reported');
  assert.ok(
    report.warnings.some((w) => /no effect in them/.test(w)),
    JSON.stringify(report.warnings)
  );
  const sized = cues.map((c) => ({ ...c, from: 'size' }));
  const guessed = checkPlan({ ...plan, narration: [] }, 20, 0, sized);
  assert.ok(
    guessed.warnings.some((w) => /chosen only by how much of the picture moved/.test(w)),
    JSON.stringify(guessed.warnings)
  );
});

// --- working out the parts of a video without being told them ---

const evenly = (count, step, over = {}) =>
  Array.from({ length: count }, (_, n) => ({
    time: Number((1 + n * step).toFixed(2)),
    end: Number((1 + n * step + 0.2).toFixed(2)),
    type: 'change',
    ...over,
  }));

test('a join is a full screen change or a pause, and the two are not counted twice', () => {
  const events = [
    ...evenly(6, 0.5),
    { time: 20, end: 20.3, type: 'transition' },
    ...evenly(6, 0.5).map((e) => ({ ...e, time: e.time + 24, end: e.end + 24 })),
  ];
  const found = candidateBoundaries(events);
  assert.equal(found.filter((c) => c.reason === 'transition').length, 1);
  assert.ok(
    found.every((c) => c.reason !== 'lull' || Math.abs(c.time - 20) >= 1),
    'the pause around the transition is not a second join'
  );
  const quiet = candidateBoundaries([
    { time: 1, end: 1.2, type: 'change' },
    { time: 9, end: 9.2, type: 'change' },
  ]);
  assert.deepEqual(
    quiet.map((c) => [c.time, c.reason]),
    [[5.1, 'lull']]
  );
});

test('a part is never shorter than the minimum, and a transition is preferred to a pause', () => {
  const candidates = [
    { time: 10, score: 3, reason: 'lull' },
    { time: 40, score: 6, reason: 'transition' },
    { time: 45, score: 9, reason: 'lull' },
  ];
  const chosen = chooseBoundaries(candidates, 200, {});
  assert.ok(chosen.length >= 1);
  assert.ok(chosen[0].time >= 20, `first part is ${chosen[0].time} s`);
  assert.ok(
    chosen.every((c, n) => n === 0 || c.time - chosen[n - 1].time >= 20),
    'no part is under the minimum'
  );
});

test('a short video is one part, and a long one is cut even with nothing to cut on', () => {
  assert.equal(splitScenes(evenly(10, 2), 40).length, 1, 'forty seconds is one part');
  const long = splitScenes(evenly(10, 2), 400);
  assert.ok(long.length > 1, 'four hundred seconds is not one part');
  assert.ok(
    long.every((part) => part.seconds <= MAX_SECTION_SEC + 0.01),
    JSON.stringify(long.map((p) => p.seconds))
  );
});

test('asking for five parts gives five, in order and covering the whole video', () => {
  const parts = splitScenes(evenly(120, 1), 130, { parts: 5 });
  assert.equal(parts.length, 5);
  assert.equal(parts[0].start, 0);
  assert.equal(parts.at(-1).end, 130);
  assert.ok(
    parts.every((part, n) => n === 0 || part.start === parts[n - 1].end),
    'the parts touch with no gap'
  );
});

test('how busy a part is suggests how much thinning it needs', () => {
  const calm = splitScenes(evenly(10, 3), 40)[0];
  assert.equal(calm.peak_events_per_second, 1);
  assert.equal(calm.suggested_density, 1);
  const busy = splitScenes(evenly(30, 0.2), 40)[0];
  assert.ok(busy.peak_events_per_second >= 5, String(busy.peak_events_per_second));
  assert.ok(busy.suggested_density >= 3 && busy.suggested_density <= 4);
});

// --- using a made sound library instead of generating one ---

// A small stand-in for github.com/wyzowl/sfx-kit, in the same shape as its sounds.json
const libraryAt = (folder) => {
  const sound = (id, category, variant, over = {}) => ({
    id,
    name: id,
    category,
    file: `sounds/${category}/${id}.wav`,
    variant,
    duration: 0.25,
    sync: { at: 0.09, meets: 'instant' },
    adapt: { rate: [0.85, 1.2] },
    level: { lufs: -17 },
    under_voiceover_db: -4,
    ...over,
  });
  const sounds = [];
  for (const [name, sources] of Object.entries(CLASS_SOURCES)) {
    for (const source of sources) {
      const dims = source.variant ?? {};
      const variant = Object.fromEntries(Object.entries(dims).map(([k, v]) => [k, v[0]]));
      sounds.push(sound(`${name}-a`, source.category, { ...variant, intensity: 'soft' }));
      sounds.push(sound(`${name}-b`, source.category, { ...variant, intensity: 'hard' }));
      sounds.push(sound(`${name}-c`, source.category, { ...variant, intensity: 'medium' }));
    }
  }
  writeFileSync(
    path.join(folder, 'sounds.json'),
    JSON.stringify({ name: 'Test Kit', version: '1.0.0', license: 'CC0-1.0', sounds })
  );
  return folder;
};

test('how strong a sound is comes from whichever word its category uses', () => {
  assert.equal(weightOf({ intensity: 'soft' }), 'soft');
  assert.equal(weightOf({ weight: 'heavy', surface: 'firm' }), 'hard');
  assert.equal(weightOf({ character: 'bright' }), 'hard');
  assert.equal(weightOf({ item: 'morph' }), 'medium');
  assert.equal(weightOf({}), 'medium');
  assert.equal(weightOf(undefined), 'medium');
});

test('a library is imported into a kit with a sound for every class', () => {
  const from = mkdtempSync(path.join(tmpdir(), 'lib-'));
  const into = mkdtempSync(path.join(tmpdir(), 'kit-'));
  libraryAt(from);
  const result = importKit({ from, kit: path.join(into, 'kit') });
  assert.equal(result.classes, Object.keys(CLASS_SOURCES).length);
  assert.deepEqual(result.no_sounds_for, []);
  assert.equal(result.license, 'CC0-1.0');
  const kit = JSON.parse(readFileSync(result.kit, 'utf8'));
  assert.equal(kit.source, 'library', 'the mixer must know not to flatten its levels');
  for (const [name, list] of Object.entries(kit.sounds)) {
    assert.ok(list.length > 0, name);
    // the library says where the sound meets the picture, so nothing measures it later
    assert.equal(list[0].hit, 0.09);
    assert.ok(path.isAbsolute(list[0].file), name);
    assert.deepEqual(list[0].rate, [0.85, 1.2]);
  }
  assert.throws(() => importKit({ from: into, kit: path.join(into, 'again') }), /No sounds.json/);
});

test('a library sound is never played further off speed than it says it may be', () => {
  const sound = { duration: 0.25, hit: 0.09, rate: [0.85, 1.2], fits: [0.13, 0.18] };
  // fits is the moment it suits at rate 1, so a shorter moment means playing it faster
  assert.equal(stretchFor(CLASSES.pop_in, sound, { duration: 0.12 }), 1.2);
  assert.equal(
    stretchFor(CLASSES.pop_in, sound, { duration: 0.05 }),
    1,
    'an instant is never fitted'
  );
  assert.equal(stretchFor(CLASSES.pop_in, sound, { duration: 2 }), 0.85);
  const fixed = { duration: 1.5, hit: 0, rate: [1, 1], fits: null };
  assert.equal(
    stretchFor(CLASSES.fade_in, fixed, { duration: 5 }),
    1,
    'rate [1,1] never stretches'
  );
  const generated = { duration: 2.5, hit: 0 };
  assert.equal(stretchFor(CLASSES.draw_on, generated, { duration: 5 }), 0.5, 'generated is free');
});

test('cues from a library carry its sync point and keep it from being levelled flat', () => {
  const from = mkdtempSync(path.join(tmpdir(), 'lib-'));
  const into = mkdtempSync(path.join(tmpdir(), 'kit-'));
  libraryAt(from);
  const kit = JSON.parse(
    readFileSync(importKit({ from, kit: path.join(into, 'kit') }).kit, 'utf8')
  );
  const events = Array.from({ length: 10 }, (_, n) => anEvent({ time: 1 + n * 0.9 }));
  const { cues } = buildCues({ events, plan: {}, kit, duration: 20 });
  assert.ok(cues.length > 0);
  for (const cue of cues) {
    assert.equal(cue.match_peak, false);
    assert.ok(Number.isFinite(cue.hit), 'every cue knows where it lands');
    assert.equal(cue.pitch, 0, 'a made sound is not pitch shifted');
  }
  // a stretched sound's landing point moves with it
  const slow = buildCues({
    events: [anEvent({ time: 5, duration: 2, motion: 'draw' })],
    plan: {},
    kit,
    duration: 20,
  }).cues[0];
  assert.ok(slow.hit > 0.09 || slow.stretch === 1, JSON.stringify(slow));
});

test('a palette picks a softer sound, but not when that leaves too few to vary', () => {
  const many = {
    source: 'library',
    sounds: {
      pop_in: [
        ...['a', 'b', 'c'].map((n) => ({
          file: `soft-${n}.wav`,
          duration: 0.2,
          hit: 0,
          weight: 'soft',
        })),
        ...['d', 'e'].map((n) => ({
          file: `hard-${n}.wav`,
          duration: 0.2,
          hit: 0,
          weight: 'hard',
        })),
      ],
    },
  };
  const events = Array.from({ length: 6 }, (_, n) => anEvent({ time: 1 + n * 2 }));
  const plan = { scenes: [{ start: 0, end: 20, palette: 'paper' }] };
  const soft = buildCues({ events, plan, kit: many, duration: 20 });
  assert.ok(
    soft.cues.every((c) => c.file.startsWith('soft-')),
    'paper prefers the soft ones'
  );
  const few = {
    source: 'library',
    sounds: {
      pop_in: [
        { file: 'soft-a.wav', duration: 0.2, hit: 0, weight: 'soft' },
        ...['b', 'c', 'd'].map((n) => ({
          file: `hard-${n}.wav`,
          duration: 0.2,
          hit: 0,
          weight: 'hard',
        })),
      ],
    },
  };
  const widened = buildCues({ events, plan, kit: few, duration: 20 });
  assert.ok(
    widened.cues.some((c) => c.file.startsWith('hard-')),
    'one soft sound is not a pool, so it widens rather than repeat'
  );
  assert.equal(PALETTES.paper.prefer, 'soft');
  assert.equal(PALETTES.tense.prefer, 'hard');
});

// --- the music brief, and locking the effects to it ---

test('a brief closes all five questions a music model answers anyway', () => {
  const text = briefText(BRIEFS.paper, 72);
  for (const part of [BRIEFS.paper.genre, BRIEFS.paper.rhythm, BRIEFS.paper.production]) {
    assert.ok(text.includes(part), `${part} is missing from "${text}"`);
  }
  assert.match(text, /72 BPM/, 'the tempo is stated, not left to the model');
  assert.match(text, /instrumental, no vocals/);
  for (const [name, brief] of Object.entries(BRIEFS)) {
    const full = briefText(brief, 100);
    assert.ok(full.length <= 500, `${name} is ${full.length} characters`);
    assert.ok(brief.moods.length > 0 && brief.instruments.length > 0, name);
  }
});

test('a busy part gets a faster bed, but a still palette stays still', () => {
  assert.ok(bpmFor(BRIEFS.clean, 2) > bpmFor(BRIEFS.clean, 0), 'busier is faster');
  assert.equal(bpmFor(BRIEFS.clean, 0), 100);
  // sombre barely moves: a close about human cost does not speed up because the screen is busy
  assert.ok(bpmFor(BRIEFS.sombre, 3) - bpmFor(BRIEFS.sombre, 0) <= 6, bpmFor(BRIEFS.sombre, 3));
  assert.ok(bpmFor(BRIEFS.playful, 3) - bpmFor(BRIEFS.playful, 0) >= 20);
  assert.equal(bpmFor(BRIEFS.sombre, 0) % 2, 0, 'an even tempo divides cleanly');
});

test('a part longer than one piece of music says so instead of looping quietly', () => {
  const long = briefFor({ part: 1, start: 0, end: 300, seconds: 300, events: 50 }, 'paper');
  assert.equal(long.seconds, 240);
  assert.match(long.warnings[0], /over the 240 s/);
  const short = briefFor({ part: 1, start: 0, end: 60, seconds: 60, events: 30 }, 'paper');
  assert.deepEqual(short.warnings, []);
  assert.equal(short.seconds, 60);
});

// A click every `period` samples, which is what a beat looks like to the envelope
const clicks = (seconds, bpm, rate = 8000) => {
  const samples = new Float64Array(Math.round(seconds * rate));
  const period = Math.round((60 / bpm) * rate);
  for (let at = 0; at < samples.length; at += period) {
    for (let i = 0; i < 40 && at + i < samples.length; i++) samples[at + i] = 1 - i / 40;
  }
  return samples;
};

test('the pulse of a piece is found at the tempo it was asked for, and not at another', () => {
  const envelope = onsetEnvelope(clicks(20, 90), HOP);
  const right = confirmTempo(envelope, 90, HOP_RATE);
  assert.ok(right.confirmed, JSON.stringify(right));
  const wrong = confirmTempo(envelope, 119, HOP_RATE);
  assert.ok(!wrong.confirmed, JSON.stringify(wrong));
  // the beat period correlates better than a lag that is not the beat
  const period = (60 / 90) * HOP_RATE;
  assert.ok(
    correlationAt(envelope, Math.round(period)) > correlationAt(envelope, Math.round(period * 1.37))
  );
});

test('a held note has no pulse to snap to, however it correlates', () => {
  const steady = new Float64Array(8000 * 10).fill(0.5);
  assert.ok(fluxRatio(onsetEnvelope(steady, HOP), steady) < 0.02, 'a flat tone barely moves');
  const played = clicks(10, 100);
  assert.ok(fluxRatio(onsetEnvelope(played, HOP), played) > 0.02);
});

test('the phase says which step of the grid the music lands on', () => {
  const envelope = onsetEnvelope(clicks(20, 120), HOP);
  const period = (60 / 120) * HOP_RATE;
  const phase = findPhase(envelope, period);
  assert.ok(phase >= 0 && phase < Math.round(period), `phase ${phase} of ${period}`);
});

test('a cue moves onto the beat only when the move is small and the grid is trusted', () => {
  const grid = [{ start: 0, end: 60, bpm: 120, offset_seconds: 0, confirmed: true }];
  const step = 60 / 120 / 2;
  const near = { start: round(step * 4 + 0.04), class: 'pop_in' };
  // half way between two eighths, so neither is within reach
  const far = { start: round(step * 4 + step / 2), class: 'pop_in' };
  const [moved, left] = snapToGrid([near, far], grid);
  assert.equal(moved.snapped, true);
  assert.equal(moved.start, step * 4);
  assert.ok(!left.snapped, 'a cue that would visibly move is left where the picture put it');
  assert.ok(Math.abs(moved.start - near.start) <= SNAP_SEC);
  // nothing is moved on a grid the music did not confirm
  const unsure = snapToGrid([{ ...near }], [{ ...grid[0], confirmed: false }]);
  assert.ok(!unsure[0].snapped);
  assert.deepEqual(snapToGrid([{ ...near }], []), [near]);
});

function round(n) {
  return Number(n.toFixed(2));
}

test('a frame list line survives a folder name with an apostrophe', () => {
  // ffmpeg reads '\'' as: close the quote, an escaped quote, open the quote again
  assert.equal(
    concatLine("/Users/john/John's videos/f1.jpg"),
    String.raw`file '/Users/john/John'\''s videos/f1.jpg'`
  );
});
