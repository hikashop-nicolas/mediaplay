// Where each long file was left, and how far its subtitles were shifted. Kept in this browser
// only, under a fingerprint of the name and size, so no file name is stored.

const KEY = "mediaplay.positions";
const MAX_FILES = 200;
const START = 20; // too near the beginning to be worth coming back to
const VIDEO_MIN = 5 * 60;
const AUDIO_MIN = 15 * 60; // songs start over; audiobooks, podcasts and long mixes do not

export interface Remembered {
  /** Seconds in. */
  t?: number;
  /** Seconds the subtitles are shown late by. */
  delay?: number;
  /** When it was written, to forget the oldest. */
  at?: number;
}

/** Two rounds of FNV-1a over the name and size. */
export function fingerprint(name: string, size: number): string {
  const hash = (seed: number) => {
    let h = seed;
    for (const c of `${name}|${size}`) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193);
    return (h >>> 0).toString(36);
  };
  return `${hash(0x811c9dc5)}${hash(0x1000193)}`;
}

/** The place worth remembering, or null: the file is short, barely started, or as good as over. */
export function placeToKeep(t: number, duration: number, isAudio: boolean): number | null {
  if (!Number.isFinite(duration) || duration < (isAudio ? AUDIO_MIN : VIDEO_MIN)) return null;
  const tail = Math.min(duration * 0.05, 180); // credits
  return t >= START && t < duration - tail ? t : null;
}

const QUEUES = "mediaplay.queues";

function queues(): Record<string, { f: string; i: number; at: number }> {
  try {
    return (JSON.parse(localStorage.getItem(QUEUES) ?? "{}") as Record<string, { f: string; i: number; at: number }> | null) ?? {};
  } catch {
    return {};
  }
}

/** A list is known by what is in it, in whatever order. */
const queueId = (sources: readonly string[]): string => fingerprint([...sources].sort().join("\n"), sources.length);

/** The entry a list was left at, or null. */
export function recallQueue(sources: readonly string[]): number | null {
  if (sources.length < 2) return null;
  const left = queues()[queueId(sources)];
  if (!left) return null;
  const is = (s: string | undefined): boolean => s !== undefined && fingerprint(s, 0) === left.f;
  const i = is(sources[left.i]) ? left.i : sources.findIndex(is);
  return i > 0 ? i : null;
}

/** Note where a list is; null forgets it, because it played to its end. */
export function rememberQueue(sources: readonly string[], index: number | null): void {
  if (sources.length < 2) return;
  const store = queues();
  const id = queueId(sources);
  if (index === null) delete store[id];
  else store[id] = { f: fingerprint(sources[index] ?? "", 0), i: index, at: Date.now() };
  const ids = Object.keys(store).sort((a, b) => store[b]!.at - store[a]!.at);
  for (const old of ids.slice(MAX_FILES)) delete store[old];
  try {
    localStorage.setItem(QUEUES, JSON.stringify(store));
  } catch {
    /* private mode */
  }
}

function all(): Record<string, Remembered> {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Remembered> | null) ?? {};
  } catch {
    return {};
  }
}

export function recallFile(id: string): Remembered {
  return all()[id] ?? {};
}

/** Change what is remembered of a file; a value of null forgets that part. */
export function rememberFile(id: string, change: { t?: number | null; delay?: number | null }): void {
  const store = all();
  const next: Remembered = { ...store[id] };
  for (const k of ["t", "delay"] as const) {
    const v = change[k];
    if (v === null) delete next[k];
    else if (v !== undefined) next[k] = Math.round(v * 100) / 100;
  }
  if (next.t === undefined && next.delay === undefined) {
    if (!store[id]) return;
    delete store[id];
  } else store[id] = { ...next, at: Date.now() };
  const ids = Object.keys(store).sort((a, b) => (store[b]!.at ?? 0) - (store[a]!.at ?? 0));
  for (const old of ids.slice(MAX_FILES)) delete store[old];
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* private mode */
  }
}
