#!/usr/bin/env node
// Turns the events the probe found into the sound effects the mixer plays: which sound, how loud,
// how wide, how long. The detector says when something happened and roughly what kind of movement
// it was; the plan says what the scene is about; this decides what is heard, and what is not.
//
//   node cue_sheet.mjs --events probe.json --kit kit --plan plan.json --duration 275 --out cues.json
//
// plan.json (all optional):
//   { "scenes": [{ "start": 0, "end": 58, "mood": "reflective", "palette": "paper",
//                  "density": 2, "avoid": ["gunfire"] }],
//     "event_classes": { "default": "motion", "rules": [
//        { "scene": 1, "motion": "pop", "class": "pop_in" },
//        { "range": [45, 52], "class": "draw_on" },
//        { "at": 12.4, "class": "impact" },
//        { "at": 198.0, "class": "none" } ] } }
//
// Rules are matched top down and the last match wins, so a broad rule can be written first and a
// single moment corrected after it.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, number } from './common.mjs';
import { CLASSES, MOTION_CLASS, PALETTES, SILENT_CLASS, readKit } from './sfx_kit.mjs';

// How early a sound lands, so it reads as announcing the movement rather than answering it
export const LEAD_SEC = 0.04;
// Changes closer together than this are one moment: one of them leads, the rest sit under it
export const CLUSTER_SEC = 0.35;
const FOLLOWER_DUCK_DB = 9;
const MAX_FOLLOWERS = 2;
// A pop on top of a whoosh only muddies it
const NEAR_TRANSITION_SEC = 0.25;
const TRANSITION_PEAK_MAX_SEC = 0.5;
const DENSITY_WINDOW_SEC = 1;
const PITCH_STEPS = [-1.5, -0.75, 0, 0.75, 1.5];
const GAIN_STEPS = [-1.5, -0.5, 0.5, 1.5];
const PAN_SPREAD = 0.6;
const SLIDE_PAN = 0.4;
const MIN_POOL = 3;
const MIN_TEMPO = 0.5;
const MAX_TEMPO = 2;
const MAX_CUES = 250;
// How far a cue may be moved to land on the music. Past this the picture wins: a sound that is
// visibly late is worse than one that is off the beat, and nobody watches with a metronome.
export const SNAP_SEC = 0.07;

const round2 = (n) => Number(n.toFixed(2));
const round3 = (n) => Number(n.toFixed(3));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const db = (gain) => 10 ** (gain / 20);

// A stable number from a time, so the same events always give the same cues. Nothing here is
// random: a re-mix has to reproduce exactly, or a change cannot be judged against the one before.
export function seedOf(time) {
  // Event times sit on the frame grid, so a single multiply leaves them in step and every tenth
  // of a second picks the same variant. This mixes the bits properly instead.
  let h = (Math.round(time * 1000) + 1) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 2246822507) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

const step = (time, list, offset = 0) => list[(seedOf(time) + offset) % list.length];

export function sceneAt(scenes, time) {
  return scenes.find((s) => time >= s.start && time < s.end) ?? scenes.at(-1);
}

// scenes from the plan, or one neutral scene over the whole video
export function readScenes(plan, duration) {
  const raw = Array.isArray(plan.scenes) ? plan.scenes : [];
  if (raw.length === 0) {
    return [{ index: 1, start: 0, end: duration, palette: 'neutral', ...PALETTES.neutral }];
  }
  return raw.map((s, n) => {
    const name = s.palette ?? 'neutral';
    const palette = PALETTES[name] ?? fail(`Scene ${n + 1}: ${name} is not a palette.`);
    const start = number(s.start, `scene ${n + 1} start`, 0, 86400, 0);
    const end = number(s.end, `scene ${n + 1} end`, 0, 86400, duration);
    if (end <= start) fail(`Scene ${n + 1}: end must be after start.`);
    return {
      index: n + 1,
      start,
      end,
      palette: name,
      ...palette,
      density: number(s.density, `scene ${n + 1} density`, 0, 12, palette.density),
      avoid: Array.isArray(s.avoid) ? s.avoid.map((w) => String(w).toLowerCase()) : [],
    };
  });
}

// The sound a change gets when no rule names one: a cut and a wipe have their own, otherwise the
// kind of movement decides, and failing that how much of the picture moved.
export function defaultClass(event) {
  if (event.type === 'cut') return 'transition_cut';
  if (event.type === 'transition') return 'transition_wipe';
  const byMotion = MOTION_CLASS[event.motion];
  if (byMotion) return byMotion;
  return event.size === 'small' ? 'pop_in' : 'slide_in';
}

