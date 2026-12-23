// Finds small things that appear on screen, such as an icon popping in, a label sliding in or a
// bubble opening. The whole frame barely changes when one of those happens, so the usual scene
// score misses them. Here the picture is split into small cells, and an event is a cell that starts
// to change after it was still. Several cells starting together are one event.
//
// Each event also carries its shape: where it is, how big its box is, how far it travelled and how
// long it took. That is what lets a sound be chosen for what moved, not only for how much moved.

import { spawn } from 'node:child_process';
import { findTool } from './check_setup.mjs';

export const FPS = 20;
export const WIDTH = 192;
export const HEIGHT = 108;
export const CELL = 6;
export const MIN_CELLS = 12;
const LAG_FRAMES = 3;
const HOLD_FRAMES = 8;
const CELL_CHANGE = 0.05;
const CLUSTER_SEC = 0.25;
const MAX_CLUSTER_SEC = 0.6;
export const CELLS = (WIDTH / CELL) * (HEIGHT / CELL);
export const COLS = WIDTH / CELL;
export const ROWS = HEIGHT / CELL;
const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;

// A run of touching changes this long is one slow animation, not a string of pop-ups
const DRAW_GAP_SEC = 0.3;
const DRAW_MIN_SEC = 0.6;
// A change over this share of the picture is a whole new screen
const TRANSITION_CELL_SHARE = 0.6;
// Centre movement under this is the thing settling, not travelling
const DRIFT_CELLS = 4;
const FADE_PEAK = 0.12;

const round2 = (n) => Number(n.toFixed(2));

// How big a change is, from the share of the picture that started to move
export function sizeFromCells(cells) {
  if (cells >= CELLS * 0.17) return 'large';
  return cells >= CELLS * 0.05 ? 'medium' : 'small';
}

// Feed it grey frames one at a time. It says how many cells just started to change, where their
// middle is and what box they cover, all in cells.
export class ChangeDetector {
  constructor({ width = WIDTH, height = HEIGHT, cell = CELL, change = CELL_CHANGE } = {}) {
    this.width = width;
    this.cell = cell;
    this.change = change;
    this.cols = width / cell;
    this.rows = height / cell;
    this.history = [];
    this.lastActive = new Array(this.cols * this.rows).fill(-Infinity);
    this.n = 0;
  }

  push(frame) {
    const index = this.n++;
    this.history.push(frame);
    if (this.history.length > LAG_FRAMES + 1) this.history.shift();
    if (this.history.length <= LAG_FRAMES) return null;
    const [before, now] = [this.history[0], frame];
    let started = 0;
    let peak = 0;
    let sumX = 0;
    let sumY = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let cy = 0; cy < this.rows; cy++) {
      for (let cx = 0; cx < this.cols; cx++) {
        let sum = 0;
        for (let y = 0; y < this.cell; y++) {
          const row = (cy * this.cell + y) * this.width + cx * this.cell;
          for (let x = 0; x < this.cell; x++) sum += Math.abs(now[row + x] - before[row + x]);
        }
        const diff = sum / (this.cell * this.cell) / 255;
        const c = cy * this.cols + cx;
        if (diff > this.change) {
          // A cell that was still for a moment and now moves is something new
          if (index - this.lastActive[c] > HOLD_FRAMES) {
            started++;
            peak = Math.max(peak, diff);
            sumX += cx;
            sumY += cy;
            x0 = Math.min(x0, cx);
            x1 = Math.max(x1, cx);
            y0 = Math.min(y0, cy);
            y1 = Math.max(y1, cy);
          }
          this.lastActive[c] = index;
        }
      }
    }
    if (started === 0) return null;
    return {
      frame: index,
      cells: started,
      peak,
      cx: sumX / started,
      cy: sumY / started,
      x0,
      y0,
      x1,
      y1,
    };
  }
}

const box = (o) => ({
  x0: Number.isFinite(o?.x0) ? o.x0 : 0,
  y0: Number.isFinite(o?.y0) ? o.y0 : 0,
  x1: Number.isFinite(o?.x1) ? o.x1 : 0,
  y1: Number.isFinite(o?.y1) ? o.y1 : 0,
});

function growBox(event, o) {
  const b = box(o);
  event.x0 = Math.min(event.x0, b.x0);
  event.y0 = Math.min(event.y0, b.y0);
  event.x1 = Math.max(event.x1, b.x1);
  event.y1 = Math.max(event.y1, b.y1);
}

// Onsets that are close in time are one event, but a long run of them (a map drawing in) is split,
// so one slow animation does not swallow the next thing that appears. The first centre and the
// last centre are both kept, because the distance between them is what tells a slide from a pop.
export function clusterOnsets(onsets, gap = CLUSTER_SEC) {
  const events = [];
  for (const o of onsets) {
    const last = events.at(-1);
    if (last && o.time - last.end <= gap && o.time - last.time <= MAX_CLUSTER_SEC) {
      last.end = o.time;
      last.cells += o.cells;
      last.peak = Math.max(last.peak, o.peak);
      growBox(last, o);
      if (Number.isFinite(o.cx)) {
        last.cx1 = o.cx;
        last.cy1 = o.cy;
      }
      continue;
    }
    const b = box(o);
    events.push({
      time: o.time,
      end: o.time,
      cells: o.cells,
      peak: o.peak,
      cx0: Number.isFinite(o.cx) ? o.cx : 0,
      cy0: Number.isFinite(o.cy) ? o.cy : 0,
      cx1: Number.isFinite(o.cx) ? o.cx : 0,
      cy1: Number.isFinite(o.cy) ? o.cy : 0,
      ox0: b.x0,
      oy0: b.y0,
      ox1: b.x1,
      oy1: b.y1,
      ...b,
    });
  }
  return events;
}

