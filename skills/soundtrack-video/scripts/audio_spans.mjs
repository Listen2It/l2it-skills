// Finds where speech is in an audio track, and what kind of sound the track is. It is a guess from
// loudness only (no speech model): speech is the part that is clearly louder than the quiet floor.
// For a clean voice stem the guess is good. With music under the speech it is rough.

import { runFfmpeg } from './common.mjs';

const SAMPLE_RATE = 16000;
const RISE_DB = 8;
const MIN_LEVEL_DB = -50;
const BED_FLOOR_DB = -48;
const MIN_SPAN_SEC = 0.25;
const JOIN_GAP_SEC = 0.3;
const SILENT_DB = -120;
const round = (n) => Number(n.toFixed(2));

export function windowSeconds(duration) {
  return duration > 900 ? 0.25 : 0.1;
}

// RMS level in dB for each window, taken from the speech band (300 to 3400 Hz).
export async function windowLevels(file, duration) {
  const win = windowSeconds(duration);
  const filters = [
    `aresample=${SAMPLE_RATE}`,
    'aformat=channel_layouts=mono',
    'highpass=f=300',
    'lowpass=f=3400',
    `asetnsamples=n=${Math.round(SAMPLE_RATE * win)}:p=0`,
    'astats=metadata=1:reset=1',
    'ametadata=print:key=lavfi.astats.Overall.RMS_level',
  ].join(',');
  const stderr = await runFfmpeg(['-i', file, '-vn', '-af', filters, '-f', 'null', '-'], {
    loglevel: 'info',
    keep: 8_000_000,
  });
  const levels = [...stderr.matchAll(/lavfi\.astats\.Overall\.RMS_level=(-?[0-9.]+|-?inf)/g)].map(
    (m) => {
      const n = Number(m[1]);
      return Number.isFinite(n) ? Math.max(n, SILENT_DB) : SILENT_DB;
    }
  );
  return { levels, win };
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

// Turns window levels into speech spans, joining short gaps and dropping very short blips.
export function speechSpans(levels, win) {
  if (levels.length === 0) return { spans: [], floor_db: SILENT_DB, threshold_db: MIN_LEVEL_DB };
  const floor = percentile(levels, 0.1);
  const threshold = Math.max(floor + RISE_DB, MIN_LEVEL_DB);
  const spans = [];
  levels.forEach((level, i) => {
    if (level <= threshold) return;
    const start = i * win;
    const end = (i + 1) * win;
    const last = spans.at(-1);
    if (last && start - last.end <= JOIN_GAP_SEC) last.end = end;
    else spans.push({ start, end });
  });
  return {
    spans: spans
      .filter((s) => s.end - s.start >= MIN_SPAN_SEC)
      .map((s) => ({ start: round(s.start), end: round(s.end) })),
    floor_db: round(floor),
    threshold_db: round(threshold),
  };
}

// mute, dialogue (speech with quiet gaps), dialogue_with_bed (speech over a constant sound),
// music_or_noise (sound that never rises like speech).
export function classify({ hasAudio, meanDb, spans, floorDb }) {
  if (!hasAudio || meanDb === null || meanDb < -60) return 'mute';
  if (spans.length === 0) return 'music_or_noise';
  return floorDb > BED_FLOOR_DB ? 'dialogue_with_bed' : 'dialogue';
}

export async function analyseAudio(file, duration) {
  const { levels, win } = await windowLevels(file, duration);
  const found = speechSpans(levels, win);
  const speech = found.spans.reduce((sum, s) => sum + (s.end - s.start), 0);
  return { ...found, speech_seconds: round(speech) };
}
