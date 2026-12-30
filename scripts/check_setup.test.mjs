import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSetup, findTool } from '../skills/soundtrack-video/scripts/check_setup.mjs';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const copy = (skill) => path.join(repo, 'skills', skill, 'scripts', 'check_setup.mjs');

// A computer described by the files that exist on it
const on = (platform, files, env = {}, home = platform === 'win32' ? 'C:\\Users\\a' : '/home/a') => ({
  platform,
  env,
  home,
  exists: (p) => files.includes(p),
});

test('each skill carries the same setup check, since each zip has to stand alone', () => {
  const original = readFileSync(copy('soundtrack-video'), 'utf8');
  for (const skill of ['merge-audio-into-video', 'narrate-coded-video']) {
    assert.equal(readFileSync(copy(skill), 'utf8'), original, skill);
  }
});

test('the two skills with ffmpeg helpers carry the same copy of them', () => {
  const helpers = (skill) => readFileSync(path.join(path.dirname(copy(skill)), 'common.mjs'), 'utf8');
  assert.equal(helpers('narrate-coded-video'), helpers('soundtrack-video'));
});

test('a folder named in LISTEN2IT_FFMPEG_DIR comes first', () => {
  const pc = on('linux', ['/opt/ff/ffmpeg', '/usr/bin/ffmpeg'], {
    LISTEN2IT_FFMPEG_DIR: '/opt/ff',
    PATH: '/usr/bin',
  });
  assert.equal(findTool('ffmpeg', pc), '/opt/ff/ffmpeg');
});

test('the PATH is searched, with .exe on Windows and its Path spelling', () => {
  assert.equal(findTool('ffprobe', on('linux', ['/usr/bin/ffprobe'], { PATH: '/bin:/usr/bin' })), '/usr/bin/ffprobe');
  const win = on('win32', ['C:\\ff\\bin\\ffmpeg.exe'], { Path: 'C:\\Windows;C:\\ff\\bin' });
  assert.equal(findTool('ffmpeg', win), 'C:\\ff\\bin\\ffmpeg.exe');
});

test('a WinGet install is found before Claude is restarted to pick up the new PATH', () => {
  const links = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Links';
  const pc = on('win32', [`${links}\\ffmpeg.exe`], {
    Path: 'C:\\Windows',
    LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local',
  });
  assert.equal(findTool('ffmpeg', pc), `${links}\\ffmpeg.exe`);
});

test('Homebrew is found on a Mac when the app was opened from the Dock without it on the PATH', () => {
  assert.equal(
    findTool('ffmpeg', on('darwin', ['/opt/homebrew/bin/ffmpeg'], { PATH: '/usr/bin:/bin' })),
    '/opt/homebrew/bin/ffmpeg'
  );
  assert.equal(
    findTool('ffmpeg', on('darwin', ['/usr/local/bin/ffmpeg'], { PATH: '/usr/bin' })),
    '/usr/local/bin/ffmpeg'
  );
});

test('a build put in ~/.listen2it/bin is found on any computer', () => {
  assert.equal(
    findTool('ffmpeg', on('darwin', ['/Users/a/.listen2it/bin/ffmpeg'], { PATH: '/usr/bin' }, '/Users/a')),
    '/Users/a/.listen2it/bin/ffmpeg'
  );
  assert.equal(
    findTool('ffprobe', on('win32', ['C:\\Users\\a\\.listen2it\\bin\\ffprobe.exe'], { Path: 'C:\\Windows' })),
    'C:\\Users\\a\\.listen2it\\bin\\ffprobe.exe'
  );
});

test('when it is nowhere the bare name comes back, so the not found message still applies', () => {
  assert.equal(findTool('ffmpeg', on('linux', [], { PATH: '/usr/bin' })), 'ffmpeg');
});

// --- checkSetup ---