const touching = (a, b) =>
  a.x0 <= b.x1 + 1 && b.x0 <= a.x1 + 1 && a.y0 <= b.y1 + 1 && b.y0 <= a.y1 + 1;

function joinRun(run) {
  const first = run[0];
  const joined = { ...first, end: run.at(-1).end };
  for (const e of run.slice(1)) {
    joined.cells += e.cells;
    joined.peak = Math.max(joined.peak, e.peak);
    growBox(joined, e);
    joined.cx1 = e.cx1;
    joined.cy1 = e.cy1;
  }
  return joined;
}

// Clustering caps an event at MAX_CLUSTER_SEC so a slow animation does not swallow the pop after
// it. That also chops a map drawing in into pieces. A run of events that touch in time and in
// place, and together last long enough, is one drawing: joined back here, and nothing else is.
export function mergeDraws(events) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length === 0) return;
    const span = run.at(-1).end - run[0].time;
    if (run.length > 1 && span >= DRAW_MIN_SEC) out.push(joinRun(run));
    else out.push(...run);
    run = [];
  };
  for (const e of events) {
    const last = run.at(-1);
    if (last && e.time - last.end <= DRAW_GAP_SEC && touching(last, e)) run.push(e);
    else {
      flush();
      run = [e];
    }
  }
  flush();
  return out;
}

// Which way the middle of the change travelled while it happened
export function directionOf(event) {
  const dx = (event.cx1 ?? 0) - (event.cx0 ?? 0);
  const dy = (event.cy1 ?? 0) - (event.cy0 ?? 0);
  if (Math.hypot(dx, dy) <= DRIFT_CELLS) return 'none';
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}

// What kind of movement this was, from how long it took, how far it travelled and how its box
// grew. First match wins. This is the floor a sound is chosen from when nothing labelled it.
export function motionOf(event, cells = CELLS) {
  const duration = event.end - event.time;
  const drift = Math.hypot(
    (event.cx1 ?? 0) - (event.cx0 ?? 0),
    (event.cy1 ?? 0) - (event.cy0 ?? 0)
  );
  const growX = event.x1 - event.x0 - (event.ox1 - event.ox0);
  const growY = event.y1 - event.y0 - (event.oy1 - event.oy0);
  if (event.cells >= cells * TRANSITION_CELL_SHARE) return 'transition';
  if (drift > DRIFT_CELLS && duration >= 0.2 && duration <= 0.8) return 'slide';
  if (duration >= DRAW_MIN_SEC && Math.max(growX, growY) >= 2 * Math.max(1, Math.min(growX, growY)))
    return 'draw';
  if (duration >= 0.3 && duration <= 1.2 && growX > 0 && growY > 0) return 'grow';
  if (event.peak < FADE_PEAK && duration >= 0.4) return 'fade';
  if (duration <= 0.25) return 'pop';
  return 'change';
}

export function describeEvent(event) {
  const duration = event.end - event.time;
  return {
    time: round2(event.time),
    end: round2(event.end),
    cells: event.cells,
    size: sizeFromCells(event.cells),
    motion: motionOf(event),
    direction: directionOf(event),
    duration: round2(duration),
    x: round2(((event.cx0 ?? 0) + 0.5) / COLS),
    y: round2(((event.cy0 ?? 0) + 0.5) / ROWS),
    w: round2((event.x1 - event.x0 + 1) / COLS),
    h: round2((event.y1 - event.y0 + 1) / ROWS),
    drift: round2(
      Math.hypot((event.cx1 ?? 0) - (event.cx0 ?? 0), (event.cy1 ?? 0) - (event.cy0 ?? 0))
    ),
    salience: Number(((event.peak ?? 0) * (event.cells / CELLS)).toFixed(3)),
  };
}

export function findLocalEvents(videoPath, { minCells = MIN_CELLS } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', videoPath, '-an'];
    args.push('-vf', `fps=${FPS},scale=${WIDTH}:${HEIGHT},format=gray`, '-f', 'rawvideo', '-');
    const child = spawn(findTool('ffmpeg'), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: FFMPEG_TIMEOUT_MS,
    });
    const detector = new ChangeDetector();
    const frameSize = WIDTH * HEIGHT;
    const onsets = [];
    let pending = Buffer.alloc(0);
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdout.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= frameSize) {
        const hit = detector.push(Uint8Array.from(pending.subarray(0, frameSize)));
        pending = pending.subarray(frameSize);
        if (hit) onsets.push({ ...hit, time: hit.frame / FPS });
      }
    });
    child.on('error', (err) =>
      reject(
        new Error(
          err.code === 'ENOENT' ? 'ffmpeg was not found. Install it and try again.' : err.message
        )
      )
    );
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg failed: ${stderr.trim().slice(-500)}`));
      const events = clusterOnsets(onsets).filter((e) => e.cells >= minCells);
      return resolve(mergeDraws(events).map(describeEvent));
    });
  });
}
