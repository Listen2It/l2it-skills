import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findTool } from './check_setup.mjs';
import { checkScript, layOut, needsAudio } from './narration.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'narration.mjs');
const RATE = 48_000;

const line = (id, over = {}) => ({ id, text: `Text of ${id}`, ...over });
const script = (over = {}) => ({
  voice: 'ta-IN-ValluvarNeural',
  language: 'ta-IN',
  fps: 30,
  lines: [line('hook'), line('gap')],
  ...over,
});

// --- checkScript ---

test('a script gets the default frame rate, lead in and gap', () => {
  const s = checkScript(script({ fps: undefined }));
  assert.equal(s.fps, 30);
  assert.equal(s.lead_in, 0);
  assert.deepEqual(s.lines.map((l) => l.gap_after), [0.3, 0.3]);
});

test('a line can hold its scene longer than the others', () => {
  const s = checkScript(script({ gap: 0.2, lines: [line('hook', { gap_after: 1.5 }), line('gap')] }));
  assert.deepEqual(s.lines.map((l) => l.gap_after), [1.5, 0.2]);
});

test('a script with a mistake is refused, and the message says where', () => {
  const bad = [
    [{ lines: [] }, /at least one line/],
    [{ lines: Array.from({ length: 101 }, (_, i) => line(`l${i}`)) }, /at most 100 lines/],
    [{ lines: [line('hook'), line('hook')] }, /"hook" is used twice/],
    [{ lines: [line('Hook'), line('hook')] }, /used twice/], // the same file on Windows and macOS
    [{ lines: [line('../evil')] }, /line 1.*id/i],
    [{ lines: [line('hook', { text: '  ' })] }, /"hook" has no text/],
    [{ lines: [line('hook', { gap_after: -1 })] }, /gap_after/],
    [{ fps: 0 }, /fps/],
    [{ voice: undefined }, /voice and language, or custom_voice_id/],
    [{ custom_voice_id: 'v1' }, /not both/],
  ];
  for (const [over, message] of bad) assert.throws(() => checkScript(script(over)), message);
  assert.throws(() => checkScript(null), /script\.json/);
});

// --- layOut ---

test('each scene lasts as long as its line and the gap after it', () => {
  const t = layOut(checkScript(script({ gap: 0.5, lead_in: 1 })), [2, 3.25]);
  assert.deepEqual(
    t.lines.map((l) => [l.start, l.end, l.scene_start, l.scene_end]),
    [
      [1, 3, 0, 3.5],
      [3.5, 6.75, 3.5, 7.25],
    ]
  );
  assert.equal(t.duration_seconds, 7.25);
});

test('scene frames meet with no gap or overlap and add up to the whole video', () => {
  const lines = Array.from({ length: 40 }, (_, i) => line(`l${i}`));
  const t = layOut(checkScript(script({ fps: 30, gap: 0.31, lines })), lines.map((_, i) => 1.017 + i * 0.013));
  let next = 0;
  for (const l of t.lines) {
    assert.equal(l.scene_start_frame, next, l.id);
    assert.ok(Math.abs(l.scene_start_frame / 30 - l.scene_start) <= 1 / 60 + 1e-6, `${l.id} drifts`);
    next += l.scene_frames;
  }
  assert.equal(t.total_frames, next);
});

// --- needsAudio ---

const saved = { id: 'hook', text: 'Text of hook', voice: 'ta-IN/v', audio_sha256: 'old' };

test('a line needs audio when there is no file for it', () => {
  assert.equal(needsAudio(line('hook'), 'ta-IN/v', undefined, null), true);
  assert.equal(needsAudio(line('hook'), 'ta-IN/v', saved, null), true);
});

test('a line that did not change keeps its audio, so it is never paid for twice', () => {
  assert.equal(needsAudio(line('hook'), 'ta-IN/v', saved, 'old'), false);
  assert.equal(needsAudio(line('hook'), 'ta-IN/v', undefined, 'old'), false);
});

test('new words or a new voice need new audio, until a new file is there', () => {
  assert.equal(needsAudio(line('hook', { text: 'New' }), 'ta-IN/v', saved, 'old'), true);
  assert.equal(needsAudio(line('hook'), 'ta-IN/other', saved, 'old'), true);
  assert.equal(needsAudio(line('hook', { text: 'New' }), 'ta-IN/v', saved, 'new'), false);
});

