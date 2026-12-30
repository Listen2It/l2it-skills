#!/usr/bin/env node
// Builds the sound kit: one small, dry sound per kind of thing that happens on screen, in three
// variants, made once and kept. Generating one sound per event gives 150 unrelated noises; a kit
// gives a vocabulary. Every generated sound uses credits, so keep a kit once it is made, or import a
// made library, which is free.
//
//   node sfx_kit.mjs --mode plan                          what to generate, as JSON
//   node sfx_kit.mjs --mode build --kit kit --raw kit/raw turns the downloads into the kit
//   node sfx_kit.mjs --mode palette --kit kit --palette sombre
//   node sfx_kit.mjs --mode import --from ../sfx-kit --kit kit    use a made library instead
//
// The generator always returns at least a second of audio with silence in front and a tail behind.
// Played a hundred times that tail turns into a wash, so every sound is trimmed, shaped and
// levelled here before it is ever used.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, probe, runFfmpeg } from './common.mjs';
import { findHit } from './sfx_hit.mjs';

export const KIT_VERSION = 1;
export const VARIANTS = 3;
const SAMPLE_RATE = 44100;
const KIT_PEAK_DB = -18;
const TAIL_FADE_SEC = 0.04;
const MAX_PROMPT_CHARS = 500;

// Said on every prompt. Without these the generator hands back a reverberant, slow-starting sound.
const ALWAYS =
  'starts immediately, no silence at the start, dry and close, no reverb, no room, ' +
  'one single sound, no music, no voice';

// seconds: what to ask the generator for (it has a minimum of one and defaults to ten).
// length: what the sound is cut to here. gain: how loud this kind sits against the others.
export const CLASSES = {
  pop_in: {
    seconds: 1,
    length: 0.22,
    band: 'bright',
    gain: 0,
    prompt: 'motion graphics UI pop, soft rounded blip, short upward pitch, light',
  },
  slide_in: {
    seconds: 2,
    length: 0.4,
    band: 'air',
    gain: -1,
    prompt: 'short air swish, cloth passing close, quick and smooth, no impact',
  },
  draw_on: {
    seconds: 3,
    length: 2.5,
    band: 'air',
    gain: -4,
    sustain: true,
    prompt: 'fine granular pencil texture drawing a line, steady and even, no scrape',
  },
  grow: {
    seconds: 2,
    length: 0.9,
    band: 'air',
    gain: -2,
    prompt: 'filtered noise rising in pitch, smooth swell, stops cleanly',
  },
  fade_in: {
    seconds: 2,
    length: 1.2,
    band: 'air',
    gain: -6,
    sustain: true,
    prompt: 'airy swell with no attack, soft and distant, rising gently',
  },
  text_type: {
    seconds: 1,
    length: 0.08,
    band: 'bright',
    gain: -4,
    prompt: 'single dry keyboard tick, tiny and clean',
  },
  count_tick: {
    seconds: 1,
    length: 0.06,
    band: 'bright',
    gain: -4,
    prompt: 'single dry mechanical tick, very short and clean',
  },
  emphasis: {
    seconds: 2,
    length: 0.7,
    band: 'bright',
    gain: 1,
    prompt: 'small soft bell, one note, short decay, warm',
  },
  impact: {
    seconds: 2,
    length: 0.5,
    band: 'low',
    gain: 3,
    prompt: 'low soft thud on a padded surface, deep but gentle, no crack',
  },
  exit: {
    seconds: 2,
    length: 0.35,
    band: 'air',
    gain: -2,
    prompt: 'short reverse air swish, darker than an entry, fading away',
  },
  camera_move: {
    seconds: 3,
    length: 1.5,
    band: 'air',
    gain: -6,
    sustain: true,
    prompt: 'low airy movement, slow passing air, no transient',
  },
  transition_wipe: {
    seconds: 2,
    length: 0.8,
    band: 'air',
    gain: 2,
    prompt: 'smooth air whoosh passing by, soft tail, no debris',
  },
  transition_cut: {
    seconds: 2,
    length: 0.45,
    band: 'air',
    gain: 2,
    prompt: 'short rising air riser ending in a soft landing, clean',
  },
};

// Silence. Never generated, never placed.
export const SILENT_CLASS = 'none';

// Each kind of change the detector can report, mapped to the sound it gets when nothing else says
// otherwise. One rule, in one place: cue_sheet.mjs reads it, it is not copied there.
export const MOTION_CLASS = {
  transition: 'transition_wipe',
  slide: 'slide_in',
  draw: 'draw_on',
  grow: 'grow',
  fade: 'fade_in',
  pop: 'pop_in',
  change: 'pop_in',
};

