// Finds the moment a sound effect "lands" (the pop itself, or the peak of a whoosh), so the mixer
// can put that moment on the picture instead of the start of the file. Generated effects often
// begin with silence or a slow build.

import { spawn } from 'node:child_process';
import { findTool } from './check_setup.mjs';

const RATE = 8000;
const ONSET_RATIO = 0.25;
// A sound whose peak comes this soon after its onset is a hit. A slower one is a sweep.
const PERCUSSIVE_SEC = 0.12;
const DECODE_TIMEOUT_MS = 60_000;

// samples: absolute values or signed floats of a mono signal. Returns seconds into the sound.
export function hitTime(samples, rate = RATE) {
  let peak = 0;
  let peakAt = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) {
      peak = v;
      peakAt = i;
    }
  }
  if (peak === 0) return 0;
  let onset = 0;
  while (Math.abs(samples[onset]) < peak * ONSET_RATIO) onset++;
  const percussive = (peakAt - onset) / rate <= PERCUSSIVE_SEC;
  return (percussive ? onset : peakAt) / rate;
}

export function decodeMono(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      findTool('ffmpeg'),
      ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: DECODE_TIMEOUT_MS }
    );
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => {
      stderr = (stderr + c).slice(-500);
    });
    child.on('error', (err) =>
      reject(new Error(err.code === 'ENOENT' ? 'ffmpeg was not found.' : err.message))
    );
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`Could not read ${file}: ${stderr.trim()}`));
      const bytes = Buffer.concat(chunks);
      const out = new Int16Array(Math.floor(bytes.length / 2));
      for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2);
      return resolve(out);
    });
  });
}

export async function findHit(file) {
  return hitTime(await decodeMono(file));
}
