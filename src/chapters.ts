// Chapters, read from the few bytes of a file that list them: Matroska, MP4 (both the Nero list
// and the QuickTime text track), MP3 (ID3 CHAP) and the CHAPTER001 comments of Ogg and FLAC.

import { parseCue } from "./cue";
import { readMkvChapters } from "./mkv";

export interface Chapter {
  /** Seconds. */
  start: number;
  /** Empty when the file gives none. */
  title: string;
}

const MAX_TABLE = 64 * 1024 * 1024; // a moov or ID3 tag bigger than this is not worth the memory
const utf8 = new TextDecoder("utf-8");
const read = async (blob: Blob, from: number, to: number) => new Uint8Array(await blob.slice(from, Math.min(to, blob.size)).arrayBuffer());
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const text4 = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

/** In order, without doubles; a single chapter divides nothing and counts as none. */
export function tidyChapters(list: Chapter[]): Chapter[] {
  const seen = new Set<number>();
  const out = list
    .filter((c) => Number.isFinite(c.start) && c.start >= 0)
    .sort((a, b) => a.start - b.start)
    .filter((c) => !seen.has(c.start) && !!seen.add(c.start))
    .map((c) => ({ start: c.start, title: c.title.replace(/\0+$/, "").trim() }));
  return out.length > 1 ? out : [];
}

/** The chapter playing at `t`, or -1 before the first. */
export function chapterAt(list: readonly Chapter[], t: number): number {
  let i = -1;
  while (i + 1 < list.length && list[i + 1]!.start <= t + 0.05) i++;
  return i;
}

export async function readChapters(blob: Blob): Promise<Chapter[]> {
  const head = await read(blob, 0, 12);
  if (head.length < 12) return [];
  let list: Chapter[] = [];
  if (view(head).getUint32(0) === 0x1a45dfa3) list = await readMkvChapters(blob);
  else if (text4(head, 4) === "ftyp") list = await mp4Chapters(blob);
  else if (text4(head, 0).startsWith("ID3")) list = await id3Chapters(blob);
  return tidyChapters(list);
}

/** CHAPTER001=00:01:02.500 and CHAPTER001NAME=Title, as Ogg and FLAC carry them. */
export function commentChapters(raw: Record<string, unknown> | undefined): Chapter[] {
  const list: Chapter[] = [];
  const upper = new Map(Object.entries(raw ?? {}).map(([k, v]) => [k.toUpperCase(), v]));
  for (const [key, value] of upper) {
    const t = /^CHAPTER\d+$/.test(key) && typeof value === "string" ? /^(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(value) : null;
    if (!t) continue;
    const name = upper.get(`${key}NAME`);
    list.push({ start: Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]), title: typeof name === "string" ? name : "" });
  }
  if (!list.length && typeof upper.get("CUESHEET") === "string") return parseCue(upper.get("CUESHEET") as string)[0]?.chapters ?? [];
  return tidyChapters(list);
}

// --- MP4 --------------------------------------------------------------------------------

interface Box { type: string; body: number; end: number }

function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  const d = view(b);
  let pos = from;
  while (pos + 8 <= to) {
    let size = d.getUint32(pos);
    let head = 8;
    if (size === 1 && pos + 16 <= to) {
      size = Number(d.getBigUint64(pos + 8));
      head = 16;
    } else if (size === 0) size = to - pos;
    if (size < head || pos + size > to) break;
    out.push({ type: text4(b, pos + 4), body: pos + head, end: pos + size });
    pos += size;
  }
  return out;
}

function find(b: Uint8Array, parent: Box, ...path: string[]): Box | undefined {
  let at: Box | undefined = parent;
  for (const type of path) at = at && boxes(b, at.body, at.end).find((x) => x.type === type);
  return at;
}

async function mp4Chapters(blob: Blob): Promise<Chapter[]> {
  let pos = 0;
  while (pos + 8 <= blob.size) {
    const h = await read(blob, pos, pos + 16);
    if (h.length < 8) return [];
    let size = view(h).getUint32(0);
    if (size === 1 && h.length === 16) size = Number(view(h).getBigUint64(8));
    else if (size === 0) size = blob.size - pos;
    if (size < 8) return [];
    if (text4(h, 4) === "moov") {
      if (size > MAX_TABLE) return [];
      const b = await read(blob, pos, pos + size);
      const moov = boxes(b, 0, b.length)[0];
      if (!moov) return [];
      const fromTrack = await trackChapters(blob, b, moov).catch(() => []);
      return fromTrack.length > 1 ? fromTrack : neroChapters(b, moov);
    }
    pos += size;
  }
  return [];
}

function neroChapters(b: Uint8Array, moov: Box): Chapter[] {
  const box = find(b, moov, "udta", "chpl");
  if (!box) return [];
  const d = view(b);
  let pos = box.body + (b[box.body] ? 8 : 4); // version 1 has four reserved bytes
  let count = b[pos++] ?? 0;
  const out: Chapter[] = [];
  while (count-- > 0 && pos + 9 <= box.end) {
    const start = Number(d.getBigUint64(pos)) / 1e7;
    const n = b[pos + 8]!;
    out.push({ start, title: utf8.decode(b.subarray(pos + 9, Math.min(box.end, pos + 9 + n))) });
    pos += 9 + n;
  }
  return out;
}

