// MPEG program streams (MPG, VOB) carry a clock and no index. On DVDs the clock often restarts
// inside a file, so one time can name several places. This samples the clock over the file and
// lays the stretches end to end. MIT, like the rest of mediaplay.

const CHUNK = 65536; // a pack header turns up well within this (DVD packs are 2048 bytes)
const SAMPLES = 64;
export const WRAP = 2 ** 33 / 90000; // the clock itself rolls over after 26.5 hours

/** The clock of the first pack header in these bytes, in seconds, or null. */
export function packClock(b) {
  for (let i = 0; i + 9 < b.length; i++) {
    if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1 || b[i + 3] !== 0xba) continue;
    const [c, d, e, f, g] = [b[i + 4], b[i + 5], b[i + 6], b[i + 7], b[i + 8]];
    if (c >> 6 === 1) return (((c >> 3) & 7) * 2 ** 30 + (c & 3) * 2 ** 28 + d * 2 ** 20 + (e >> 3) * 2 ** 15 + (e & 3) * 2 ** 13 + f * 2 ** 5 + (g >> 3)) / 90000;
    if (c >> 4 === 2) return (((c >> 1) & 7) * 2 ** 30 + d * 2 ** 22 + (e >> 1) * 2 ** 15 + f * 2 ** 7 + (g >> 1)) / 90000;
  }
  return null;
}

/**
 * Stretches of steady clock: [{ byte, end, clock, time }], where `time` is when the stretch starts
 * once they are laid end to end. Null when the clock never restarts, which is the usual case.
 * `read(from, to)` gives the bytes. `duration` is the length of it all.
 */
export async function clockMap(read, size) {
  const at = async (byte) => packClock(await read(byte, Math.min(size, byte + CHUNK)));
  const points = [];
  const step = Math.max(CHUNK, Math.floor(size / SAMPLES));
  const all = [];
  for (let b = 0; b < size; b += step) all.push(b);
  if (size > 2 * CHUNK) all.push(size - CHUNK);
  const clocks = await Promise.all(all.map(at));
  all.forEach((byte, i) => clocks[i] !== null && points.push({ byte, clock: clocks[i] }));
  points.sort((a, b) => a.byte - b.byte);
  if (points.length < 2) return null;
  // Seconds per byte, typical of the file: what a jump is judged against.
  const rates = points.slice(1).map((p, i) => (p.clock - points[i].clock) / (p.byte - points[i].byte)).filter((r) => r > 0).sort((a, b) => a - b);
  const rate = rates[rates.length >> 1] ?? 0;
  const jump = (a, b) => b.clock < a.clock - 0.5 || b.clock - a.clock > 20 + 8 * rate * (b.byte - a.byte);
  const segments = [{ byte: 0, clock: points[0].clock, time: 0 }];
  for (let i = 1; i < points.length; i++) {
    let a = points[i - 1];
    let b = points[i];
    if (!jump(a, b)) continue;
    // Narrow down to where the clock restarts.
    while (b.byte - a.byte > 4096) {
      const byte = Math.floor((a.byte + b.byte) / 2);
      const clock = await at(byte);
      if (clock === null) break;
      if (jump(a, { byte, clock })) b = { byte, clock };
      else a = { byte, clock };
    }
    const prev = segments.at(-1);
    prev.end = b.byte;
    prev.last = a.clock;
    segments.push({ byte: b.byte, clock: b.clock, time: prev.time + Math.max(0, a.clock - prev.clock) });
  }
  if (segments.length === 1) return null;
  const tail = segments.at(-1);
  tail.end = size;
  tail.last = points.at(-1).clock;
  return { segments, duration: tail.time + Math.max(0, tail.last - tail.clock) };
}

/** Where to start reading to reach `time`: the byte, and what to add to that stretch's clock. */
export async function findTime(map, time, read, size) {
  let seg = map.segments[0];
  for (const s of map.segments) if (s.time <= time) seg = s;
  const want = seg.clock + (time - seg.time);
  let lo = seg.byte;
  let hi = seg.end;
  while (hi - lo > 32768) {
    const mid = Math.floor((lo + hi) / 2);
    const c = packClock(await read(mid, Math.min(size, mid + CHUNK)));
    if (c === null) break;
    if (c <= want && c >= seg.clock - 0.5) lo = mid;
    else hi = mid;
  }
  return { byte: lo, shift: seg.time - (seg.clock - map.segments[0].clock) };
}