// --- the command line, on real audio files ---

const ffmpeg = findTool('ffmpeg');
const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;
const opts = { skip: !hasFfmpeg && 'ffmpeg is not installed' };
let root;
let count = 0;
before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'narration-test-'));
  if (!hasFfmpeg) return;
  for (const [name, seconds] of [['one', 1], ['two', 2], ['three', 3]]) {
    const res = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `sine=440:d=${seconds}`, path.join(root, `${name}.mp3`)]);
    assert.equal(res.status, 0, String(res.stderr));
  }
});
after(() => rmSync(root, { recursive: true, force: true }));

// A narration folder with a space in its path, as on many computers
function folder(content, audio = {}) {
  const dir = path.join(root, `my video ${++count}`);
  mkdirSync(path.join(dir, 'audio'), { recursive: true });
  writeFileSync(path.join(dir, 'script.json'), typeof content === 'string' ? content : JSON.stringify(content));
  for (const [id, from] of Object.entries(audio)) put(dir, id, from);
  return dir;
}
const put = (dir, id, from) =>
  copyFileSync(path.join(root, `${from}.mp3`), path.join(dir, 'audio', `${id}.mp3`));

function run(mode, dir) {
  const res = spawnSync(process.execPath, [SCRIPT, mode, '--dir', dir], { encoding: 'utf8' });
  return { code: res.status, out: res.stdout.trim() ? JSON.parse(res.stdout) : null, err: res.stderr.trim() };
}

// The loudest sample between two times of a 16 bit mono wav, from 0 to 1
function peak(wav, from, to) {
  let max = 0;
  for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) {
    max = Math.max(max, Math.abs(wav.readInt16LE(44 + i * 2)));
  }
  return max / 32768;
}

test('plan lists the lines to make with their words, and what is already there', () => {
  const dir = folder(script({ lines: [line('hook', { text: 'தமிழ்நாடு ஏன்  பின்தங்கியது' }), line('gap')] }));
  writeFileSync(path.join(dir, 'audio', 'gap.mp3'), 'x');
  const res = run('plan', dir);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(res.out.to_make, [{ id: 'hook', text: 'தமிழ்நாடு ஏன்  பின்தங்கியது', words: 3 }]);
  assert.deepEqual(res.out.keep, ['gap']);
  assert.equal(res.out.words, 3);
});

test('build times every scene from the real audio and writes one track that matches', opts, () => {
  const dir = folder(script({ gap: 0.5, lead_in: 0.25 }), { hook: 'one', gap: 'two' });
  const res = run('build', dir);
  assert.equal(res.code, 0, res.err);

  const made = JSON.parse(readFileSync(path.join(dir, 'narration.json'), 'utf8'));
  const [hook, gap] = made.lines;
  assert.ok(Math.abs(hook.seconds - 1) < 0.06, String(hook.seconds));
  assert.ok(Math.abs(gap.seconds - 2) < 0.06, String(gap.seconds));
  assert.equal(hook.file, 'audio/hook.mp3');
  assert.equal(hook.text, 'Text of hook');
  assert.equal(made.track, 'narration.wav');

  const wav = readFileSync(path.join(dir, 'narration.wav'));
  assert.ok(Math.abs((wav.length - 44) / 2 / RATE - made.duration_seconds) < 0.001, 'the track is as long as the video');
  assert.equal(peak(wav, 0, hook.start - 0.01), 0, 'silent before the first line');
  assert.ok(peak(wav, hook.start + 0.05, hook.start + 0.2) > 0.05, 'the first line starts on time');
  assert.equal(peak(wav, hook.end + 0.01, gap.start - 0.01), 0, 'silent in the gap');
  assert.ok(peak(wav, gap.start + 0.05, gap.start + 0.2) > 0.05, 'the second line starts on time');
});

test('the silence speech files carry at both ends is left out, so gap is the real pause', opts, () => {
  const dir = folder(script({ gap: 0.4 }), { gap: 'two' });
  // 0.5 s of silence, a 1 s tone, 0.8 s of silence
  const padded = ['-f', 'lavfi', '-i', 'sine=440:d=1', '-af', 'adelay=500,apad=pad_dur=0.8'];
  const res = spawnSync(ffmpeg, ['-v', 'error', ...padded, path.join(dir, 'audio', 'hook.mp3')]);
  assert.equal(res.status, 0, String(res.stderr));

  const { out, err } = run('build', dir);
  assert.ok(out, err);
  const [hook, gap] = out.lines;
  assert.ok(hook.seconds > 0.98 && hook.seconds < 1.15, String(hook.seconds));
  const wav = readFileSync(path.join(dir, 'narration.wav'));
  assert.ok(peak(wav, 0, 0.1) > 0.05, 'the tone starts with its line');
  assert.ok(peak(wav, gap.start, gap.start + 0.1) > 0.05, 'and so does the next one');
});