/** QuickTime: a text track the others point at as their chapter list, one sample per chapter. */
async function trackChapters(blob: Blob, b: Uint8Array, moov: Box): Promise<Chapter[]> {
  const d = view(b);
  const traks = boxes(b, moov.body, moov.end).filter((x) => x.type === "trak");
  const ref = traks.map((t) => find(b, t, "tref", "chap")).find((x) => x);
  if (!ref) return [];
  const wanted = d.getUint32(ref.body);
  const trak = traks.find((t) => {
    const h = find(b, t, "tkhd");
    return h && d.getUint32(h.body + (b[h.body] ? 20 : 12)) === wanted;
  });
  const mdhd = trak && find(b, trak, "mdia", "mdhd");
  const stbl = trak && find(b, trak, "mdia", "minf", "stbl");
  if (!mdhd || !stbl) return [];
  const scale = d.getUint32(mdhd.body + (b[mdhd.body] ? 20 : 12)) || 1;
  const table = (type: string) => find(b, stbl, type);
  const stts = table("stts");
  const stsz = table("stsz");
  const stsc = table("stsc");
  const wide = table("co64");
  const stco = table("stco") ?? wide;
  if (!stts || !stsz || !stsc || !stco) return [];

  const count = Math.min(d.getUint32(stsz.body + 8), 20000);
  const fixed = d.getUint32(stsz.body + 4);
  const sizes = Array.from({ length: count }, (_, i) => fixed || d.getUint32(stsz.body + 12 + i * 4));
  const times: number[] = [];
  let t = 0;
  for (let i = 0; i < d.getUint32(stts.body + 4) && times.length < count; i++) {
    const n = d.getUint32(stts.body + 8 + i * 8);
    const delta = d.getUint32(stts.body + 12 + i * 8);
    for (let k = 0; k < n && times.length < count; k++, t += delta) times.push(t / scale);
  }
  const runs = Array.from({ length: d.getUint32(stsc.body + 4) }, (_, i) => ({ first: d.getUint32(stsc.body + 8 + i * 12), per: d.getUint32(stsc.body + 12 + i * 12) }));
  const chunks = d.getUint32(stco.body + 4);
  const out: Chapter[] = [];
  let sample = 0;
  for (let c = 1; c <= chunks && sample < count; c++) {
    const per = runs.filter((r) => r.first <= c).at(-1)?.per ?? 1;
    let at = wide ? Number(d.getBigUint64(stco.body + 8 + (c - 1) * 8)) : d.getUint32(stco.body + 8 + (c - 1) * 4);
    for (let k = 0; k < per && sample < count; k++, sample++) {
      const s = await read(blob, at, at + Math.min(sizes[sample]!, 4096));
      const n = s.length >= 2 ? view(s).getUint16(0) : 0;
      const body = s.subarray(2, 2 + n);
      const utf16 = (body[0] === 0xfe && body[1] === 0xff) || (body[0] === 0xff && body[1] === 0xfe);
      const title = utf16 ? new TextDecoder(body[0] === 0xfe ? "utf-16be" : "utf-16le").decode(body) : utf8.decode(body);
      out.push({ start: times[sample] ?? 0, title });
      at += sizes[sample]!;
    }
  }
  return out;
}

// --- MP3 --------------------------------------------------------------------------------

const syncsafe = (b: Uint8Array, at: number) => (b[at]! << 21) | (b[at + 1]! << 14) | (b[at + 2]! << 7) | b[at + 3]!;

function id3Text(b: Uint8Array): string {
  const body = b.subarray(1);
  const label = b[0] === 1 ? (body[0] === 0xfe ? "utf-16be" : "utf-16le") : b[0] === 2 ? "utf-16be" : b[0] === 3 ? "utf-8" : "windows-1252";
  return new TextDecoder(label).decode(body).split("\0")[0] ?? "";
}

function* id3Frames(b: Uint8Array, version: number): Generator<{ id: string; body: Uint8Array }> {
  let pos = 0;
  while (pos + 10 <= b.length && b[pos]) {
    const size = version === 4 ? syncsafe(b, pos + 4) : view(b).getUint32(pos + 4);
    if (size <= 0 || pos + 10 + size > b.length) return;
    yield { id: text4(b, pos), body: b.subarray(pos + 10, pos + 10 + size) };
    pos += 10 + size;
  }
}

async function id3Chapters(blob: Blob): Promise<Chapter[]> {
  const h = await read(blob, 0, 10);
  const version = h[3]!;
  const size = syncsafe(h, 6);
  if (version < 3 || version > 4 || size > MAX_TABLE) return [];
  let b = await read(blob, 10, 10 + size);
  if (h[5]! & 0x40) b = b.subarray(version === 4 ? syncsafe(b, 0) : view(b).getUint32(0) + 4); // extended header
  const out: Chapter[] = [];
  for (const f of id3Frames(b, version)) {
    if (f.id !== "CHAP") continue;
    const nul = f.body.indexOf(0);
    if (nul < 0 || nul + 17 > f.body.length) continue;
    const start = view(f.body).getUint32(nul + 1) / 1000;
    let title = "";
    for (const sub of id3Frames(f.body.subarray(nul + 17), version)) if (sub.id === "TIT2") title = id3Text(sub.body);
    out.push({ start, title });
  }
  return out;
}
