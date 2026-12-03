// Minimal Matroska/WebM subtitle extractor. The <video> element ignores subtitle
// tracks embedded in the container, so we walk the EBML structure ourselves, collect
// the text-subtitle blocks (S_TEXT/UTF8 = SRT, S_TEXT/ASS|SSA, S_TEXT/WEBVTT) and
// rebuild each track as a standalone WebVTT file to attach via <track>. Bitmap
// subtitles (VobSub, PGS) have no text to extract and are skipped.

import { lrcToVtt } from "./lrc";

export interface MkvSubtitleTrack {
  label: string;
  language: string;
  vtt: string;
  /** Full reconstructed .ass document for ASS/SSA tracks (styled rendering). */
  assDoc?: string;
}

/** An audio track's identity, for the track-switch menu (playback swaps via remux). */
export interface MkvAudioTrack {
  /** Matroska TrackNumber; matches mediabunny's InputTrack.id. */
  number: number;
  label: string;
  language: string;
  /** Matroska CodecID (e.g. A_EAC3, A_AAC); lets the player spot codecs the browser can't decode. */
  codec: string;
}

/** An embedded font attachment, handed to libass so styled subtitles use the intended fonts. */
export interface MkvFont {
  name: string;
  mime: string;
  data: Uint8Array;
}

/** Byte offset + start time of a Cluster; lets a packet reader seek without an index. */
export interface MkvClusterRef {
  offset: number;
  timeMs: number;
}

export interface MkvInfo {
  subtitles: MkvSubtitleTrack[];
  audio: MkvAudioTrack[];
  fonts: MkvFont[];
  /** Cluster index built during the scan, for readAudioPackets seeking. */
  clusters: MkvClusterRef[];
  /** TimestampScale (ns per tick), needed to interpret cluster/block times. */
  timestampScale: number;
}

/** One encoded audio frame from a Matroska block (a zero-copy view into the file bytes). */
export interface MkvAudioPacket {
  /** Block presentation time, ms. Laced frames within a block share the block's time. */
  tsMs: number;
  data: Uint8Array;
}

// Element IDs (including their length-marker bits, as stored in the file).
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_NAME = 0x536e;
const ID_LANGUAGE = 0x22b59c;
const ID_LANGUAGE_BCP47 = 0x22b59d;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_ATTACHMENTS = 0x1941a469;
const ID_ATTACHED_FILE = 0x61a7;
const ID_FILE_NAME = 0x466e;
const ID_FILE_MIME = 0x4660;
const ID_FILE_DATA = 0x465c;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;

// Segment-level children: an unknown-size Cluster ends when one of these appears.
const SEGMENT_CHILDREN = new Set([ID_INFO, ID_TRACKS, ID_CLUSTER, 0x114d9b74, 0x1c53bb6b, 0x1043a770, 0x1941a469, 0x1254c367]);

export interface Cue {
  start: number; // ms
  end: number;
  text: string;
}

interface TrackInfo {
  codec: string;
  label: string;
  language: string;
  cues: Cue[];
  /** ASS: the file header ([Script Info] + styles + Format line) from CodecPrivate. */
  codecPrivate?: string;
  /** ASS: raw event payloads with block timing, to rebuild Dialogue lines. */
  assEvents: { start: number; end: number; payload: string }[];
}