// Where a cue's class came from. A plan that is mostly 'size' has not been looked at yet.
export function classSource(event, rule) {
  if (rule) return 'rule';
  if (event.type === 'cut' || event.type === 'transition') return 'motion';
  return MOTION_CLASS[event.motion] ? 'motion' : 'size';
}

export function matchRule(event, rules, scene) {
  let chosen = null;
  for (const rule of rules) {
    if (rule.scene !== undefined && rule.scene !== scene.index) continue;
    if (Array.isArray(rule.range) && (event.time < rule.range[0] || event.time > rule.range[1]))
      continue;
    if (rule.at !== undefined && Math.abs(event.time - rule.at) > (rule.near ?? 0.2)) continue;
    if (rule.motion && rule.motion !== event.motion) continue;
    if (rule.type && rule.type !== event.type) continue;
    if (rule.size && rule.size !== event.size) continue;
    chosen = rule;
  }
  return chosen;
}

// Where in the stereo picture the sound sits. Gently: an explainer is watched on laptop speakers
// and a hard pan reads as a mistake. A slide comes from the side it entered from.
export function panOf(event, name) {
  if (name === 'slide_in' && event.direction === 'right') return -SLIDE_PAN;
  if (name === 'slide_in' && event.direction === 'left') return SLIDE_PAN;
  const x = Number.isFinite(event.x) ? event.x : 0.5;
  return round2((x - 0.5) * PAN_SPREAD);
}

// A sound that is meant to last (a line drawing in, a slow fade) is fitted to how long the thing
// on screen actually took. The number is a speed, so one under 1 makes the sound longer.
export function stretchFor(spec, sound, event) {
  const wanted = Number(event.duration) || 0;
  if (wanted <= 0.1) return 1;
  // A library sound states how far it may be played off speed; a generated one has no opinion
  const rate = Array.isArray(sound.rate) && sound.rate.length === 2 ? sound.rate : null;
  const [lo, hi] = rate ?? [MIN_TEMPO, MAX_TEMPO];
  // fits is the length of moment it suits at rate 1. Outside that range it is the wrong sound to
  // reach for, not a sound to stretch further, so the rate is clamped and the class table decides.
  if (Array.isArray(sound.fits) && sound.fits.length === 2 && hi > 0) {
    return round3(clamp((sound.fits[0] * hi) / wanted, lo, hi));
  }
  if (!spec.sustain || !sound.duration) return 1;
  return round3(clamp(sound.duration / wanted, lo, hi));
}

// Where the sound should land. A wipe peaks as it finishes; a cut peaks on the cut itself.
export function landingTime(event, name) {
  if (name === 'transition_wipe' || name === 'transition_cut') {
    const wipe = Math.max(0, (Number(event.end) || event.time) - event.time);
    return round2(event.time + Math.min(TRANSITION_PEAK_MAX_SEC, wipe));
  }
  return round2(Math.max(0, event.time - LEAD_SEC));
}

const isTransition = (name) => name === 'transition_wipe' || name === 'transition_cut';

function checkAvoid(scene, name) {
  const words = scene.avoid ?? [];
  if (words.length === 0) return;
  const text = `${name} ${CLASSES[name]?.prompt ?? ''}`.toLowerCase();
  const hit = words.find((word) => word && text.includes(word));
  if (hit) {
    fail(
      `Scene ${scene.index} must avoid "${hit}", but its ${name} sound is described with it. ` +
        'Change the class for those events, or drop the word from avoid.'
    );
  }
}

