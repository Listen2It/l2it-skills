#!/usr/bin/env node
// Proposes where the parts of a video begin and end, so nobody has to type the times. An explainer
// changes subject at a lull or at a full screen change, and both are already in the probe's events.
// Claude names each part from the summary; this only says where the joins are.
//
//   node scene_split.mjs --events probe.json --duration 275 [--parts 5]
//
// Without --parts it aims for parts of about a minute. With it, the video is cut into that many.

import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number } from './common.mjs';

export const MIN_SECTION_SEC = 20;
export const MAX_SECTION_SEC = 100;
export const TARGET_SECTION_SEC = 55;
// A stretch this quiet is a pause between subjects, not a gap inside one
const LULL_SEC = 1.5;
// A whole new screen is a stronger join than any pause
const TRANSITION_SCORE = 6;
const MAX_PARTS = 12;

const round2 = (n) => Number(n.toFixed(2));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// Every place the video could be cut, with how good a join it is
export function candidateBoundaries(events) {
  const ordered = [...events]
    .filter((e) => Number.isFinite(Number(e?.time)))
    .sort((a, b) => a.time - b.time);
  const found = [];
  for (const event of ordered) {
    if (event.type === 'cut' || event.type === 'transition') {
      found.push({ time: round2(event.time), score: TRANSITION_SCORE, reason: 'transition' });
    }
  }
  for (const [n, event] of ordered.entries()) {
    if (n === 0) continue;
    const previous = ordered[n - 1];
    const gap = event.time - (Number(previous.end) || previous.time);
    if (gap < LULL_SEC) continue;
    const at = round2((Number(previous.end) || previous.time) + gap / 2);
    // A lull next to a transition is the same join; the transition already carries it
    if (found.some((c) => Math.abs(c.time - at) < 1)) continue;
    found.push({ time: at, score: round2(gap), reason: 'lull' });
  }
  return found.sort((a, b) => a.time - b.time);
}

// Walks the video and takes the best join inside the window where a part may end. With nothing
// to take, it cuts anyway rather than letting one part run the whole way.
export function chooseBoundaries(candidates, duration, { parts } = {}) {
  const target = parts ? duration / parts : TARGET_SECTION_SEC;
  const min = Math.min(MIN_SECTION_SEC, target / 2);
  const max = parts ? target * 1.6 : MAX_SECTION_SEC;
  const chosen = [];
  let at = 0;
  while (duration - at > max || (parts && chosen.length < parts - 1)) {
    if (parts && chosen.length >= parts - 1) break;
    const from = at + min;
    const to = Math.min(duration - min, at + max);
    if (from >= to) break;
    const inWindow = candidates.filter((c) => c.time >= from && c.time <= to);
    // Closest to the target length wins among the strongest joins
    const best = inWindow.sort(
      (a, b) =>
        b.score - a.score || Math.abs(a.time - (at + target)) - Math.abs(b.time - (at + target))
    )[0];
    const next = best ?? { time: round2(Math.min(to, at + target)), score: 0, reason: 'forced' };
    chosen.push(next);
    at = next.time;
  }
  return chosen;
}

const inRange = (events, start, end) =>
  events.filter((e) => Number(e.time) >= start && Number(e.time) < end);

// The busiest second of a part, which is what decides how much thinning it needs
export function peakPerSecond(events) {
  let peak = 0;
  for (const event of events) {
    const from = Number(event.time);
    peak = Math.max(peak, events.filter((e) => e.time >= from && e.time < from + 1).length);
  }
  return peak;
}

export function splitScenes(events, duration, options = {}) {
  const boundaries = chooseBoundaries(candidateBoundaries(events), duration, options);
  const edges = [0, ...boundaries.map((b) => b.time), round2(duration)];
  return edges.slice(0, -1).map((start, n) => {
    const end = edges[n + 1];
    const inside = inRange(events, start, end);
    const peak = peakPerSecond(inside);
    return {
      part: n + 1,
      start,
      end,
      seconds: round2(end - start),
      events: inside.length,
      peak_events_per_second: peak,
      // Half the busiest second, so a busy part is thinned but never silenced
      suggested_density: clamp(Math.ceil(peak / 2), 1, 4),
      joined_by: n === 0 ? 'start' : boundaries[n - 1].reason,
    };
  });
}

export function run(values) {
  if (!values.events || !existsSync(values.events)) fail('The events file does not exist.');
  let source;
  try {
    source = JSON.parse(readFileSync(values.events, 'utf8'));
  } catch {
    return fail('The events file is not valid JSON.');
  }
  const events = Array.isArray(source) ? source : source.events;
  if (!Array.isArray(events)) fail('No events. Run probe_video.mjs with --events first.');
  const duration = number(values.duration, '--duration', 1, 86400);
  if (duration === undefined) fail('Give --duration, the length of the video in seconds.');
  const parts = values.parts ? number(values.parts, '--parts', 1, MAX_PARTS) : undefined;
  return { parts: splitScenes(events, duration, { parts }) };
}

const OPTIONS = {
  events: { type: 'string' },
  duration: { type: 'string' },
  parts: { type: 'string' },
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