class Reader {
  pos = 0;
  constructor(private b: Uint8Array) {}
  get length(): number {
    return this.b.length;
  }
  /** EBML element ID: length-marker bits kept, 1-4 bytes. */
  readId(): number {
    const first = this.b[this.pos]!;
    const len = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
    if (!len || this.pos + len > this.b.length) throw new Error("bad id");
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + this.b[this.pos + i]!;
    this.pos += len;
    return id;
  }
  /** EBML size: length-marker bits stripped; null = unknown size. */
  readSize(): number | null {
    const first = this.b[this.pos]!;
    let len = 1;
    for (let mask = 0x80; mask && !(first & mask); mask >>= 1) len++;
    if (len > 8 || this.pos + len > this.b.length) throw new Error("bad size");
    let v = first & (0xff >> len);
    let allOnes = v === 0xff >> len;
    for (let i = 1; i < len; i++) {
      const byte = this.b[this.pos + i]!;
      v = v * 256 + byte;
      if (byte !== 0xff) allOnes = false;
    }
    this.pos += len;
    return allOnes ? null : v;
  }
  uint(size: number): number {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + this.b[this.pos + i]!;
    return v;
  }
  bytes(size: number): Uint8Array {
    return this.b.subarray(this.pos, this.pos + size);
  }
  peekId(): number | null {
    const save = this.pos;
    try {
      const id = this.readId();
      this.pos = save;
      return id;
    } catch {
      this.pos = save;
      return null;
    }
  }
  /** EBML SIGNED vint (EBML-lacing size deltas): unsigned vint minus the length bias. */
  readSignedVint(): number | null {
    const first = this.b[this.pos]!;
    let len = 1;
    for (let mask = 0x80; mask && !(first & mask); mask >>= 1) len++;
    if (len > 8 || this.pos + len > this.b.length) return null;
    let v = first & (0xff >> len);
    for (let i = 1; i < len; i++) v = v * 256 + this.b[this.pos + i]!;
    this.pos += len;
    return v - (2 ** (7 * len - 1) - 1);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

/** ASS/SSA event line -> plain cue text (9th comma field onward, tags stripped). */
function assText(payload: string): string {
  const parts = payload.split(",");
  if (parts.length < 9) return payload;
  return parts
    .slice(8)
    .join(",")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\\N/gi, "\n")
    .replace(/\\h/g, " ")
    .trim();
}

/** WebVTT-in-Matroska block: "id\nsettings\ntext" per the mapping; keep the text part. */
function webvttText(payload: string): string {
  const lines = payload.split("\n");
  return (lines.length >= 3 ? lines.slice(2) : lines.slice(lines.length > 1 ? 1 : 0)).join("\n").trim();
}

export function fmtTime(ms: number): string {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const f = Math.floor(ms % 1000);
  const p = (n: number, w: number) => String(n).padStart(w, "0");
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)}.${p(f, 3)}`;
}

export function buildVtt(cues: Cue[]): string {
  const parts = ["WEBVTT"];
  for (const c of cues) {
    const text = c.text.replace(/-->/g, "→");
    if (!text) continue;
    parts.push(`${fmtTime(c.start)} --> ${fmtTime(c.end)}\n${text}`);
  }
  return parts.join("\n\n") + "\n";
}

export function extractMkvSubtitles(bytes: Uint8Array): MkvSubtitleTrack[] {
  return extractMkvInfo(bytes).subtitles;
}

// --- external subtitle files (.srt / .ass / .ssa / .vtt) ----------------------

/**
 * Decode subtitle-file bytes to text. Subtitle files in the wild are often not
 * UTF-8 (Shift_JIS, GBK, EUC-KR, Windows-1252 are common); try strict decoders
 * in order and fall back to permissive Windows-1252, which never fails.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  for (const enc of ["utf-8", "shift_jis", "euc-kr", "gb18030"]) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes);
    } catch {
      /* next */
    }
  }
  return new TextDecoder("windows-1252").decode(bytes);
}

/** SRT text -> WebVTT (comma decimals to dots, index lines dropped). */
export function srtToVtt(srt: string): string {
  const blocks = srt.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const out = ["WEBVTT"];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    if (/^\d+$/.test(lines[0]!.trim())) lines.shift(); // cue index
    if (!lines.length || !lines[0]!.includes("-->")) continue;
    const timing = lines[0]!.replace(/(\d+):(\d+):(\d+),(\d+)/g, "$1:$2:$3.$4");
    out.push(`${timing}\n${lines.slice(1).join("\n")}`);
  }
  return out.join("\n\n") + "\n";
}

/** ASS/SSA file -> WebVTT (Dialogue events; styling and positioning dropped). */
export function assFileToVtt(ass: string): string {
  const lines = ass.replace(/\r\n?/g, "\n").split("\n");
  let fields: string[] = [];
  const cues: Cue[] = [];
  const toMs = (t: string): number => {
    const m = t.trim().match(/(\d+):(\d+):(\d+)[.:](\d+)/);
    if (!m) return 0;
    return Number(m[1]) * 3600000 + Number(m[2]) * 60000 + Number(m[3]) * 1000 + Number(m[4]!.padEnd(3, "0").slice(0, 3));
  };
  for (const line of lines) {
    if (/^Format:/i.test(line)) {
      fields = line.slice(line.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
    } else if (/^Dialogue:/i.test(line)) {
      const startIdx = fields.indexOf("start");
      const endIdx = fields.indexOf("end");
      const textIdx = fields.indexOf("text");
      if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;
      const parts = line.slice(line.indexOf(":") + 1).split(",");
      const text = parts
        .slice(textIdx)
        .join(",")
        .replace(/\{[^}]*\}/g, "")
        .replace(/\\N/gi, "\n")
        .replace(/\\h/g, " ")
        .trim();
      if (text) cues.push({ start: toMs(parts[startIdx]!), end: toMs(parts[endIdx]!), text });
    }
  }
  cues.sort((a, b) => a.start - b.start);
  return buildVtt(cues);
}

/** Any supported subtitle file -> WebVTT, by extension (vtt passes through). */
export function subtitleFileToVtt(name: string, bytes: Uint8Array): string {
  const text = decodeSubtitleBytes(bytes);
  const lower = name.toLowerCase();
  if (lower.endsWith(".vtt")) return text.replace(/^﻿/, "");
  if (lower.endsWith(".ass") || lower.endsWith(".ssa")) return assFileToVtt(text);
  if (lower.endsWith(".lrc")) return lrcToVtt(text);
  return srtToVtt(text);
}

/** Stateful Matroska walker: the parse steps of extractMkvInfo, fed either the whole file or
 * one element's bytes at a time (Blob scanning). `base` maps slice offsets to file offsets. */
class MkvWalker {
  readonly tracks = new Map<number, TrackInfo>();
  readonly audio: MkvAudioTrack[] = [];
  readonly fonts: MkvFont[] = [];
  readonly clusters: MkvClusterRef[] = [];
  scale = 1_000_000; // ns per tick (default = 1 ms)
  r: Reader = new Reader(new Uint8Array(0));
  private bytes: Uint8Array = new Uint8Array(0);
  private base = 0;

  use(bytes: Uint8Array, base: number): void {
    this.bytes = bytes;
    this.r = new Reader(bytes);
    this.base = base;
  }

  result(): MkvInfo {
    return { subtitles: finish(this.tracks), audio: this.audio, fonts: this.fonts, clusters: this.clusters, timestampScale: this.scale };
  }

  parseInfo(end: number): void {
    const r = this.r;
    while (r.pos < end) {
      const id = r.readId();
      const size = r.readSize();
      if (size == null) throw new Error("bad info");
      if (id === ID_TIMESTAMP_SCALE) this.scale = r.uint(size);
      r.pos += size;
    }
  }

  parseTracks(end: number): void {
    const r = this.r;
    while (r.pos < end) {
      const id = r.readId();
      const size = r.readSize();
      if (size == null) throw new Error("bad tracks");
      if (id === ID_TRACK_ENTRY) this.parseTrackEntry(r.pos + size);
      else r.pos += size;
    }
  }

  parseAttachments(end: number): void {
    const r = this.r;
    while (r.pos < end) {
      const id = r.readId();
      const size = r.readSize();
      if (size == null) throw new Error("bad attachments");
      if (id === ID_ATTACHED_FILE) {
        const fEnd = r.pos + size;
        let name = "";
        let mime = "";
        let data: Uint8Array | null = null;
        while (r.pos < fEnd) {
          const fid = r.readId();
          const fsize = r.readSize();
          if (fsize == null) throw new Error("bad attached file");
          if (fid === ID_FILE_NAME) name = utf8.decode(r.bytes(fsize));
          else if (fid === ID_FILE_MIME) mime = utf8.decode(r.bytes(fsize)).replace(/\0+$/, "");
          else if (fid === ID_FILE_DATA) data = r.bytes(fsize).slice();
          r.pos += fsize;
        }
        r.pos = fEnd;
        // Keep font attachments only (mime font/* or the common .ttf/.otf/.ttc names).
        if (data && (/^(application\/x-truetype-font|application\/font|font)\b|opentype|truetype/i.test(mime) || /\.(ttf|otf|ttc|otc)$/i.test(name)))
          this.fonts.push({ name, mime, data });
      } else {
        r.pos += size;
      }
    }
  }

  private parseBlock(size: number, clusterTs: number, duration: number | null): void {
    const r = this.r;
    const bytes = this.bytes;
    const start = r.pos;
    const trackNum = r.readSize(); // block track number is a plain EBML varint
    if (trackNum == null) throw new Error("bad block");
    const track = this.tracks.get(trackNum);
    if (track) {
      const view = new DataView(bytes.buffer, bytes.byteOffset);
      const relTime = view.getInt16(r.pos);
      const flags = bytes[r.pos + 2]!;
      r.pos += 3;
      const payloadLen = size - (r.pos - start);
      if (!(flags & 0x06) && payloadLen > 0) {
        const raw = utf8.decode(r.bytes(payloadLen)).replace(/\0+$/, "").replace(/\r\n/g, "\n");
        const text = track.codec.includes("ASS") || track.codec.includes("SSA") ? assText(raw) : track.codec.includes("WEBVTT") ? webvttText(raw) : raw.trim();
        const startMs = ((clusterTs + relTime) * this.scale) / 1e6;
        const durMs = duration != null ? (duration * this.scale) / 1e6 : 3000;
        if (text) track.cues.push({ start: Math.max(0, startMs), end: Math.max(0, startMs + durMs), text });
        if (raw && (track.codec.includes("ASS") || track.codec.includes("SSA")))
          track.assEvents.push({ start: Math.max(0, startMs), end: Math.max(0, startMs + durMs), payload: raw });
      }
    }
    r.pos = start + size;
  }

  private parseTrackEntry(end: number): void {
    const r = this.r;
    let num = 0;
    let type = 0;
    let codec = "";
    let name = "";
    let lang = "";
    let priv = "";
    while (r.pos < end) {
      const id = r.readId();
      const size = r.readSize();
      if (size == null) throw new Error("bad track entry");
      if (id === ID_TRACK_NUMBER) num = r.uint(size);
      else if (id === ID_TRACK_TYPE) type = r.uint(size);
      else if (id === ID_CODEC_ID) codec = utf8.decode(r.bytes(size)).replace(/\0+$/, "");
      else if (id === ID_NAME) name = utf8.decode(r.bytes(size));
      else if (id === ID_LANGUAGE || (id === ID_LANGUAGE_BCP47 && !lang)) lang = utf8.decode(r.bytes(size)).replace(/\0+$/, "");
      else if (id === ID_CODEC_PRIVATE) priv = utf8.decode(r.bytes(size)).replace(/\0+$/, "");
      r.pos += size;
    }
    r.pos = end;
    if (type === 0x11 && codec.startsWith("S_TEXT")) this.tracks.set(num, { codec, label: name, language: lang || "und", cues: [], codecPrivate: priv || undefined, assEvents: [] });
    else if (type === 0x02) this.audio.push({ number: num, label: name, language: lang || "und", codec });
  }

  /** Cluster body from r.pos to `end` (null = unknown size); `selfOffset` is in slice coordinates. */
  parseCluster(end: number | null, selfOffset: number): void {
    const r = this.r;
    let clusterTs = 0;
    let indexed = false;
    while (r.pos < (end ?? r.length)) {
      if (end == null) {
        const next = r.peekId();
        if (next == null || SEGMENT_CHILDREN.has(next)) return; // unknown-size cluster ended
      }
      const id = r.readId();
      const size = r.readSize();
      if (size == null) throw new Error("bad cluster child");
      if (id === ID_CLUSTER_TIMESTAMP) {
        clusterTs = r.uint(size);
        r.pos += size;
        if (!indexed) {
          indexed = true;
          this.clusters.push({ offset: this.base + selfOffset, timeMs: (clusterTs * this.scale) / 1e6 });
        }
      } else if (id === ID_SIMPLE_BLOCK) {
        this.parseBlock(size, clusterTs, null);
      } else if (id === ID_BLOCK_GROUP) {
        const gEnd = r.pos + size;
        let blockAt = -1;
        let blockSize = 0;
        let duration: number | null = null;
        while (r.pos < gEnd) {
          const gid = r.readId();
          const gsize = r.readSize();
          if (gsize == null) throw new Error("bad block group");
          if (gid === ID_BLOCK) {
            blockAt = r.pos;
            blockSize = gsize;
          } else if (gid === ID_BLOCK_DURATION) duration = r.uint(gsize);
          r.pos += gsize;
        }
        if (blockAt >= 0) {
          const save = r.pos;
          r.pos = blockAt;
          this.parseBlock(blockSize, clusterTs, duration);
          r.pos = save;
        }
      } else {
        r.pos += size;
      }
    }
  }
}

export function extractMkvInfo(bytes: Uint8Array): MkvInfo {
  const empty: MkvInfo = { subtitles: [], audio: [], fonts: [], clusters: [], timestampScale: 1_000_000 };
  if (bytes.length < 8 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return empty;
  const w = new MkvWalker();
  w.use(bytes, 0);
  const r = w.r;
  try {
    while (r.pos < r.length) {
      const id = r.readId();
      const size = r.readSize();
      if (id === ID_EBML) {
        if (size == null) return empty;
        r.pos += size;
      } else if (id === ID_SEGMENT) {
        const segEnd = size == null ? r.length : Math.min(r.pos + size, r.length);
        while (r.pos < segEnd) {
          const clStart = r.pos;
          const cid = r.readId();
          const csize = r.readSize();
          if (cid === ID_INFO && csize != null) w.parseInfo(r.pos + csize);
          else if (cid === ID_TRACKS && csize != null) w.parseTracks(r.pos + csize);
          else if (cid === ID_ATTACHMENTS && csize != null) w.parseAttachments(r.pos + csize);
          else if (cid === ID_CLUSTER) w.parseCluster(csize == null ? null : r.pos + csize, clStart);
          else if (csize != null) r.pos += csize;
          else return w.result(); // unknown-size non-cluster: bail with what we have
        }
      } else if (size != null) {
        r.pos += size;
      } else {
        break;
      }
    }
  } catch {
    // Truncated or malformed tail: keep whatever cues were collected.
  }
  return w.result();
}

// --- Blob (disk-backed File) readers: never load the whole file -----------------

const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_CLUSTER_POSITION = 0xf1;

async function readAt(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
}

/** An element header (id + size) read from the Blob at `pos`, or null past the end. */
async function headerAt(blob: Blob, pos: number): Promise<{ id: number; size: number | null; body: number } | null> {
  if (pos >= blob.size) return null;
  const r = new Reader(await readAt(blob, pos, pos + 12));
  const id = r.readId();
  const size = r.readSize();
  return { id, size, body: pos + r.pos };
}

/** Offset of the Segment's data (after its header), or null if this isn't Matroska. */
async function segmentStart(blob: Blob): Promise<{ start: number; end: number } | null> {
  const head = await readAt(blob, 0, 64);
  if (head.length < 8 || head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) return null;
  let pos = 0;
  try {
    for (;;) {
      const h = await headerAt(blob, pos);
      if (!h) return null;
      if (h.id === ID_SEGMENT) return { start: h.body, end: h.size == null ? blob.size : Math.min(blob.size, h.body + h.size) };
      if (h.size == null) return null;
      pos = h.body + h.size;
    }
  } catch {
    return null;
  }
}

/** Cue points (time + cluster offset), one per cluster, sorted by time. */
function parseCues(bytes: Uint8Array, segStart: number, scale: number): MkvClusterRef[] {
  const r = new Reader(bytes);
  const byOffset = new Map<number, number>();
  try {
    while (r.pos < r.length) {
      const id = r.readId();
      const size = r.readSize();
      if (size == null) break;
      if (id !== ID_CUE_POINT) {
        r.pos += size;
        continue;
      }
      const end = r.pos + size;
      let time = -1;
      const offsets: number[] = [];
      while (r.pos < end) {
        const cid = r.readId();
        const csize = r.readSize();
        if (csize == null) throw new Error("bad cue");
        if (cid === ID_CUE_TIME) time = r.uint(csize);
        else if (cid === ID_CUE_TRACK_POSITIONS) {
          const tEnd = r.pos + csize;
          while (r.pos < tEnd) {
            const tid = r.readId();
            const tsize = r.readSize();
            if (tsize == null) throw new Error("bad cue position");
            if (tid === ID_CUE_CLUSTER_POSITION) offsets.push(segStart + r.uint(tsize));
            r.pos += tsize;
          }
          r.pos = tEnd;
          continue;
        }
        r.pos += csize;
      }
      r.pos = end;
      if (time < 0) continue;
      const ms = (time * scale) / 1e6;
      for (const o of offsets) if (!byOffset.has(o) || byOffset.get(o)! > ms) byOffset.set(o, ms);
    }
  } catch {
    /* keep what parsed */
  }
  return [...byOffset].map(([offset, timeMs]) => ({ offset, timeMs })).sort((a, b) => a.timeMs - b.timeMs || a.offset - b.offset);
}

/**
 * The fast part of extractMkvInfo, read from a Blob: track list and timestamp scale, plus a
 * sparse cluster index from the Cues when the file has them. It reads only the elements before
 * the first Cluster (and the Cues), so it takes milliseconds on a multi-GB file. No subtitles or
 * fonts: those need extractMkvInfoFromBlob. Null when the Blob isn't Matroska.
 */
export async function readMkvHeader(blob: Blob): Promise<MkvInfo | null> {
  const seg = await segmentStart(blob);
  if (!seg) return null;
  const w = new MkvWalker();
  let cuesAt = -1;
  let pos = seg.start;
  try {
    while (pos < seg.end) {
      const h = await headerAt(blob, pos);
      if (!h || h.id === ID_CLUSTER || h.size == null) break;
      const end = h.body + h.size;
      if (h.id === ID_INFO || h.id === ID_TRACKS || h.id === ID_SEEK_HEAD) {
        w.use(await readAt(blob, h.body, end), h.body);
        if (h.id === ID_INFO) w.parseInfo(h.size);
        else if (h.id === ID_TRACKS) w.parseTracks(h.size);
        else cuesAt = seekTarget(w.r, h.size, ID_CUES, seg.start) ?? cuesAt;
      } else if (h.id === ID_CUES) cuesAt = pos;
      pos = end;
    }
    if (cuesAt >= 0) {
      const h = await headerAt(blob, cuesAt);
      if (h && h.id === ID_CUES && h.size != null) {
        const cues = parseCues(await readAt(blob, h.body, h.body + h.size), seg.start, w.scale);
        // Trust the index only if its first entry really points at a Cluster.
        const first = cues[0] && (await headerAt(blob, cues[0].offset));
        if (first && first.id === ID_CLUSTER) w.clusters.push(...cues);
      }
    }
  } catch {
    /* malformed header: return what parsed */
  }
  return w.result();
}

const ID_CHAPTERS = 0x1043a770;

/** The chapters of a Matroska file (first edition, hidden ones left out). Empty when it has none. */
export async function readMkvChapters(blob: Blob): Promise<{ start: number; title: string }[]> {
  const out: { start: number; title: string }[] = [];
  const seg = await segmentStart(blob);
  if (!seg) return out;
  try {
    let at = -1;
    let pos = seg.start;
    while (pos < seg.end) {
      const h = await headerAt(blob, pos);
      if (!h || h.id === ID_CLUSTER || h.size == null) break;
      if (h.id === ID_CHAPTERS) at = pos;
      else if (h.id === ID_SEEK_HEAD) {
        const r = new Reader(await readAt(blob, h.body, h.body + h.size));
        at = seekTarget(r, r.length, ID_CHAPTERS, seg.start) ?? at;
      }
      pos = h.body + h.size;
    }
    const h = at >= 0 ? await headerAt(blob, at) : null;
    if (!h || h.id !== ID_CHAPTERS || h.size == null) return out;
    const r = new Reader(await readAt(blob, h.body, h.body + h.size));
    let editions = 0;
    const walk = (end: number, visit: (id: number, bodyEnd: number, size: number) => void): void => {
      while (r.pos < end) {
        const id = r.readId();
        const size = r.readSize();
        if (size == null) return;
        const bodyEnd = Math.min(end, r.pos + size);
        visit(id, bodyEnd, size);
        r.pos = bodyEnd;
      }
    };
    walk(r.length, (id, edition) => {
      if (id !== 0x45b9 || editions++) return;
      walk(edition, (aid, atom) => {
        if (aid !== 0xb6) return;
        let start = -1;
        let hidden = false;
        let title = "";
        walk(atom, (cid, bodyEnd, size) => {
          if (cid === 0x91) start = r.uint(size) / 1e9;
          else if (cid === 0x98) hidden = r.uint(size) === 1;
          else if (cid === 0x80) walk(bodyEnd, (did, _end, n) => { if (did === 0x85 && !title) title = utf8.decode(r.bytes(n)); });
        });
        if (start >= 0 && !hidden) out.push({ start, title });
      });
    });
  } catch {
    /* malformed: keep what parsed */
  }
  return out;
}

/** Position of the element `target` named in a SeekHead body, as a file offset. */
function seekTarget(r: Reader, end: number, target: number, segStart: number): number | null {
  let found: number | null = null;
  while (r.pos < end) {
    const id = r.readId();
    const size = r.readSize();
    if (size == null) break;
    if (id !== ID_SEEK) {
      r.pos += size;
      continue;
    }
    const sEnd = r.pos + size;
    let sid = 0;
    let spos = -1;
    while (r.pos < sEnd) {
      const cid = r.readId();
      const csize = r.readSize();
      if (csize == null) break;
      if (cid === ID_SEEK_ID) sid = r.uint(csize);
      else if (cid === ID_SEEK_POSITION) spos = r.uint(csize);
      r.pos += csize;
    }
    r.pos = sEnd;
    if (sid === target && spos >= 0) found = segStart + spos;
  }
  return found;
}

/**
 * extractMkvInfo for a Blob, reading it one top-level element at a time instead of copying the
 * whole file into memory first; awaits between reads keep the page responsive while it runs.
 */
export async function extractMkvInfoFromBlob(blob: Blob, signal?: { aborted: boolean }): Promise<MkvInfo> {
  const empty: MkvInfo = { subtitles: [], audio: [], fonts: [], clusters: [], timestampScale: 1_000_000 };
  const seg = await segmentStart(blob);
  if (!seg) return empty;
  const w = new MkvWalker();
  let pos = seg.start;
  try {
    while (pos < seg.end && !signal?.aborted) {
      const h = await headerAt(blob, pos);
      if (!h) break;
      if (h.size == null) {
        // Unknown-size element (live-written files): fall back to the in-memory walk.
        if (h.id === ID_CLUSTER) return extractMkvInfo(new Uint8Array(await blob.arrayBuffer()));
        break;
      }
      const end = h.body + h.size;
      if (h.id === ID_INFO || h.id === ID_TRACKS || h.id === ID_ATTACHMENTS || h.id === ID_CLUSTER) {
        w.use(await readAt(blob, pos, end), pos);
        w.r.pos = h.body - pos;
        const bodyEnd = end - pos;
        if (h.id === ID_INFO) w.parseInfo(bodyEnd);
        else if (h.id === ID_TRACKS) w.parseTracks(bodyEnd);
        else if (h.id === ID_ATTACHMENTS) w.parseAttachments(bodyEnd);
        else w.parseCluster(bodyEnd, 0);
      }
      pos = end;
    }
  } catch {
    // Truncated or malformed tail: keep whatever was collected.
  }
  return w.result();
}

function finish(tracks: Map<number, TrackInfo>): MkvSubtitleTrack[] {
  const out: MkvSubtitleTrack[] = [];
  for (const t of tracks.values()) {
    if (!t.cues.length) continue;
    t.cues.sort((a, b) => a.start - b.start);
    out.push({ label: t.label || t.language, language: t.language, vtt: buildVtt(t.cues), assDoc: buildAssDoc(t) });
  }
  return out;
}

/** ASS time: H:MM:SS.cc (centiseconds). */
function assTime(ms: number): string {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const cs = Math.floor((ms % 1000) / 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${h}:${p(m)}:${p(s)}.${p(cs)}`;
}