// One cue per event, before any thinning
function makeCue(event, scene, kit, counters) {
  const rule = matchRule(event, scene.rules, scene);
  const name = rule?.class ?? defaultClass(event);
  if (name === SILENT_CLASS) return null;
  if (!CLASSES[name]) fail(`${name} is not a sound class (event at ${event.time} s).`);
  if ((scene.suppress ?? []).includes(name)) return null;
  checkAvoid(scene, name);
  const all = kit.sounds[name];
  if (!all || all.length === 0) fail(`The kit has no ${name} sound. Build the kit again.`);
  // A palette picks a softer or harder sound where the kit has one. Choosing beats filtering.
  const preferred = scene.prefer ? all.filter((s) => s.weight === scene.prefer) : [];
  // Only where the preference still leaves enough to round robin through; two sounds repeating is
  // worse than a sound a shade too bright.
  const list = preferred.length >= MIN_POOL ? preferred : all;
  // Round robin inside the class, so the same file never plays twice running
  const at = (counters.get(name) ?? seedOf(event.time)) % list.length;
  counters.set(name, at + 1);
  const sound = list[at];
  const spec = CLASSES[name];
  // A library levels its own sounds against each other, so our class gain would undo that
  const fromLibrary = kit.source === 'library';
  const gain =
    (fromLibrary ? 0 : spec.gain) + (scene.level ?? 0) + step(event.time, GAIN_STEPS, at);
  const stretch = stretchFor(spec, sound, event);
  return {
    kind: 'sfx',
    file: sound.file,
    start: landingTime(event, name),
    volume: round3(db(gain)),
    pan: panOf(event, name),
    pitch: isTransition(name) || fromLibrary ? 0 : step(event.time, PITCH_STEPS, at),
    stretch,
    // The library records where the sound meets the picture, so nothing re-measures it
    ...(Number.isFinite(sound.hit) ? { hit: round3(sound.hit / stretch) } : {}),
    ...(fromLibrary ? { match_peak: false } : {}),
    class: name,
    from: classSource(event, rule),
    scene: scene.index,
    salience: Number(event.salience) || 0,
    event_time: event.time,
    event_end: Number(event.end) || event.time,
  };
}

// A moment with five things in it is one moment. The strongest leads, a couple sit under it, the
// rest are not played at all. This is the difference between sound design and a drum machine.
export function thinClusters(cues) {
  const groups = [];
  for (const cue of cues) {
    const last = groups.at(-1);
    const joins =
      last &&
      !isTransition(cue.class) &&
      !isTransition(last[0].class) &&
      cue.start - last[0].start <= CLUSTER_SEC;
    if (joins) last.push(cue);
    else groups.push([cue]);
  }
  return groups.flatMap((group) => {
    if (group.length === 1) return group;
    const ranked = [...group].sort((a, b) => b.salience - a.salience);
    const lead = ranked[0];
    const followers = ranked.slice(1, 1 + MAX_FOLLOWERS).map((cue) => ({
      ...cue,
      volume: round3(cue.volume * db(-FOLLOWER_DUCK_DB)),
    }));
    return [lead, ...followers].sort((a, b) => a.start - b.start);
  });
}

// However busy the picture gets, the ear takes in only so much. Past the scene's limit the
// quietest changes in the window go unplayed.
export function capDensity(cues, scenes) {
  const kept = [];
  for (const cue of cues) {
    if (isTransition(cue.class)) {
      kept.push(cue);
      continue;
    }
    const scene = scenes.find((s) => s.index === cue.scene) ?? scenes[0];
    const window = kept.filter(
      (k) => !isTransition(k.class) && cue.start - k.start < DENSITY_WINDOW_SEC
    );
    if (window.length < scene.density) {
      kept.push(cue);
      continue;
    }
    const weakest = window.reduce((low, k) => (k.salience < low.salience ? k : low), window[0]);
    if (cue.salience > weakest.salience) {
      kept.splice(kept.indexOf(weakest), 1);
      kept.push(cue);
    }
  }
  return kept.sort((a, b) => a.start - b.start);
}

// A pop sitting on top of a whoosh is not heard as a pop, only as mud
export function dropNearTransitions(cues) {
  const spans = cues
    .filter((c) => isTransition(c.class))
    .map((c) => ({ from: c.event_time, to: Math.max(c.event_time, c.event_end) }));
  return cues.filter(
    (cue) =>
      isTransition(cue.class) ||
      !spans.some(
        (s) =>
          cue.event_time >= s.from - NEAR_TRANSITION_SEC &&
          cue.event_time <= s.to + NEAR_TRANSITION_SEC
      )
  );
}

// Locks the effects to the music's eighth notes where the music has a pulse and the move is small.
// This is what separates a sequence that feels scored from one that feels annotated. It only runs
// on a grid that beat_grid.mjs confirmed, so a bed with no pulse leaves every cue where it was.
export function snapToGrid(cues, grids) {
  if (!Array.isArray(grids) || grids.length === 0) return cues;
  const usable = grids.filter((g) => g && g.confirmed && Number(g.bpm) > 0);
  if (usable.length === 0) return cues;
  return cues
    .map((cue) => {
      const grid = usable.find(
        (g) => cue.start >= (g.start ?? 0) && cue.start < (g.end ?? Infinity)
      );
      if (!grid) return cue;
      const step = 60 / grid.bpm / 2;
      const from = Number(grid.offset_seconds) || 0;
      const landed = from + Math.round((cue.start - from) / step) * step;
      if (landed < 0 || Math.abs(landed - cue.start) > SNAP_SEC) return cue;
      return { ...cue, start: round2(landed), snapped: true };
    })
    .sort((a, b) => a.start - b.start);
}