// A made library beats a generated one for this job: the sounds are cleaner, their sync points are
// recorded rather than guessed, and they are levelled against each other. SFX Kit
// (github.com/wyzowl/sfx-kit, CC0) is the one this maps from. Each class takes whole categories,
// narrowed by variant where a category holds both halves of a pair (a pop in and a pop out).
export const CLASS_SOURCES = {
  pop_in: [
    { category: 'pops', variant: { kind: ['in', 'bubble'] } },
    { category: 'appear-and-vanish' },
  ],
  slide_in: [
    { category: 'swishes-and-zips', variant: { kind: ['swish', 'zip-in'] } },
    { category: 'swipes' },
  ],
  draw_on: [{ category: 'writing-and-drawing' }],
  grow: [{ category: 'shape-changes' }, { category: 'bounce-spin-zoom' }],
  fade_in: [{ category: 'shimmers' }],
  text_type: [{ category: 'keyboard' }],
  count_tick: [{ category: 'data', variant: { item: ['tick', 'countup', 'progress'] } }],
  emphasis: [
    { category: 'tones' },
    { category: 'notifications', variant: { intensity: ['soft'] } },
  ],
  impact: [{ category: 'impacts' }],
  exit: [
    { category: 'reverse-whooshes' },
    { category: 'pops', variant: { kind: ['out'] } },
    { category: 'swishes-and-zips', variant: { kind: ['zip-out'] } },
  ],
  camera_move: [{ category: 'whooshes', variant: { speed: ['slow'] } }],
  transition_wipe: [{ category: 'whooshes' }],
  transition_cut: [{ category: 'risers-and-fallers', variant: { direction: ['rise'] } }],
};

// Categories carry their own word for how strong a sound is. Normalising it lets a palette pick a
// softer or harder sound instead of filtering one, which is always better than filtering.
const SOFT_WORDS = ['soft', 'light', 'subtle', 'small', 'minimal', 'warm', 'airy', 'slow'];
const HARD_WORDS = [
  'hard',
  'strong',
  'firm',
  'heavy',
  'big',
  'massive',
  'bright',
  'bold',
  'clear',
  'sparkle',
  'fast',
];

export function weightOf(variant) {
  const values = Object.values(variant ?? {}).map((v) => String(v).toLowerCase());
  if (values.some((v) => HARD_WORDS.includes(v))) return 'hard';
  if (values.some((v) => SOFT_WORDS.includes(v))) return 'soft';
  return 'medium';
}

const matchesVariant = (sound, want) =>
  !want ||
  Object.entries(want).every(([key, values]) => values.includes(String(sound.variant?.[key])));

const BANDS = {
  bright: 'highpass=f=200',
  air: 'highpass=f=120',
  low: 'lowpass=f=400',
};

// A palette is the same kit heard in a different light: a little darker or brighter, a little
// louder or quieter, and busier or sparser. Deriving beats generating a second kit, which would
// cost another forty calls and would not match the first.
export const PALETTES = {
  neutral: { level: 0, density: 3, suppress: [], filter: null, semitones: 0, prefer: null },
  paper: {
    level: -2,
    density: 2,
    suppress: [],
    filter: 'lowpass=f=3200',
    semitones: -1,
    prefer: 'soft',
  },
  clean: {
    level: 0,
    density: 3,
    suppress: [],
    filter: 'treble=g=3:f=4000',
    semitones: 1,
    prefer: 'medium',
  },
  warm: {
    level: -1,
    density: 2,
    suppress: ['count_tick'],
    filter: 'lowpass=f=6000',
    semitones: 0,
    prefer: 'soft',
  },
  tense: {
    level: 0,
    density: 3,
    suppress: ['emphasis'],
    filter: null,
    semitones: 0,
    tail: 0.8,
    prefer: 'hard',
  },
  sombre: {
    level: -4,
    density: 1,
    suppress: ['pop_in', 'emphasis'],
    filter: 'lowpass=f=3200',
    semitones: -1,
    prefer: 'soft',
  },
  playful: {
    level: 1,
    density: 4,
    suppress: ['impact'],
    filter: 'treble=g=3:f=4000',
    semitones: 1,
    prefer: 'hard',
  },
};

const variantWord = ['', ', slightly brighter', ', slightly softer'];

export function promptFor(name, variant) {
  const spec = CLASSES[name] ?? fail(`${name} is not a sound class.`);
  const text = `${spec.prompt}${variantWord[variant] ?? ''}, ${ALWAYS}`;
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
}

export const soundId = (name, variant) => `${name}_${variant + 1}`;

// What to ask generate_sound_effect for. Every sound is free, so the whole kit is one pass.
export function kitPlan() {
  return Object.keys(CLASSES).flatMap((name) =>
    Array.from({ length: VARIANTS }, (_, variant) => ({
      id: soundId(name, variant),
      class: name,
      variant: variant + 1,
      seconds: CLASSES[name].seconds,
      prompt: promptFor(name, variant),
    }))
  );
}