/**
 * Rebuild a complete .ass document for an embedded ASS/SSA track: the header comes
 * from CodecPrivate (which holds everything up to the [Events] Format line), and the
 * Dialogue lines come from the blocks ("ReadOrder,Layer,Style,..." -> Start/End from
 * the block timing, ReadOrder dropped). Used for styled rendering via libass.
 */
function buildAssDoc(t: TrackInfo): string | undefined {
  if (!t.assEvents.length) return undefined;
  let header = (t.codecPrivate ?? "").replace(/\r\n?/g, "\n").trimEnd();
  if (!header)
    header =
      "[Script Info]\nScriptType: v4.00+\nPlayResX: 384\nPlayResY: 288\n\n[V4+ Styles]\n" +
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n" +
      "Style: Default,Arial,16,&Hffffff,&Hffffff,&H0,&H0,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1";
  if (!/\[Events\]/i.test(header))
    header += "\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";
  const events = [...t.assEvents].sort((a, b) => a.start - b.start);
  const lines = events.map((ev) => {
    const parts = ev.payload.split(",");
    const layer = parts.length > 1 ? parts[1]!.trim() : "0";
    const rest = parts.length > 2 ? parts.slice(2).join(",") : ev.payload;
    return `Dialogue: ${layer},${assTime(ev.start)},${assTime(ev.end)},${rest}`;
  });
  return header + "\n" + lines.join("\n") + "\n";
}

