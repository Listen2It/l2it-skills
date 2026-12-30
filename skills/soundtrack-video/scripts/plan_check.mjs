#!/usr/bin/env node
// Checks a draft plan before anything is paid for: how much of the video has a voice, where the
// long silent stretches are, how fast each line is, and whether the music covers the video.
//
//   node plan_check.mjs --plan plan.json --duration 208 [--target 0.7] [--cues cues.json]
//
// plan.json (times in seconds, all optional except narration or dialogue):
//   { "narration": [{ "start": 10, "end": 18, "words": 18 }],
//     "dialogue": [{ "start": 30, "end": 34 }],
//     "quiet_beats": [{ "start": 60, "end": 66 }],      // silence on purpose, so it does not warn
//     "music": [{ "start": 0, "end": 100 }, { "start": 100, "end": 208 }] }

import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number } from './common.mjs';
import { cueReport, readScenes } from './cue_sheet.mjs';

export const WORDS_PER_SECOND = 2.3;
export const TARGET_COVERAGE = 0.7;
export const LONG_GAP_SEC = 10;
const FAST_WPS = 2.6;
const SLOW_WPS = 1.6;
const MUSIC_GAP_SEC = 0.5;
// A layer that never stops is as tiring as no layer at all, and one that barely speaks is a
// setting left too low. Both show up as the share of seconds with no effect in them.
export const MIN_SILENT_SHARE = 25;
export const MAX_SILENT_SHARE = 70;
// Above this share of cues chosen only by how much of the picture moved, nobody has looked yet
const MAX_SIZE_SHARE = 0.2;
const round = (n, places = 1) => Number(n.toFixed(places));

export function mergeSpans(spans) {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const s of sorted) {
    const last = merged.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ start: s.start, end: s.end });
  }
  return merged;
}

// The parts of [0, duration] that none of the spans cover
export function freeSpans(spans, duration) {
  const free = [];
  let at = 0;
  for (const s of mergeSpans(spans)) {
    if (s.start > at) free.push({ start: at, end: Math.min(s.start, duration) });
    at = Math.max(at, s.end);
  }
  if (at < duration) free.push({ start: at, end: duration });
  return free.filter((f) => f.end - f.start > 1e-6);
}

const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

// Phrases that describe the picture instead of saying what it means. A viewer can see the screen.
const PICTURE_WORDS =
  /\b(on screen|on the screen|the screen|we see|you see|can be seen|is shown|are shown|shown here|appears? (on|in)|appeared (on|in)|fills? the|filled the|zooms?|pans? (across|over)|the camera|cuts to|fades? (in|out) to)\b/i;

// Effects: one for every event the probe found, unless auto_effects will make them
export function eventsWithoutEffect(events, effects, near = 0.5) {
  return events.filter((e) => !effects.some((f) => Math.abs(f.start - e.time) <= near));
}

// The sound effect layer: is it varied, is it too busy, and did anything actually choose the
// sounds, or did they all fall back to how big the change was.
export function checkCues(cues, plan, duration) {
  const report = cueReport(cues, plan.events ?? cues, duration);
  const cap = Math.max(...readScenes(plan, duration).map((scene) => scene.density));
  const warnings = [];
  if (report.adjacent_repeats > 0) {
    warnings.push(
      `${report.adjacent_repeats} effects play the same file twice running. Give the kit more ` +
        'variants, or spread the classes out.'
    );
  }
  if (report.busiest_second > cap) {
    warnings.push(
      `The busiest second holds ${report.busiest_second} effects, over the ${cap} the palettes ` +
        'allow. Lower the scene density, or mark the small changes as none.'
    );
  }
  if (report.silent_share_percent < MIN_SILENT_SHARE) {
    warnings.push(
      `Only ${report.silent_share_percent}% of the seconds have no effect in them. A layer that ` +
        'never stops is tiring: lower the density or silence the small changes.'
    );
  }
  if (report.silent_share_percent > MAX_SILENT_SHARE) {
    warnings.push(
      `${report.silent_share_percent}% of the seconds have no effect at all. Raise the scene ` +
        'density, or check that the probe found the events.'
    );
  }
  const bySize = report.by_source?.size ?? 0;
  if (cues.length > 0 && bySize / cues.length > MAX_SIZE_SHARE) {
    warnings.push(
      `${bySize} of ${cues.length} effects were chosen only by how much of the picture moved. ` +
        'Look at the event sheets and add rules to event_classes.'
    );
  }
  return { ...report, warnings };
}

