// Fits spoken lines into their scene slots. Same rules as the soundtrack research engine
// (engine/scripts/s22_narr_place.py): never cut approved text, speed up a little, use the gap
// after the slot, start earlier, and otherwise flag how much time is missing.

export const MAX_TEMPO = 1.07;
export const MIN_GAP_SEC = 0.4;
const END_MARGIN_SEC = 0.2;
const MAX_LEAD_SEC = 1;
export const GUARD_SEC = 0.3;
const MAX_SHIFT_SEC = 1.5;
const STEP_SEC = 0.1;

const round = (n, places = 2) => Number(n.toFixed(places));

// lines: [{ start, end, duration }] in time order, duration = length of the voice file in seconds.
// Returns one entry per line: { start, tempo, length, status, short_by } (short_by only when it does not fit).
export function fitLines(lines, videoDuration, opts = {}) {
  if (opts.blocked?.length) return fitAroundSpeech(lines, videoDuration, opts);
  const maxTempo = opts.maxTempo ?? MAX_TEMPO;
  const minGap = opts.minGap ?? MIN_GAP_SEC;
  const placed = [];
  let prevEnd = 0;
  lines.forEach((line, i) => {
    const next = i + 1 < lines.length ? lines[i + 1].start : videoDuration - END_MARGIN_SEC;
    const window = line.end - line.start;
    const roomAfter = Math.max(window, next - minGap - line.start);
    const roomBefore = Math.max(0, line.start - prevEnd - minGap);
    let tempo = 1;
    let start = line.start;
    let status = 'fits';
    let shortBy;
    if (line.duration > window) {
      if (line.duration <= window * maxTempo) {
        tempo = line.duration / window;
        status = 'sped up';
      } else if (line.duration <= roomAfter) {
        status = 'uses gap after';
      } else if (line.duration <= roomAfter + Math.min(roomBefore, MAX_LEAD_SEC)) {
        start = line.start - (line.duration - roomAfter);
        status = 'starts earlier';
      } else {
        tempo = Math.min(maxTempo, line.duration / roomAfter);
        shortBy = line.duration / tempo - roomAfter;
        status = 'too long';
      }
    }
    const length = line.duration / tempo;
    prevEnd = start + length;
    placed.push({
      start: round(start, 3),
      tempo: round(tempo, 4),
      length: round(length, 3),
      status,
      ...(shortBy === undefined ? {} : { short_by: round(shortBy) }),
    });
  });
  return placed;
}

// Same idea with fixed speech (dialogue) in the way. A line may never touch a blocked span, which is
// the speech plus a guard each side. It tries, in order: its own slot, a little faster, an earlier
// start, a move of up to 1.5 s either way into a free gap, and otherwise it says what collides.
function fitAroundSpeech(lines, videoDuration, opts) {
  const maxTempo = opts.maxTempo ?? MAX_TEMPO;
  const minGap = opts.minGap ?? MIN_GAP_SEC;
  const guard = opts.guard ?? GUARD_SEC;
  const blocked = opts.blocked
    .map((b) => ({ start: b.start - guard, end: b.end + guard, speech: b }))
    .sort((a, b) => a.start - b.start);
  const placed = [];
  let prevEnd = 0;
  lines.forEach((line, i) => {
    const next =
      i + 1 < lines.length ? lines[i + 1].start - minGap : videoDuration - END_MARGIN_SEC;
    const lowest = i === 0 ? 0 : prevEnd + minGap;
    const window = line.end - line.start;
    // Free time from t until the next blocked span, the next line or the end of the video.
    const room = (t) => {
      let limit = next;
      for (const b of blocked) {
        if (b.end <= t) continue;
        if (b.start <= t) return 0;
        limit = Math.min(limit, b.start);
        break;
      }
      return limit - t;
    };
    const attempt = (start, tempo, status) => ({ start, tempo, status });
    const options = [];
    const own = room(line.start);
    if (line.duration <= window && line.duration <= own)
      options.push(attempt(line.start, 1, 'fits'));
    else if (line.duration <= window * maxTempo && window <= own)
      options.push(attempt(line.start, line.duration / window, 'sped up'));
    else if (line.duration <= own) options.push(attempt(line.start, 1, 'uses gap after'));
    else if (line.duration / maxTempo <= own)
      options.push(attempt(line.start, line.duration / own, 'sped up'));
    let chosen = options[0];
    for (let d = STEP_SEC; !chosen && d <= MAX_LEAD_SEC + 1e-9; d += STEP_SEC) {
      const start = line.start - d;
      if (start >= lowest && line.duration <= room(start))
        chosen = attempt(start, 1, 'starts earlier');
    }
    for (let d = STEP_SEC; !chosen && d <= MAX_SHIFT_SEC + 1e-9; d += STEP_SEC) {
      for (const start of [line.start + d, line.start - d]) {
        if (!chosen && start >= lowest && line.duration <= room(start))
          chosen = attempt(start, 1, 'moved');
      }
    }
    let shortBy;
    let collides;
    if (!chosen) {
      const tempo = maxTempo;
      const length = line.duration / tempo;
      shortBy = Math.max(0, length - own);
      collides = blocked
        .filter((b) => b.start < line.start + length && b.end > line.start)
        .map((b) => ({ start: round(b.speech.start), end: round(b.speech.end) }));
      chosen = attempt(line.start, tempo, 'too long');
    }
    const length = line.duration / chosen.tempo;
    prevEnd = chosen.start + length;
    placed.push({
      start: round(chosen.start, 3),
      tempo: round(chosen.tempo, 4),
      length: round(length, 3),
      status: chosen.status,
      ...(shortBy === undefined ? {} : { short_by: round(shortBy), collides }),
    });
  });
  return placed;
}