// --- encoded audio packet extraction (for the libav direct-decode path) ----------

/** Parse a Block/SimpleBlock payload into its frame byte-ranges, lacing-aware
 *  (audio blocks are commonly laced: Xiph, EBML or fixed). */
function parseBlockFrames(bytes: Uint8Array, start: number, size: number): { track: number; relTime: number; frames: [number, number][] } | null {
  const r = new Reader(bytes);
  r.pos = start;
  const track = r.readSize(); // block track number is a plain EBML varint
  if (track == null) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const relTime = view.getInt16(r.pos);
  const flags = bytes[r.pos + 2]!;
  r.pos += 3;
  const end = start + size;
  const lacing = flags & 0x06;
  const frames: [number, number][] = [];
  if (!lacing) {
    if (end > r.pos) frames.push([r.pos, end - r.pos]);
    return { track, relTime, frames };
  }
  const count = bytes[r.pos]! + 1;
  r.pos += 1;
  const sizes: number[] = [];
  if (lacing === 0x04) {
    // Fixed-size lacing: equal split of the remaining payload.
    const each = Math.floor((end - r.pos) / count);
    for (let i = 0; i < count; i++) sizes.push(each);
  } else if (lacing === 0x02) {
    // Xiph lacing: 255-run sums for the first count-1 frames.
    for (let i = 0; i < count - 1; i++) {
      let s = 0;
      let v = 255;
      while (v === 255) {
        v = bytes[r.pos]!;
        r.pos += 1;
        s += v;
      }
      sizes.push(s);
    }
  } else {
    // EBML lacing: first size an unsigned vint, then signed-vint deltas.
    let prev = r.readSize();
    if (prev == null) return null;
    sizes.push(prev);
    for (let i = 1; i < count - 1; i++) {
      const delta = r.readSignedVint();
      if (delta == null) return null;
      prev += delta;
      sizes.push(prev);
    }
  }
  let off = r.pos;
  for (const s of sizes) {
    frames.push([off, s]);
    off += s;
  }
  if (lacing !== 0x04 && end > off) frames.push([off, end - off]); // last frame = remainder
  return { track, relTime, frames };
}