const FULL = ' V....D libx264   libx264 H.264\n A....D aac   AAC\n';
const runner = (answers) => (cmd, args) => answers[`${cmd} ${args.join(' ')}`] ?? { status: 0, stdout: '' };
const setup = (answers, extra = {}) =>
  checkSetup({ run: runner(answers), nodeVersion: '22.1.0', find: (n) => n, platform: 'win32', ...extra });

test('a computer with a full ffmpeg build and a recent Node is ready', () => {
  const res = setup({ 'ffmpeg -hide_banner -encoders': { status: 0, stdout: FULL } });
  assert.equal(res.ok, true);
  assert.deepEqual(res.problems, []);
});

test('missing ffmpeg says how to install it on that computer, once', () => {
  const missing = { status: -1, stdout: '' };
  const res = setup({ 'ffmpeg -hide_banner -encoders': missing, 'ffprobe -version': missing });
  assert.equal(res.ok, false);
  assert.equal(res.problems.length, 1);
  assert.match(res.problems[0], /ffmpeg was not found/);
  assert.match(res.problems[0], /winget install Gyan\.FFmpeg/);

  const mac = setup({ 'ffmpeg -hide_banner -encoders': missing }, { platform: 'darwin' });
  assert.match(mac.problems[0], /brew install ffmpeg/);
  assert.match(mac.problems[0], /\.listen2it\/bin/);
});

test('an ffmpeg that cannot make H.264 video is not enough', () => {
  const res = setup({ 'ffmpeg -hide_banner -encoders': { status: 0, stdout: ' A....D aac  AAC\n' } });
  assert.equal(res.ok, false);
  assert.match(res.problems[0], /libx264/);
});

test('ffprobe missing on its own is reported', () => {
  const res = setup({
    'ffmpeg -hide_banner -encoders': { status: 0, stdout: FULL },
    'ffprobe -version': { status: -1, stdout: '' },
  });
  assert.match(res.problems.join(' '), /ffprobe was not found/);
});

test('a Node older than 18 is reported with how to get a newer one', () => {
  const res = setup({ 'ffmpeg -hide_banner -encoders': { status: 0, stdout: FULL } }, { nodeVersion: '16.20.0' });
  assert.equal(res.ok, false);
  assert.match(res.problems[0], /Node 16\.20\.0/);
  assert.match(res.problems[0], /OpenJS\.NodeJS\.LTS/);
});

// --- the real thing, with ffmpeg kept off the PATH ---

const realFfmpeg = findTool('ffmpeg');
const hasFfmpeg = spawnSync(realFfmpeg, ['-version']).status === 0;
const opts = { skip: !hasFfmpeg && 'ffmpeg is not installed' };
const dir = mkdtempSync(path.join(tmpdir(), 'l2it-setup-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// Nothing on the PATH, no WinGet folder, an empty home: only LISTEN2IT_FFMPEG_DIR can lead to ffmpeg
const offPath = () => ({
  SystemRoot: process.env.SystemRoot ?? '',
  PATH: '',
  LOCALAPPDATA: dir,
  HOME: dir,
  USERPROFILE: dir,
  LISTEN2IT_FFMPEG_DIR: path.dirname(realFfmpeg),
});

test('the check passes on this computer with ffmpeg reached only through LISTEN2IT_FFMPEG_DIR', opts, () => {
  const res = spawnSync(process.execPath, [copy('soundtrack-video')], { env: offPath(), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Ready/);
});

test('the skill scripts run ffmpeg and ffprobe from LISTEN2IT_FFMPEG_DIR too', opts, () => {
  const wav = path.join(dir, 'tone.wav');
  spawnSync(realFfmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', wav]);
  const common = path.join(repo, 'skills', 'soundtrack-video', 'scripts', 'common.mjs');
  const code = `import(${JSON.stringify(new URL(`file:///${common.replaceAll('\\', '/')}`).href)})
    .then((m) => console.log(m.probe(${JSON.stringify(wav)}, 'test').duration))`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: offPath(),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(Number(res.stdout) > 0.9, res.stdout);
});