// Pitch without a resampler plugin: play it faster, then put the speed back. Keeps to filters
// that are in ffmpeg 4.4, which is what the desktop sandbox has.
export function pitchFilters(semitones) {
  if (!semitones) return [];
  const ratio = 2 ** (semitones / 12);
  return [
    `asetrate=${Math.round(SAMPLE_RATE * ratio)}`,
    `aresample=${SAMPLE_RATE}`,
    `atempo=${(1 / ratio).toFixed(6)}`,
  ];
}

export function shapeFilters(spec, { filter = null, semitones = 0, tail = 1 } = {}) {
  const length = Math.max(0.03, spec.length * tail);
  const fade = Math.min(TAIL_FADE_SEC, length / 2);
  return [
    'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.01:detection=peak',
    BANDS[spec.band],
    ...(filter ? [filter] : []),
    ...pitchFilters(semitones),
    `atrim=duration=${length.toFixed(3)}`,
    'asetpts=PTS-STARTPTS',
    `afade=t=out:st=${(length - fade).toFixed(3)}:d=${fade.toFixed(3)}`,
    `aresample=${SAMPLE_RATE}`,
  ];
}

async function peakDb(file) {
  const stderr = await runFfmpeg(['-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], {
    loglevel: 'info',
  });
  const match = /max_volume: (-?[0-9.]+) dB/.exec(stderr);
  return match ? Number(match[1]) : null;
}

// Every sound leaves at the same peak, so a cue's volume means the same thing whichever it plays.
async function levelTo(source, out, targetDb) {
  const peak = await peakDb(source);
  const gain = peak === null ? 0 : targetDb - peak;
  await runFfmpeg(['-i', source, '-vn', '-ac', '1', '-af', `volume=${gain.toFixed(2)}dB`, out]);
}

function findRaw(folder, id) {
  const names = readdirSync(folder).filter((n) => path.parse(n).name === id);
  if (names.length === 0) return null;
  return path.join(folder, names[0]);
}

async function makeSound({ spec, source, out, work, shape }) {
  const shaped = path.join(work, `${path.parse(out).name}-shaped.wav`);
  await runFfmpeg([
    '-i',
    source,
    '-vn',
    '-ac',
    '1',
    '-af',
    shapeFilters(spec, shape).join(','),
    shaped,
  ]);
  const info = probe(shaped, 'shaped sound');
  if (!info.hasAudio || !info.duration) fail(`${source} came out silent after trimming.`);
  await levelTo(shaped, out, KIT_PEAK_DB);
  return {
    file: out,
    duration: Number(info.duration.toFixed(3)),
    hit: Number((await findHit(out)).toFixed(3)),
  };
}

function prepareFolder(folder) {
  mkdirSync(folder, { recursive: true });
  const work = path.join(folder, '.work');
  mkdirSync(work, { recursive: true });
  return work;
}

// Turns the downloaded files into the kit. A missing sound is named, never silently skipped.
export async function buildKit({ kit, raw }) {
  if (!existsSync(raw) || !statSync(raw).isDirectory()) fail('The raw folder does not exist.');
  const work = prepareFolder(kit);
  const sounds = {};
  const missing = [];
  for (const name of Object.keys(CLASSES)) {
    const made = [];
    for (let variant = 0; variant < VARIANTS; variant++) {
      const id = soundId(name, variant);
      const source = findRaw(raw, id);
      if (!source) {
        missing.push(id);
        continue;
      }
      const out = path.join(kit, `${id}.wav`);
      if (existsSync(out)) fail(`${out} already exists. Build the kit in an empty folder.`);
      made.push(await makeSound({ spec: CLASSES[name], source, out, work }));
    }
    if (made.length === 0) missing.push(`${name} (no variants at all)`);
    else sounds[name] = made;
  }
  const file = path.join(kit, 'kit.json');
  writeFileSync(
    file,
    JSON.stringify({ version: KIT_VERSION, palette: 'neutral', sounds }, null, 2)
  );
  return { kit: file, classes: Object.keys(sounds).length, sounds: countSounds(sounds), missing };
}

const countSounds = (sounds) => Object.values(sounds).reduce((sum, list) => sum + list.length, 0);