/**
 * Iterate the encoded audio frames of one track, starting at the cluster covering
 * `fromMs` (via the cluster index collected by extractMkvInfo). Yields zero-copy
 * subarray views with the containing block's timestamp; a decoder's sample clock is
 * expected to smooth per-frame times within a laced block.
 */
export function* readAudioPackets(bytes: Uint8Array, trackNumber: number, fromMs: number, info: MkvInfo): Generator<MkvAudioPacket> {
  if (!info.clusters.length) return;
  let start = info.clusters[0]!.offset;
  for (const c of info.clusters) {
    if (c.timeMs <= fromMs) start = c.offset;
    else break;
  }
  const r = new Reader(bytes);
  r.pos = start;
  try {
    while (r.pos < r.length) {
      const id = r.readId();
      const size = r.readSize();
      if (id !== ID_CLUSTER) {
        if (size == null) return;
        r.pos += size;
        continue;
      }
      const end = size == null ? null : r.pos + size;
      let clusterTs = 0;
      while (r.pos < (end ?? r.length)) {
        if (end == null) {
          const next = r.peekId();
          if (next == null || SEGMENT_CHILDREN.has(next)) break; // unknown-size cluster ended
        }
        const cid = r.readId();
        const csize = r.readSize();
        if (csize == null) throw new Error("bad cluster child");
        let bStart = -1;
        let bSize = 0;
        if (cid === ID_CLUSTER_TIMESTAMP) {
          clusterTs = r.uint(csize);
          r.pos += csize;
          continue;
        } else if (cid === ID_SIMPLE_BLOCK) {
          bStart = r.pos;
          bSize = csize;
          r.pos += csize;
        } else if (cid === ID_BLOCK_GROUP) {
          const gEnd = r.pos + csize;
          while (r.pos < gEnd) {
            const gid = r.readId();
            const gsize = r.readSize();
            if (gsize == null) throw new Error("bad block group");
            if (gid === ID_BLOCK) {
              bStart = r.pos;
              bSize = gsize;
            }
            r.pos += gsize;
          }
        } else {
          r.pos += csize;
          continue;
        }
        if (bStart < 0) continue;
        const blk = parseBlockFrames(bytes, bStart, bSize);
        if (!blk || blk.track !== trackNumber) continue;
        const tsMs = ((clusterTs + blk.relTime) * info.timestampScale) / 1e6;
        if (tsMs < fromMs - 100) continue; // pre-roll tolerance
        for (const [off, len] of blk.frames) {
          if (len > 0 && off + len <= bytes.length) yield { tsMs, data: bytes.subarray(off, off + len) };
        }
      }
    }
  } catch {
    // Truncated or malformed tail: end the stream with what we have.
  }
}

