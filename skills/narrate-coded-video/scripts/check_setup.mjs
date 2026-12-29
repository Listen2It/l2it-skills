#!/usr/bin/env node
// Finds ffmpeg and ffprobe, and checks this computer has what the skill needs. Every skill carries
// the same copy of this file, because each zip has to stand alone. A repo test keeps them equal.
//
//   node check_setup.mjs   says what is missing and how to install it, and exits 1 if anything is

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN_NODE_MAJOR = 18;
const CHECK_TIMEOUT_MS = 15_000;

const HOW_TO_INSTALL = {
  win32: {
    ffmpeg: 'winget install Gyan.FFmpeg',
    node: 'winget install OpenJS.NodeJS.LTS, then restart Claude',
  },
  darwin: {
    ffmpeg:
      'brew install ffmpeg, or without Homebrew put the ffmpeg and ffprobe files from a macOS ' +
      'build linked on https://ffmpeg.org/download.html into ~/.listen2it/bin',
    node: 'the macOS installer from https://nodejs.org',
  },
  linux: {
    ffmpeg: 'sudo apt install ffmpeg',
    node: 'the installer from https://nodejs.org (apt often has an old Node)',
  },
};

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

// Where a fresh install lands that this shell may not see yet: a WinGet install only reaches the
// PATH of programs started after it, and apps opened from the macOS Dock often lack Homebrew.
// ~/.listen2it/bin is where a downloaded build can go without touching the PATH at all.
function fallbackDirs(env, platform, home, p) {
  const dirs = [];
  if (platform === 'win32' && env.LOCALAPPDATA) {
    dirs.push(p.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  }
  if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  dirs.push(p.join(home, '.listen2it', 'bin'));
  return dirs;
}

// The full path of ffmpeg or ffprobe. LISTEN2IT_FFMPEG_DIR first, then the PATH, then the usual
// install places. Not found anywhere, it is the bare name, so the caller's "not found" still shows.
export function findTool(
  name,
  { env = process.env, platform = process.platform, home = homedir(), exists = isFile } = {}
) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const file = platform === 'win32' ? `${name}.exe` : name;
  const onPath = (env.PATH ?? env.Path ?? '').split(p.delimiter);
  const dirs = [env.LISTEN2IT_FFMPEG_DIR, ...onPath, ...fallbackDirs(env, platform, home, p)];
  for (const dir of dirs.filter(Boolean)) {
    const full = p.join(dir, file);
    if (exists(full)) return full;
  }
  return name;
}

function runTool(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: CHECK_TIMEOUT_MS });
  return { status: res.error ? -1 : res.status, stdout: res.stdout ?? '' };
}

export function checkSetup({
  run = runTool,
  nodeVersion = process.versions.node,
  find = findTool,
  platform = process.platform,
} = {}) {
  const how = HOW_TO_INSTALL[platform] ?? HOW_TO_INSTALL.linux;
  const problems = [];

  if (Number(nodeVersion.split('.')[0]) < MIN_NODE_MAJOR) {
    problems.push(
      `Node ${nodeVersion} is too old, ${MIN_NODE_MAJOR} or newer is needed. Install ${how.node}.`
    );
  }

  const ffmpeg = find('ffmpeg');
  const ffprobe = find('ffprobe');
  const encoders = run(ffmpeg, ['-hide_banner', '-encoders']);
  if (encoders.status !== 0) {
    problems.push(`ffmpeg was not found. Install it: ${how.ffmpeg}.`);
  } else {
    // The videos are written as H.264, which needs libx264. Minimal builds leave it out.
    if (!/\blibx264\b/.test(encoders.stdout)) {
      problems.push(`This ffmpeg cannot write H.264 video (no libx264). Install a full build: ${how.ffmpeg}.`);
    }
    if (run(ffprobe, ['-version']).status !== 0) {
      problems.push(`ffprobe was not found. It comes with ffmpeg: ${how.ffmpeg}.`);
    }
  }

  return { ok: problems.length === 0, node: nodeVersion, ffmpeg, ffprobe, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkSetup();
  if (result.ok) {
    console.log(`Ready: Node ${result.node}, ffmpeg at ${result.ffmpeg}`);
  } else {
    for (const problem of result.problems) console.log(`- ${problem}`);
    process.exitCode = 1;
  }
}
