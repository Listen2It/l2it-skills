import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMergeArgs } from './merge_audio_video.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'merge_audio_video.mjs');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const opts = { skip: !hasFfmpeg && 'ffmpeg is not installed' };

let dir;
const file = (name) => path.join(dir, name);
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function ffmpeg(args) {
  const res = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  assert.equal(res.status, 0, String(res.stderr));
}

function probe(p) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', p],
    {
      encoding: 'utf8',
    }
  );
  const info = JSON.parse(res.stdout);
  const streams = info.streams;
  return {
    duration: Number(info.format.duration),
    video: streams.filter((s) => s.codec_type === 'video'),
    audio: streams.filter((s) => s.codec_type === 'audio'),
  };
}

function run(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return {
    code: res.status,
    out: res.stdout.trim() ? JSON.parse(res.stdout) : null,
    err: res.stderr.trim(),
  };
}

const near = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 0.25, `${label}: ${actual} is not near ${expected}`);

before(() => {
  if (!hasFfmpeg) return;
  dir = mkdtempSync(path.join(tmpdir(), 'merge-test-'));
  const picture = ['-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=25'];
  const tone = (hz, seconds) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${seconds}`];
  const h264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25'];
  // an 8 s video with its own sound, and the same picture with none
  ffmpeg([...picture, ...tone(220, 8), ...h264, '-c:a', 'aac', file('with-sound.mp4')]);
  ffmpeg([...picture, ...h264, file('silent.mp4')]);
  ffmpeg([...picture, '-c:v', 'libvpx', '-an', file('vp8.webm')]);
  ffmpeg([...tone(440, 3), file('short.wav')]);
  ffmpeg([...tone(440, 12), file('long.wav')]);
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// --- the arguments, without ffmpeg ---

const base = {
  videoPath: 'v.mp4',
  audioPath: 'a.wav',
  outPath: 'o.mp4',
  video: { duration: 8, codec: 'h264', hasAudio: true },
  audioDuration: 3,
  mode: 'replace',
  length: 'shortest',
  videoVolume: 1,
  audioVolume: 1,
  delay: 0,
  start: 0,
};

test('a plain swap copies the video and caps the length', () => {
  const plan = buildMergeArgs(base);

  assert.equal(plan.reencoded, false);
  assert.ok(plan.args.join(' ').includes('-c:v copy'));
  assert.ok(plan.args.join(' ').includes('-t 3.000 -shortest'));
});

test('a delay, a trim, the longest policy, another codec or a request re-encodes', () => {
  const cases = [
    { delay: 1 },
    { start: 2 },
    { end: 5 },
    { length: 'longest' },
    { video: { duration: 8, codec: 'vp8', hasAudio: true } },
    { forceReencode: true },
  ];

  for (const change of cases) {
    const plan = buildMergeArgs({ ...base, ...change });
    assert.equal(plan.reencoded, true, JSON.stringify(change));
    assert.ok(plan.args.includes('libx264'));
    assert.ok(plan.args.includes('-bf'));
  }
});

test('the output length is the shorter of the two, or the longer for longest', () => {
  assert.equal(buildMergeArgs(base).outputDuration, 3);
  assert.equal(buildMergeArgs({ ...base, audioDuration: 12 }).outputDuration, 8);
  assert.equal(
    buildMergeArgs({ ...base, audioDuration: 12, length: 'longest' }).outputDuration,
    12
  );
  assert.equal(buildMergeArgs({ ...base, audioDuration: 12, delay: 1 }).outputDuration, 9);
  assert.equal(buildMergeArgs({ ...base, audioDuration: 12, start: 2, end: 5 }).outputDuration, 3);
});

test('mixing keeps the limiter, and only mixes when the video has sound of its own', () => {
  const mixed = buildMergeArgs({ ...base, mode: 'mix' });
  const silent = buildMergeArgs({
    ...base,
    mode: 'mix',
    video: { ...base.video, hasAudio: false },
  });

  assert.equal(mixed.mixing, true);
  assert.ok(mixed.args.join(' ').includes('alimiter'));
  assert.equal(silent.mixing, false);
  assert.ok(!silent.args.join(' ').includes('amix'));
});

// --- the real thing ---

test(
  'replace: the new audio is the only sound, the video is copied, and the length follows the shorter',
  opts,
  () => {
    const out = file('replace.mp4');
    const res = run([
      '--video',
      file('with-sound.mp4'),
      '--audio',
      file('short.wav'),
      '--out',
      out,
    ]);

    assert.equal(res.code, 0, res.err);
    assert.equal(res.out.reencoded, false);
    const info = probe(out);
    assert.equal(info.video[0].codec_name, 'h264');
    assert.equal(info.audio.length, 1);
    near(info.duration, 3, 'duration');
  }
);

test('a long audio is cut to the length of the video, not the other way round', opts, () => {
  const out = file('cut.mp4');
  const res = run(['--video', file('with-sound.mp4'), '--audio', file('long.wav'), '--out', out]);

  assert.equal(res.code, 0, res.err);
  near(probe(out).duration, 8, 'duration');
});

test('longest keeps the whole audio and holds the last frame', opts, () => {
  const out = file('longest.mp4');
  const res = run([
    '--video',
    file('silent.mp4'),
    '--audio',
    file('long.wav'),
    '--length',
    'longest',
    '--out',
    out,
  ]);

  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.reencoded, true);
  near(probe(out).duration, 12, 'duration');
});

test('delay and trim change the length the way the Studio does', opts, () => {
  const delayed = file('delayed.mp4');
  const trimmed = file('trimmed.mp4');
  const d = run([
    '--video',
    file('silent.mp4'),
    '--audio',
    file('long.wav'),
    '--delay',
    '1',
    '--out',
    delayed,
  ]);
  const t = run([
    '--video',
    file('silent.mp4'),
    '--audio',
    file('long.wav'),
    '--start',
    '2',
    '--end',
    '5',
    '--out',
    trimmed,
  ]);

  assert.equal(d.code, 0, d.err);
  near(probe(delayed).duration, 9, 'delayed');
  assert.equal(t.code, 0, t.err);
  near(probe(trimmed).duration, 3, 'trimmed');
});

test(
  'mix leaves one audio track with both sounds, and falls back to replace for a silent video',
  opts,
  () => {
    const mixed = file('mixed.mp4');
    const fallback = file('fallback.mp4');
    const a = run([
      '--video',
      file('with-sound.mp4'),
      '--audio',
      file('short.wav'),
      '--mode',
      'mix',
      '--out',
      mixed,
    ]);
    const b = run([
      '--video',
      file('silent.mp4'),
      '--audio',
      file('short.wav'),
      '--mode',
      'mix',
      '--out',
      fallback,
    ]);

    assert.equal(a.code, 0, a.err);
    assert.equal(a.out.mode, 'mix');
    assert.equal(probe(mixed).audio.length, 1);
    assert.equal(b.code, 0, b.err);
    assert.equal(b.out.mode, 'replace');
  }
);

test('a video in another codec is re-encoded so it fits in an mp4', opts, () => {
  const out = file('from-webm.mp4');
  const res = run(['--video', file('vp8.webm'), '--audio', file('short.wav'), '--out', out]);

  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.reencoded, true);
  assert.equal(probe(out).video[0].codec_name, 'h264');
});

test('the default output sits beside the video, and the originals are never touched', opts, () => {
  const before = [sha(file('silent.mp4')), sha(file('short.wav'))];
  const res = run(['--video', file('silent.mp4'), '--audio', file('short.wav')]);

  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.output, file('silent-with-audio.mp4'));
  assert.deepEqual([sha(file('silent.mp4')), sha(file('short.wav'))], before);
});

test('an existing output is never overwritten', opts, () => {
  const out = file('keep.mp4');
  assert.equal(
    run(['--video', file('silent.mp4'), '--audio', file('short.wav'), '--out', out]).code,
    0
  );
  const kept = sha(out);

  const again = run(['--video', file('silent.mp4'), '--audio', file('long.wav'), '--out', out]);

  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
  assert.equal(sha(out), kept);
});

test('the output can not be the video or the audio itself', opts, () => {
  const video = file('silent.mp4');
  const before = sha(video);

  for (const out of [video, file('short.wav')]) {
    const res = run(['--video', video, '--audio', file('short.wav'), '--out', out]);
    assert.equal(res.code, 1);
    assert.match(res.err, /new file/);
  }
  assert.equal(sha(video), before);
});

test('bad input is refused with a reason and leaves no output', opts, () => {
  const cases = [
    [['--audio', file('short.wav')], /Give --video and --audio/],
    [['--video', file('nope.mp4'), '--audio', file('short.wav')], /video file does not exist/],
    [['--video', file('silent.mp4'), '--audio', file('silent.mp4')], /no sound/],
    [['--video', file('short.wav'), '--audio', file('short.wav')], /no picture/],
    [
      ['--video', file('silent.mp4'), '--audio', file('short.wav'), '--mode', 'blend'],
      /--mode must be/,
    ],
    [
      ['--video', file('silent.mp4'), '--audio', file('short.wav'), '--audio-volume', '3'],
      /--audio-volume must be/,
    ],
    [
      ['--video', file('silent.mp4'), '--audio', file('short.wav'), '--delay=-1'],
      /--delay must be/,
    ],
    [['--video', file('silent.mp4'), '--audio', file('short.wav'), '--start', '9'], /past the end/],
    [
      ['--video', file('silent.mp4'), '--audio', file('short.wav'), '--start', '3', '--end', '2'],
      /after --start/,
    ],
    [['--video', file('silent.mp4'), '--audio', file('short.wav'), '--surprise', '1'], /surprise/],
  ];

  for (const [args, message] of cases) {
    const out = file('refused.mp4');
    const res = run([...args, '--out', out]);
    assert.equal(res.code, 1, args.join(' '));
    assert.match(res.err, message, args.join(' '));
    assert.equal(existsSync(out), false, args.join(' '));
  }
});

test('when ffmpeg itself fails the reason is shown and nothing is left behind', opts, () => {
  const out = path.join(dir, 'no-such-folder', 'out.mp4');
  const res = run(['--video', file('silent.mp4'), '--audio', file('short.wav'), '--out', out]);

  assert.equal(res.code, 1);
  assert.match(res.err, /ffmpeg failed/);
  assert.equal(existsSync(out), false);
});

test('a short clip is a complete file', opts, () => {
  const out = file('half-second.mp4');
  const res = run([
    '--video',
    file('silent.mp4'),
    '--audio',
    file('short.wav'),
    '--start',
    '0.2',
    '--end',
    '0.7',
    '--out',
    out,
  ]);

  assert.equal(res.code, 0, res.err);
  assert.ok(statSync(out).size > 0);
  near(probe(out).duration, 0.5, 'duration');
});

test(
  'no half written file is left in the folder after all the refused and failed runs',
  opts,
  () => {
    const leftovers = readdirSync(dir).filter((name) => name.includes('.part'));

    assert.deepEqual(leftovers, []);
  }
);