test('a file with no sound in it is reported, not built as a silent scene', opts, () => {
  const dir = folder(script(), { gap: 'two' });
  const quiet = ['-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '1'];
  spawnSync(ffmpeg, ['-v', 'error', ...quiet, path.join(dir, 'audio', 'hook.mp3')]);
  const res = run('build', dir);
  assert.equal(res.code, 1);
  assert.match(res.err, /"hook" is silent/);
});

test('long pauses count towards the longest track, not only the speech', opts, () => {
  const lines = Array.from({ length: 31 }, (_, i) => line(`l${i}`, { gap_after: 60 }));
  const dir = folder(script({ lines }), Object.fromEntries(lines.map((l) => [l.id, 'two'])));
  const res = run('build', dir);
  assert.equal(res.code, 1);
  assert.match(res.err, /over 30 minutes/);
  assert.equal(existsSync(path.join(dir, 'narration.wav')), false);
});

test('ffmpeg can read the track', opts, () => {
  const dir = folder(script(), { hook: 'one', gap: 'two' });
  const { out } = run('build', dir);
  const res = spawnSync(
    findTool('ffprobe'),
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,sample_rate,channels', '-of', 'json', path.join(dir, 'narration.wav')],
    { encoding: 'utf8' }
  );
  const info = JSON.parse(res.stdout);
  assert.deepEqual(info.streams[0], { codec_name: 'pcm_s16le', sample_rate: '48000', channels: 1 });
  assert.ok(Math.abs(Number(info.format.duration) - out.duration_seconds) < 0.001);
});

test('build names every line whose audio is missing and writes nothing', () => {
  const dir = folder(script());
  const res = run('build', dir);
  assert.equal(res.code, 1);
  assert.match(res.err, /hook, gap/);
  assert.deepEqual(readdirSync(dir).sort(), ['audio', 'script.json']);
});

test('a changed line stops the build until its new audio is there, and the others are kept', opts, () => {
  const dir = folder(script(), { hook: 'one', gap: 'two' });
  assert.equal(run('build', dir).code, 0);

  writeFileSync(path.join(dir, 'script.json'), JSON.stringify(script({ lines: [line('hook'), line('gap', { text: 'New words' })] })));
  assert.deepEqual(run('plan', dir).out.to_make.map((l) => l.id), ['gap']);
  const stale = run('build', dir);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /gap/);
  assert.doesNotMatch(stale.err, /hook/);

  put(dir, 'gap', 'three');
  assert.deepEqual(run('plan', dir).out.to_make, []);
  const again = run('build', dir);
  assert.equal(again.code, 0, again.err);
  assert.ok(again.out.lines[1].seconds > 2.9);
  assert.equal(again.out.lines[1].text, 'New words');
});

test('a file that is not audio is reported by line, and the last good build stays', opts, () => {
  const dir = folder(script(), { hook: 'one', gap: 'two' });
  assert.equal(run('build', dir).code, 0);
  const good = readFileSync(path.join(dir, 'narration.json'), 'utf8');

  writeFileSync(path.join(dir, 'audio', 'gap.mp3'), '<html>403 Forbidden</html>');
  const res = run('build', dir);
  assert.equal(res.code, 1);
  assert.match(res.err, /gap/);
  assert.equal(readFileSync(path.join(dir, 'narration.json'), 'utf8'), good);
});

test('mistakes in the command or the script are one plain line, not a stack trace', () => {
  const cases = [
    run('plan', path.join(root, 'nowhere')),
    run('plan', folder('{ not json')),
    run('dance', folder(script())),
  ];
  for (const res of cases) {
    assert.equal(res.code, 1);
    assert.equal(res.err.split('\n').length, 1, res.err);
    assert.doesNotMatch(res.err, /at .*\.mjs/);
  }
  assert.ok(!existsSync(path.join(root, 'nowhere')));
});