// The same kit in the light of one scene: darker, brighter, tighter. Derived from the built kit,
// never generated again, so a palette always matches the kit it came from.
export async function buildPalette({ kit, palette }) {
  const spec = PALETTES[palette] ?? fail(`${palette} is not a palette.`);
  const base = readKit(kit);
  const out = path.join(kit, palette);
  const work = prepareFolder(out);
  const sounds = {};
  for (const [name, list] of Object.entries(base.sounds)) {
    sounds[name] = [];
    for (const [n, sound] of list.entries()) {
      const file = path.join(out, `${soundId(name, n)}.wav`);
      if (existsSync(file))
        fail(`${file} already exists. Derive the palette into an empty folder.`);
      sounds[name].push(
        await makeSound({
          spec: CLASSES[name],
          source: sound.file,
          out: file,
          work,
          shape: { filter: spec.filter, semitones: spec.semitones, tail: spec.tail ?? 1 },
        })
      );
    }
  }
  const file = path.join(out, 'kit.json');
  writeFileSync(file, JSON.stringify({ version: KIT_VERSION, palette, sounds }, null, 2));
  return { kit: file, palette, sounds: countSounds(sounds) };
}

// Reads a made library's catalogue and writes our kit.json against it. Nothing is copied and no
// ffmpeg runs: the WAVs are used where they lie, with their own sync points, levels and rate
// limits, so none of the kit's care is thrown away.
export function importKit({ from, kit }) {
  const catalogue = path.join(from, 'sounds.json');
  if (!existsSync(catalogue)) {
    fail(`No sounds.json in ${from}. Point --from at a checkout of github.com/wyzowl/sfx-kit.`);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(catalogue, 'utf8'));
  } catch {
    return fail('sounds.json is not valid JSON.');
  }
  if (!Array.isArray(data.sounds)) fail('sounds.json has no sounds.');
  const byCategory = new Map();
  for (const sound of data.sounds) {
    byCategory.set(sound.category, [...(byCategory.get(sound.category) ?? []), sound]);
  }
  const sounds = {};
  const empty = [];
  for (const [name, wanted] of Object.entries(CLASS_SOURCES)) {
    const picked = wanted.flatMap((source) =>
      (byCategory.get(source.category) ?? []).filter((sound) =>
        matchesVariant(sound, source.variant)
      )
    );
    if (picked.length === 0) {
      empty.push(name);
      continue;
    }
    sounds[name] = picked.map((sound) => ({
      id: sound.id,
      file: path.resolve(from, sound.file),
      duration: sound.duration,
      // The library records where the sound meets the picture, so nothing has to guess it
      hit: sound.sync?.at ?? 0,
      weight: weightOf(sound.variant),
      fits: Array.isArray(sound.fits_seconds) ? sound.fits_seconds : null,
      rate: Array.isArray(sound.adapt?.rate) ? sound.adapt.rate : [1, 1],
      lufs: sound.level?.lufs ?? null,
      under_voiceover_db: sound.under_voiceover_db ?? null,
    }));
  }
  mkdirSync(kit, { recursive: true });
  const file = path.join(kit, 'kit.json');
  if (existsSync(file)) fail(`${file} already exists. Import into an empty folder.`);
  writeFileSync(
    file,
    JSON.stringify(
      {
        version: KIT_VERSION,
        palette: 'neutral',
        // Levelled and timed by the library, so the mixer must not flatten it
        source: 'library',
        library: {
          name: data.name ?? null,
          version: data.version ?? null,
          license: data.license ?? null,
          homepage: data.homepage ?? null,
        },
        sounds,
      },
      null,
      2
    )
  );
  return {
    kit: file,
    source: data.name ?? 'library',
    license: data.license ?? null,
    classes: Object.keys(sounds).length,
    sounds: countSounds(sounds),
    no_sounds_for: empty,
  };
}

export function readKit(folder) {
  const file = folder.endsWith('.json') ? folder : path.join(folder, 'kit.json');
  if (!existsSync(file)) fail(`No kit.json in ${folder}. Build the kit first.`);
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fail('kit.json is not valid JSON.');
  }
  if (!data || typeof data.sounds !== 'object') fail('kit.json has no sounds.');
  return data;
}

const OPTIONS = {
  mode: { type: 'string' },
  kit: { type: 'string' },
  raw: { type: 'string' },
  palette: { type: 'string' },
  from: { type: 'string' },
};

export async function run(values) {
  const mode = values.mode ?? 'plan';
  if (mode === 'plan') return kitPlan();
  if (mode === 'build') {
    if (!values.kit || !values.raw) fail('Give --kit and --raw.');
    return buildKit({ kit: path.resolve(values.kit), raw: path.resolve(values.raw) });
  }
  if (mode === 'import') {
    if (!values.from || !values.kit) fail('Give --from and --kit.');
    return importKit({ from: path.resolve(values.from), kit: path.resolve(values.kit) });
  }
  if (mode === 'palette') {
    if (!values.kit || !values.palette) fail('Give --kit and --palette.');
    return buildPalette({ kit: path.resolve(values.kit), palette: values.palette });
  }
  return fail('--mode must be plan, build, import or palette.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(await run(values), null, 2));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