export function cueReport(cues, events, duration) {
  const byClass = {};
  for (const cue of cues) byClass[cue.class] = (byClass[cue.class] ?? 0) + 1;
  let adjacent = 0;
  for (const [n, cue] of cues.entries()) {
    if (n > 0 && cues[n - 1].file === cue.file && cue.start - cues[n - 1].start < CLUSTER_SEC * 3) {
      adjacent++;
    }
  }
  const seconds = Math.max(1, Math.ceil(duration));
  const busy = new Set(cues.map((c) => Math.floor(c.start)));
  const from = {};
  for (const cue of cues) from[cue.from ?? 'motion'] = (from[cue.from ?? 'motion'] ?? 0) + 1;
  const perSecond = [...busy].map(
    (s) => cues.filter((c) => c.start >= s && c.start < s + 1).length
  );
  perSecond.sort((a, b) => a - b);
  return {
    events: events.length,
    cues: cues.length,
    by_class: byClass,
    by_source: from,
    adjacent_repeats: adjacent,
    snapped_to_music: cues.filter((c) => c.snapped).length,
    busiest_second: perSecond.at(-1) ?? 0,
    hits_per_second_p95: perSecond.length
      ? perSecond[Math.min(perSecond.length - 1, Math.floor(perSecond.length * 0.95))]
      : 0,
    silent_share_percent: Math.round(((seconds - busy.size) / seconds) * 100),
  };
}

export function buildCues({ events, plan, kit, duration, beats = null }) {
  if (!Array.isArray(events)) fail('No events. Run probe_video.mjs with --events first.');
  const rules = Array.isArray(plan.event_classes?.rules) ? plan.event_classes.rules : [];
  const scenes = readScenes(plan, duration).map((s) => ({ ...s, rules }));
  const counters = new Map();
  const ordered = [...events]
    .filter((e) => Number.isFinite(Number(e?.time)) && Number(e.time) >= 0)
    .sort((a, b) => a.time - b.time);
  const made = ordered
    .map((event) => makeCue(event, sceneAt(scenes, event.time), kit, counters))
    .filter(Boolean);
  const cues = snapToGrid(capDensity(thinClusters(dropNearTransitions(made)), scenes), beats);
  if (cues.length > MAX_CUES) {
    fail(`${cues.length} cues is more than the ${MAX_CUES} a mix takes. Lower the scene density.`);
  }
  return { cues, scenes, report: cueReport(cues, ordered, duration) };
}

function readJson(file, label) {
  if (!file || !existsSync(file)) fail(`The ${label} file does not exist.`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fail(`The ${label} file is not valid JSON.`);
  }
}

export function run(values) {
  const source = readJson(values.events, 'events');
  const events = Array.isArray(source) ? source : source.events;
  const plan = values.plan ? readJson(values.plan, 'plan') : {};
  const kit = readKit(path.resolve(values.kit ?? fail('Give --kit, the kit folder.')));
  const duration = number(values.duration, '--duration', 1, 86400);
  if (duration === undefined) fail('Give --duration, the length of the video in seconds.');
  let beats = null;
  if (values.beats) {
    const grid = readJson(values.beats, 'beats');
    beats = Array.isArray(grid) ? grid : (grid.grids ?? [grid]);
  }
  const built = buildCues({ events, plan, kit, duration, beats });
  if (values.out) {
    if (existsSync(values.out)) fail(`${values.out} already exists. Choose another name.`);
    writeFileSync(path.resolve(values.out), JSON.stringify(built.cues, null, 2));
  }
  return { ...built, out: values.out ? path.resolve(values.out) : null };
}

const OPTIONS = {
  events: { type: 'string' },
  plan: { type: 'string' },
  kit: { type: 'string' },
  duration: { type: 'string' },
  out: { type: 'string' },
  beats: { type: 'string' },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    const { cues, report: summary, out } = run(values);
    console.log(JSON.stringify({ out, cues: cues.length, report: summary }, null, 2));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