/** Streaming variant of readAudioPackets: reads the file ONE CLUSTER AT A TIME from a Blob
 * (starting from the cluster index in `info`, then by cluster sizes) instead of holding the whole file in memory. Yields the
 * same packets; each block's `data` is a view into that cluster's buffer, which stays alive only
 * until the generator advances to the next cluster. Used for AC-3/E-AC-3 playback so a multi-GB
 * file isn't kept in RAM. */
export async function* readAudioPacketsFromBlob(blob: Blob, trackNumber: number, fromMs: number, info: MkvInfo): AsyncGenerator<MkvAudioPacket> {
  if (!info.clusters.length) return;
  let startIdx = 0;
  for (let i = 0; i < info.clusters.length; i++) {
    if (info.clusters[i]!.timeMs <= fromMs) startIdx = i;
    else break;
  }
  // Walk cluster after cluster by their own sizes, so a sparse index (Cues) works too.
  let pos = info.clusters[startIdx]!.offset;
  while (pos < blob.size) {
    let h: Awaited<ReturnType<typeof headerAt>>;
    try {
      h = await headerAt(blob, pos);
    } catch {
      return;
    }
    if (!h) return;
    if (h.id !== ID_CLUSTER) {
      if (h.size == null) return;
      pos = h.body + h.size;
      continue;
    }
    // Unknown size: read up to the next indexed cluster (or a bounded window).
    const next = info.clusters.find((c) => c.offset > pos)?.offset;
    const end = h.size != null ? h.body + h.size : (next ?? Math.min(blob.size, pos + 64 * 1024 * 1024));
    let buf: Uint8Array;
    try {
      buf = await readAt(blob, pos, end);
    } catch {
      return;
    }
    const r = new Reader(buf);
    r.pos = h.body - pos;
    pos = end;
    const clusterEnd = buf.length;
    let clusterTs = 0;
    try {
      while (r.pos < clusterEnd) {
        const cid = r.readId();
        const csize = r.readSize();
        if (csize == null) break;
        let bStart = -1;
        let bSize = 0;
        if (cid === ID_CLUSTER_TIMESTAMP) {
          clusterTs = r.uint(csize);
          r.pos += csize;
          continue;
        } else if (cid === ID_SIMPLE_BLOCK) {
          bStart = r.pos;
          bSize = csize;
          r.pos += csize;
        } else if (cid === ID_BLOCK_GROUP) {
          const gEnd = r.pos + csize;
          while (r.pos < gEnd) {
            const gid = r.readId();
            const gsize = r.readSize();
            if (gsize == null) break;
            if (gid === ID_BLOCK) {
              bStart = r.pos;
              bSize = gsize;
            }
            r.pos += gsize;
          }
        } else {
          r.pos += csize;
          continue;
        }
        if (bStart < 0) continue;
        const blk = parseBlockFrames(buf, bStart, bSize);
        if (!blk || blk.track !== trackNumber) continue;
        const tsMs = ((clusterTs + blk.relTime) * info.timestampScale) / 1e6;
        if (tsMs < fromMs - 100) continue;
        for (const [off, len] of blk.frames) {
          if (len > 0 && off + len <= buf.length) yield { tsMs, data: buf.subarray(off, off + len) };
        }
      }
    } catch {
      // malformed cluster: skip to the next one
    }
  }
}