export function checkPlan(plan, duration, target = TARGET_COVERAGE, cues = null) {
  const narration = plan.narration ?? [];
  const dialogue = plan.dialogue ?? [];
  const quiet = plan.quiet_beats ?? [];
  const music = plan.music ?? [];
  const warnings = [];

  // A line is spoken from its start for as long as its words take, never past its slot
  const lines = narration.map((line, n) => {
    const slot = line.end - line.start;
    const words = Number(line.words) || 0;
    const speaking = Math.min(slot, words / WORDS_PER_SECOND);
    const wps = slot > 0 ? words / slot : 0;
    if (wps > FAST_WPS) {
      warnings.push(`Line ${n + 1} is ${round(wps)} words per second: too fast for its slot.`);
    }
    if (words > 0 && wps < SLOW_WPS) {
      warnings.push(`Line ${n + 1} is ${round(wps)} words per second: too few words for its slot.`);
    }
    const hit = typeof line.text === 'string' ? PICTURE_WORDS.exec(line.text) : null;
    if (hit) {
      warnings.push(
        `Line ${n + 1} describes the picture ("${hit[0]}"). Say what it means or why it matters, not what is shown.`
      );
    }
    return { start: line.start, end: line.start + speaking, words, wps: round(wps) };
  });

  const voice = mergeSpans([...lines, ...dialogue]);
  const spoken = voice.reduce((sum, s) => sum + (s.end - s.start), 0);
  const coverage = duration > 0 ? spoken / duration : 0;
  const silent = freeSpans([...voice, ...quiet], duration);
  const gaps = freeSpans(voice, duration);
  const longest = gaps.reduce((best, g) => Math.max(best, g.end - g.start), 0);

  for (const g of silent) {
    if (g.end - g.start > LONG_GAP_SEC) {
      warnings.push(
        `No voice from ${round(g.start)} s to ${round(g.end)} s (${round(g.end - g.start)} s). Add narration, or mark it as a quiet beat.`
      );
    }
  }
  if (coverage < target) {
    warnings.push(
      `The voice covers ${round(coverage * 100, 0)}% of the video, below the ${round(target * 100, 0)}% target.`
    );
  }
  // Only a plan that has music is checked for music gaps
  for (const g of music.length > 0 ? freeSpans(music, duration) : []) {
    if (g.end - g.start > MUSIC_GAP_SEC) {
      warnings.push(`No music from ${round(g.start)} s to ${round(g.end)} s.`);
    }
  }
  if (!plan.auto_effects && !cues && Array.isArray(plan.events)) {
    const missing = eventsWithoutEffect(plan.events, plan.effects ?? []);
    if (missing.length > 0) {
      const times = missing
        .slice(0, 8)
        .map((e) => `${round(e.time)} s`)
        .join(', ');
      warnings.push(
        `${missing.length} events have no sound effect (${times}${missing.length > 8 ? ', …' : ''}). Add one for each, or use auto_effects.`
      );
    }
  }
  const transitions = (plan.events ?? []).filter(
    (e) => e.type === 'transition' || e.type === 'cut'
  );
  if (plan.auto_effects && transitions.length > 0 && !plan.auto_effects.sounds?.transition) {
    warnings.push(
      `${transitions.length} transitions have no sound of their own. Add a "transition" sound to auto_effects.sounds.`
    );
  }
  const effects = cues ? checkCues(cues, plan, duration) : null;
  if (effects) warnings.push(...effects.warnings);
  const quietSeconds = quiet.reduce((sum, q) => sum + overlap(q, { start: 0, end: duration }), 0);

  const words = lines.reduce((sum, l) => sum + l.words, 0);
  return {
    duration_seconds: round(duration),
    voice_coverage_percent: round(coverage * 100, 0),
    longest_gap_seconds: round(longest),
    quiet_beat_seconds: round(quietSeconds),
    words,
    narration_credits: words,
    words_needed_for_target: Math.max(
      0,
      Math.round(target * duration * WORDS_PER_SECOND) - Math.round(words)
    ),
    lines: lines.map((l, n) => ({ line: n + 1, words: l.words, words_per_second: l.wps })),
    ...(effects ? { effects } : {}),
    warnings,
  };
}

function readPlan(file) {
  if (!file || !existsSync(file)) fail('The plan file does not exist.');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fail('The plan file is not valid JSON.');
  }
}

function readCues(file) {
  if (!file) return null;
  if (!existsSync(file)) fail('The cues file does not exist.');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fail('The cues file is not valid JSON.');
  }
  const cues = Array.isArray(data) ? data : data.cues;
  if (!Array.isArray(cues)) fail('The cues file must hold a list of sound effects.');
  return cues;
}

export function run(values) {
  const plan = readPlan(values.plan);
  const duration = number(values.duration, '--duration', 1, 86400);
  if (duration === undefined) fail('Give --duration, the length of the video in seconds.');
  const target = number(values.target, '--target', 0, 1, TARGET_COVERAGE);
  return checkPlan(plan, duration, target, readCues(values.cues));
}

const OPTIONS = {
  plan: { type: 'string' },
  duration: { type: 'string' },
  target: { type: 'string' },
  cues: { type: 'string' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(run(values), null, 2));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
