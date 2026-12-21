#!/usr/bin/env node
// Checks whether a piece of music really pulses at the tempo we asked for, and finds where its
// beats fall. We state the BPM in the music brief, so nothing has to work the tempo out from
// scratch: this only confirms it and finds the phase. If it cannot, the cues are left where the
// picture put them, which is the safe answer.
//
//   node beat_grid.mjs --audio music1.mp3 --bpm 80 [--out beats.json]
//
// Snapping effects to a grid is what makes a sequence feel scored rather than annotated. Snapping
// them to the wrong grid is worse than not snapping at all, so this fails closed.

import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number } from './common.mjs';
import { decodeMono } from './sfx_hit.mjs';

const RATE = 8000;
// 32 ms steps: fine enough to place a beat, coarse enough to stay cheap
export const HOP = 256;
export const HOP_RATE = RATE / HOP;
// Below this the music has no pulse worth snapping to (ambience, held strings, a pad)
export const MIN_SCORE = 0.15;
// A steady tone has no jumps in energy at all, so its envelope is numerical noise, and noise
// correlates with something at every lag. The music has to move before any tempo is believed.
export const MIN_FLUX = 0.02;
// How far off the stated tempo a rival period may score before we stop trusting it
const RIVAL_OFFSETS = [-0.25, -0.2, -0.15, -0.1, 0.1, 0.15, 0.2, 0.25];

// How much the sound at each step is louder than the step before it. A beat is a jump in energy,
// so the jumps are what carries the pulse, not the energy itself.
export function onsetEnvelope(samples, hop = HOP) {
  const frames = Math.floor(samples.length / hop);
  const energy = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) sum += samples[i] * samples[i];
    energy[f] = Math.sqrt(sum / hop);
  }
  const envelope = new Float64Array(Math.max(0, frames - 1));
  for (let f = 1; f < frames; f++) envelope[f - 1] = Math.max(0, energy[f] - energy[f - 1]);
  return envelope;
}

// How much of the sound is movement rather than a held note, from 0 up
export function fluxRatio(envelope, samples) {
  if (envelope.length === 0 || samples.length === 0) return 0;
  let energy = 0;
  for (let i = 0; i < samples.length; i++) energy += samples[i] * samples[i];
  const rms = Math.sqrt(energy / samples.length);
  let flux = 0;
  for (const step of envelope) flux += step;
  return rms > 0 ? flux / envelope.length / rms : 0;
}

// How much the envelope looks like itself a lag later, from 0 to 1
export function correlationAt(envelope, lag) {
  const span = envelope.length - lag;
  if (lag < 1 || span < 4) return 0;
  let both = 0;
  let here = 0;
  let there = 0;
  for (let i = 0; i < span; i++) {
    both += envelope[i] * envelope[i + lag];
    here += envelope[i] * envelope[i];
    there += envelope[i + lag] * envelope[i + lag];
  }
  return here > 0 && there > 0 ? both / Math.sqrt(here * there) : 0;
}

// Does this music pulse at the tempo we asked for? It has to beat every nearby tempo, not just
// score well, or a slow swell would pass at any number we named.
export function confirmTempo(envelope, bpm, hopRate = HOP_RATE, minScore = MIN_SCORE) {
  const period = (60 / bpm) * hopRate;
  const score = correlationAt(envelope, Math.round(period));
  const rivals = RIVAL_OFFSETS.map((offset) =>
    correlationAt(envelope, Math.round(period * (1 + offset)))
  );
  const strongest = rivals.length > 0 ? Math.max(...rivals) : 0;
  return {
    score: Number(score.toFixed(3)),
    rival: Number(strongest.toFixed(3)),
    confirmed: score >= minScore && score >= strongest,
    period_frames: period,
  };
}

// Which of the beats in a bar the music actually lands on
export function findPhase(envelope, periodFrames) {
  const period = Math.max(1, Math.round(periodFrames));
  let bestAt = 0;
  let best = -1;
  for (let offset = 0; offset < period; offset++) {
    let sum = 0;
    for (let at = offset; at < envelope.length; at += period) sum += envelope[at];
    if (sum > best) {
      best = sum;
      bestAt = offset;
    }
  }
  return bestAt;
}

export async function beatGrid(file, bpm, { minScore = MIN_SCORE } = {}) {
  const samples = await decodeMono(file);
  const envelope = onsetEnvelope(samples);
  if (envelope.length < 32)
    return { bpm, confirmed: false, reason: 'the music is too short to read' };
  const flux = Number(fluxRatio(envelope, samples).toFixed(4));
  if (flux < MIN_FLUX) {
    return {
      bpm,
      confirmed: false,
      flux,
      reason: 'the music is held rather than played: no pulse to snap to',
    };
  }
  const tempo = confirmTempo(envelope, bpm, HOP_RATE, minScore);
  if (!tempo.confirmed) {
    return {
      bpm,
      confirmed: false,
      flux,
      ...tempo,
      reason:
        tempo.score < minScore
          ? 'the music has no pulse strong enough to snap to'
          : 'the music pulses at some other tempo than the one asked for',
    };
  }
  const phase = findPhase(envelope, tempo.period_frames);
  return {
    bpm,
    confirmed: true,
    flux,
    ...tempo,
    offset_seconds: Number((phase / HOP_RATE).toFixed(3)),
    beat_seconds: Number((60 / bpm).toFixed(4)),
  };
}

export async function run(values) {
  if (!values.audio || !existsSync(values.audio)) fail('The audio file does not exist.');
  const bpm = number(values.bpm, '--bpm', 30, 300);
  if (bpm === undefined) fail('Give --bpm, the tempo the music was asked for.');
  const grid = await beatGrid(path.resolve(values.audio), bpm);
  if (values.out) {
    if (existsSync(values.out)) fail(`${values.out} already exists. Choose another name.`);
    writeFileSync(path.resolve(values.out), JSON.stringify(grid, null, 2));
  }
  return grid;
}

const OPTIONS = {
  audio: { type: 'string' },
  bpm: { type: 'string' },
  out: { type: 'string' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await run(values), null, 2));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
