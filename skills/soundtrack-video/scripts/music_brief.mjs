#!/usr/bin/env node
// Writes the music brief for each part of a video. A text-to-music model answers five questions
// whether you ask them or not — genre, mood, instrumentation, tempo and production — and every one
// left open it answers with the most average choice. So all five are stated here, in the plain
// caption language these models are trained on rather than in prose.
//
//   node music_brief.mjs --parts parts.json --plan plan.json
//
// parts.json is what scene_split.mjs prints; plan.json supplies each part's palette. The tempo
// comes from how busy the part is, which the split already measured.

import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail } from './common.mjs';
import { PALETTES } from './sfx_kit.mjs';

// generate_music takes at most this long in one piece; a longer part has to loop
export const MAX_MUSIC_SECONDS = 240;
export const MAX_PROMPT_CHARS = 500;
const MIN_BPM = 50;
const MAX_BPM = 140;
// How much faster a busy part wants to be, per event a second, where the palette allows it. A
// still piece stays still: a sombre close does not speed up because things are moving on screen.
const DEFAULT_SWAY = 8;

// Words taken from the tag sets music taggers are trained on (MTG-Jamendo's mood, genre and
// instrument tags), trimmed to what suits scoring an explainer. A closed list, like the sound
// classes: inventing adjectives is what gets you an average track.
export const MOODS = [
  'calm',
  'reflective',
  'melancholic',
  'hopeful',
  'uplifting',
  'warm',
  'dark',
  'tense',
  'dramatic',
  'epic',
  'sad',
  'serious',
  'curious',
  'playful',
  'energetic',
  'relaxing',
  'mysterious',
  'inspiring',
];

export const GENRES = [
  'cinematic underscore',
  'ambient',
  'minimal piano',
  'orchestral',
  'documentary score',
  'corporate background',
  'electronic ambient',
  'acoustic folk',
  'lo-fi',
  'neoclassical',
];

export const INSTRUMENTS = [
  'piano',
  'strings',
  'cello',
  'violin',
  'synth pad',
  'analog synth',
  'acoustic guitar',
  'marimba',
  'glockenspiel',
  'felt piano',
  'double bass',
  'soft drums',
  'brushed drums',
  'woodwind',
  'choir pad',
  'arpeggiated synth',
];

// The five axes per palette. Tempo is worked out from the part, not fixed here.
export const BRIEFS = {
  neutral: {
    genre: 'cinematic underscore',
    moods: ['calm', 'curious'],
    instruments: ['piano', 'synth pad'],
    rhythm: 'steady, light percussion',
    bpm: 90,
    sway: 8,
    production: 'modern, clean production',
  },
  paper: {
    genre: 'documentary score',
    moods: ['reflective', 'serious'],
    instruments: ['felt piano', 'strings'],
    rhythm: 'sparse, no drums',
    bpm: 72,
    sway: 6,
    production: 'warm, close, lightly recorded',
  },
  clean: {
    genre: 'corporate background',
    moods: ['curious', 'uplifting'],
    instruments: ['marimba', 'synth pad', 'soft drums'],
    rhythm: 'even pulse, light percussion',
    bpm: 100,
    sway: 10,
    production: 'modern, clean production',
  },
  warm: {
    genre: 'acoustic folk',
    moods: ['warm', 'hopeful'],
    instruments: ['acoustic guitar', 'felt piano', 'brushed drums'],
    rhythm: 'gentle, unhurried',
    bpm: 84,
    sway: 6,
    production: 'intimate, natural room',
  },
  tense: {
    genre: 'cinematic underscore',
    moods: ['tense', 'dark'],
    instruments: ['double bass', 'strings', 'analog synth'],
    rhythm: 'low pulse, building',
    bpm: 104,
    sway: 8,
    production: 'wide, modern, restrained',
  },
  sombre: {
    genre: 'neoclassical',
    moods: ['melancholic', 'serious'],
    instruments: ['cello', 'felt piano'],
    rhythm: 'very slow, almost still, no drums',
    bpm: 60,
    sway: 2,
    production: 'sparse, close, unhurried',
  },
  playful: {
    genre: 'corporate background',
    moods: ['playful', 'energetic'],
    instruments: ['marimba', 'glockenspiel', 'soft drums'],
    rhythm: 'bouncy, light percussion',
    bpm: 118,
    sway: 12,
    production: 'bright, modern production',
  },
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
// Even numbers only: a round tempo is easier for the model to hold and for us to divide
const toEven = (n) => Math.round(n / 2) * 2;

// A busy part wants a faster bed than a still one. The split already counted the events.
export function bpmFor(brief, eventsPerSecond = 0) {
  const density = Number(eventsPerSecond) || 0;
  const sway = brief.sway ?? DEFAULT_SWAY;
  return clamp(toEven(brief.bpm + density * sway), MIN_BPM, MAX_BPM);
}

// Caption language, not prose: the words these models were trained on, in the order their own
// guides give. Everything that could be left open is closed.
export function briefText(brief, bpm) {
  const text = [
    brief.genre,
    brief.moods.join(' and '),
    brief.instruments.join(', '),
    `${bpm} BPM`,
    brief.rhythm,
    brief.production,
    'instrumental, no vocals',
  ].join(', ');
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
}

export function briefFor(part, palette = 'neutral') {
  const brief = BRIEFS[palette] ?? fail(`${palette} is not a palette.`);
  const seconds = Math.max(5, Math.round(Number(part.seconds) || 0));
  const density = seconds > 0 ? (Number(part.events) || 0) / seconds : 0;
  const bpm = bpmFor(brief, density);
  const warnings = [];
  if (seconds > MAX_MUSIC_SECONDS) {
    warnings.push(
      `Part ${part.part} is ${seconds} s, over the ${MAX_MUSIC_SECONDS} s one piece can be. ` +
        'Split it into two cues rather than letting a shorter piece loop under it.'
    );
  }
  return {
    part: part.part,
    start: part.start,
    end: part.end,
    palette,
    prompt: briefText(brief, bpm),
    seconds: Math.min(MAX_MUSIC_SECONDS, seconds),
    bpm,
    axes: { ...brief, bpm },
    warnings,
  };
}

export function buildBriefs(parts, scenes = []) {
  if (!Array.isArray(parts) || parts.length === 0) fail('No parts. Run scene_split.mjs first.');
  return parts.map((part, n) => {
    const scene = scenes[n] ?? scenes.find((s) => s.start <= part.start && s.end > part.start);
    const palette = scene?.palette ?? 'neutral';
    if (!PALETTES[palette]) fail(`Part ${n + 1}: ${palette} is not a palette.`);
    return briefFor(part, palette);
  });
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
  const source = readJson(values.parts, 'parts');
  const parts = Array.isArray(source) ? source : source.parts;
  const plan = values.plan ? readJson(values.plan, 'plan') : {};
  const briefs = buildBriefs(parts, Array.isArray(plan.scenes) ? plan.scenes : []);
  return {
    cues: briefs,
    warnings: briefs.flatMap((b) => b.warnings),
    total_seconds: briefs.reduce((sum, b) => sum + b.seconds, 0),
  };
}

const OPTIONS = { parts: { type: 'string' }, plan: { type: 'string' } };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: OPTIONS, strict: true });
    console.log(JSON.stringify(run(values), null, 2));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
