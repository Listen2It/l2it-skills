#!/usr/bin/env node
// Puts a generated audio on a video that is on this computer, with the local ffmpeg, so the video
// never has to be uploaded. The ffmpeg arguments match Listen2it's Studio export, without
// captions and reframing.
//
//   node merge_audio_video.mjs --video in.mp4 --audio voice.mp3 [--mode replace|mix]
//     [--audio-volume 1] [--video-volume 1] [--delay 0] [--start 0] [--end 12.5]
//     [--length shortest|longest] [--out result.mp4] [--reencode]

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { findTool } from './check_setup.mjs';

const MAX_ORIGINAL_SIDE = 1920;
// The video's own sound, the audio and the AAC encode can add up past full scale, which clips
const MIX_LIMITER = 'alimiter=limit=0.95:level=disabled';
// Only these can be copied into an mp4 untouched. Anything else is re-encoded.
const COPYABLE = new Set(['h264', 'hevc']);
const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;

const sec = (n) => Number(n).toFixed(3);

// What the merge will do, as ffmpeg arguments. Pure, so it can be tested without ffmpeg.
// video: { duration, codec, hasAudio }, audioDuration: seconds
export function buildMergeArgs(opts) {
  const { videoPath, audioPath, outPath, video, audioDuration, mode, length, forceReencode } = opts;
  const { videoVolume, audioVolume, delay, start } = opts;
  const end = Math.min(video.duration, opts.end ?? video.duration);
  const clipLength = Math.max(0.1, end - start);
  const videoLength = delay + clipLength;
  const outputDuration =
    length === 'longest'
      ? Math.max(audioDuration, videoLength)
      : Math.min(audioDuration, videoLength);
  const mixing = mode === 'mix' && video.hasAudio;
  const trimmed = start > 0.05 || end < video.duration - 0.05;
  const inputs = ['-i', videoPath, '-i', audioPath];
  const tail = ['-movflags', '+faststart', outPath];

  const copy =
    !forceReencode &&
    COPYABLE.has(video.codec) &&
    !trimmed &&
    delay <= 0.05 &&
    length !== 'longest';

  if (copy) {
    const maps = mixing
      ? [
          '-filter_complex',
          `[0:a]volume=${videoVolume}[a0];[1:a]volume=${audioVolume}[a1];` +
            `[a0][a1]amix=inputs=2:duration=shortest:normalize=0,${MIX_LIMITER}[a]`,
          '-map',
          '0:v:0',
          '-map',
          '[a]',
        ]
      : ['-map', '0:v:0', '-map', '1:a:0'];
    // -shortest alone lets copied video run up to 10 s past the audio, so the length is capped too
    const args = [...inputs, ...maps, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k'];
    return {
      args: [...args, '-t', sec(outputDuration), '-shortest', ...tail],
      outputDuration,
      reencoded: false,
      mixing,
    };
  }

  const v = [];
  if (trimmed) v.push(`trim=start=${sec(start)}:end=${sec(end)}`, 'setpts=PTS-STARTPTS');
  if (delay > 0.05) v.push(`tpad=start_mode=clone:start_duration=${sec(delay)}`);
  v.push(
    `scale=w='if(gt(iw,ih),min(${MAX_ORIGINAL_SIDE},iw),-2)':h='if(gt(iw,ih),-2,min(${MAX_ORIGINAL_SIDE},ih))'`,
    'setsar=1'
  );
  if (outputDuration > videoLength + 0.05) {
    v.push(`tpad=stop_mode=clone:stop_duration=${sec(outputDuration - videoLength)}`);
  }
  v.push('format=yuv420p');

  const graph = [`[0:v]${v.join(',')}[v]`];
  if (mixing) {
    const a0 = [];
    if (trimmed) a0.push(`atrim=start=${sec(start)}:end=${sec(end)}`, 'asetpts=PTS-STARTPTS');
    if (delay > 0.05) a0.push(`adelay=${Math.round(delay * 1000)}|${Math.round(delay * 1000)}`);
    a0.push(`volume=${videoVolume}`);
    graph.push(
      `[0:a]${a0.join(',')}[a0]`,
      `[1:a]volume=${audioVolume}[a1]`,
      `[a0][a1]amix=inputs=2:duration=longest:normalize=0,${MIX_LIMITER},apad[a]`
    );
  } else {
    graph.push(`[1:a]volume=${audioVolume},apad[a]`);
  }

  return {
    args: [
      ...inputs,
      '-filter_complex',
      graph.join(';'),
      '-map',
      '[v]',
      '-map',
      '[a]',
      // -bf 0: B-frames delay the first picture by 2 frames, which puts the video behind the audio
      ...[
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-bf',
        '0',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
      ],
      ...['-c:a', 'aac', '-b:a', '160k', '-t', sec(outputDuration)],
      ...tail,
    ],
    outputDuration,
    reencoded: true,
    mixing,
  };
}

function fail(message) {
  throw new Error(message);
}

function probe(file, label) {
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
  const videoStream = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  return {
    duration: Number(info.format?.duration) || 0,
    codec: videoStream?.codec_name ?? null,
    hasVideo: Boolean(videoStream),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
}

const number = (value, name, min, max, fallback) => {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max)
    fail(`${name} must be a number from ${min} to ${max}.`);
  return n;
};

const oneOf = (value, name, allowed, fallback) => {
  if (value === undefined) return fallback;
  if (!allowed.includes(value)) fail(`${name} must be ${allowed.join(' or ')}.`);
  return value;
};

function readOptions(values) {
  if (!values.video || !values.audio) fail('Give --video and --audio.');
  for (const [name, file] of [
    ['video', values.video],
    ['audio', values.audio],
  ]) {
    if (!existsSync(file) || !statSync(file).isFile()) fail(`The ${name} file does not exist.`);
  }
  const videoPath = path.resolve(values.video);
  const { dir, name } = path.parse(videoPath);
  const outPath = path.resolve(values.out ?? path.join(dir, `${name}-with-audio.mp4`));
  if ([videoPath, path.resolve(values.audio)].includes(outPath)) {
    fail('The output must be a new file, never the original video or audio.');
  }
  if (existsSync(outPath)) fail(`${outPath} already exists. Choose another name with --out.`);

  return {
    videoPath,
    audioPath: path.resolve(values.audio),
    outPath,
    mode: oneOf(values.mode, '--mode', ['replace', 'mix'], 'replace'),
    length: oneOf(values.length, '--length', ['shortest', 'longest'], 'shortest'),
    audioVolume: number(values['audio-volume'], '--audio-volume', 0, 2, 1),
    videoVolume: number(values['video-volume'], '--video-volume', 0, 2, 1),
    delay: number(values.delay, '--delay', 0, 3600, 0),
    start: number(values.start, '--start', 0, 86400, 0),
    end: values.end === undefined ? undefined : number(values.end, '--end', 0, 86400),
    forceReencode: Boolean(values.reencode),
  };
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(findTool('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-n', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: FFMPEG_TIMEOUT_MS,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-1000);
    });
    child.on('error', (err) =>
      reject(
        new Error(
          err.code === 'ENOENT' ? 'ffmpeg was not found. Install it and try again.' : err.message
        )
      )
    );
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${stderr.trim()}`))
    );
  });
}

export async function merge(values) {
  const opts = readOptions(values);
  const video = probe(opts.videoPath, 'video');
  const audio = probe(opts.audioPath, 'audio');
  if (!video.hasVideo || !video.duration) fail('The video file has no picture to use.');
  if (!audio.hasAudio || !audio.duration) fail('The audio file has no sound to use.');
  if (opts.start >= video.duration) fail('--start is past the end of the video.');
  if (opts.end !== undefined && opts.end <= opts.start) fail('--end must be after --start.');

  // ffmpeg writes to a name only this run uses, so a failure can only leave that file behind
  const partial = `${opts.outPath}.part${process.pid}.mp4`;
  const plan = buildMergeArgs({ ...opts, outPath: partial, video, audioDuration: audio.duration });
  try {
    await runFfmpeg(plan.args);
    // Checked again here because another program may have made the file while ffmpeg ran
    if (existsSync(opts.outPath))
      fail(`${opts.outPath} already exists. Choose another name with --out.`);
    renameSync(partial, opts.outPath);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return {
    output: opts.outPath,
    mode: plan.mixing ? 'mix' : 'replace',
    reencoded: plan.reencoded,
    duration_seconds: Number(plan.outputDuration.toFixed(2)),
  };
}

const OPTIONS = {
  video: { type: 'string' },
  audio: { type: 'string' },
  out: { type: 'string' },
  mode: { type: 'string' },
  length: { type: 'string' },
  'audio-volume': { type: 'string' },
  'video-volume': { type: 'string' },
  delay: { type: 'string' },
  start: { type: 'string' },
  end: { type: 'string' },
  reencode: { type: 'boolean' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await merge(values)));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
