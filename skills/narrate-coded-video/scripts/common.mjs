// Helpers shared by the scripts of this skill: ffprobe, ffmpeg and argument checks.

import { spawn, spawnSync } from 'node:child_process';
import { findTool } from './check_setup.mjs';

const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;

export function fail(message) {
  throw new Error(message);
}

export function probe(file, label) {
  const res = spawnSync(
    findTool('ffprobe'),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { encoding: 'utf8', timeout: 60_000 }
  );
  if (res.error?.code === 'ENOENT') {
    fail('ffprobe was not found. Install ffmpeg (it includes ffprobe) and try again.');
  }
  if (res.status !== 0) fail(`Could not read the ${label} file.`);
  const info = JSON.parse(res.stdout);
  const streams = info.streams ?? [];
  const picture = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  return {
    duration: Number(info.format?.duration) || 0,
    codec: picture?.codec_name ?? null,
    width: picture?.width ?? 0,
    height: picture?.height ?? 0,
    hasVideo: Boolean(picture),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    bytes: Number(info.format?.size) || 0,
  };
}

// Runs ffmpeg and resolves with its stderr (some filters report there). Never overwrites a file.
export function runFfmpeg(args, { loglevel = 'error', keep = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(findTool('ffmpeg'), ['-hide_banner', '-loglevel', loglevel, '-n', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: FFMPEG_TIMEOUT_MS,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-keep);
    });
    child.on('error', (err) =>
      reject(
        new Error(
          err.code === 'ENOENT' ? 'ffmpeg was not found. Install it and try again.' : err.message
        )
      )
    );
    child.on('close', (code) =>
      code === 0
        ? resolve(stderr)
        : reject(new Error(`ffmpeg failed: ${stderr.trim().slice(-1000)}`))
    );
  });
}

export const number = (value, name, min, max, fallback) => {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    fail(`${name} must be a number from ${min} to ${max}.`);
  }
  return n;
};
