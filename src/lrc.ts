// Song lyrics: LRC, timed line by line, from a file beside the song or from its tags.

import { buildVtt } from "./mkv";

export interface LyricLine {
  /** Seconds. Null when the lyrics carry no times. */
  t: number | null;
  text: string;
}

const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const WORD = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g; // per-word times of "enhanced" LRC
const LAST_LINE = 10; // seconds the last line stays up over a video

/** Lines of an LRC text, in order. Lyrics with no times at all come back with `t` null. */
export function parseLrc(source: string): LyricLine[] {
  const rows = source.replace(/^﻿/, "").split(/\r\n?|\n/);
  const offset = Number(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im.exec(source)?.[1] ?? 0) / 1000;
  const timed: { t: number; text: string }[] = [];
  for (const row of rows) {
    const stamps: number[] = [];
    let end = 0;
    for (const m of row.matchAll(STAMP)) {
      if (row.slice(end, m.index).trim()) break; // a stamp further along times a word, not the line
      stamps.push(Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(`0.${m[3]}`) : 0));
      end = m.index + m[0].length;
    }
    if (!stamps.length) continue;
    const text = row.slice(end).replace(WORD, "").replace(STAMP, "").replace(/\s+/g, " ").trim();
    for (const t of stamps) timed.push({ t: Math.max(0, t - offset), text }); // a positive offset shows the words sooner
  }
  if (timed.length) return timed.sort((a, b) => a.t - b.t);
  const plain = rows.map((r) => r.trim()).filter((r) => !/^\[[a-z#]+:.*\]$/i.test(r));
  while (plain.length && !plain[0]) plain.shift();
  while (plain.length && !plain.at(-1)) plain.pop();
  return plain.map((text) => ({ t: null, text }));
}

/** The line being sung at `t`: the last one that has started, or -1. */
export function lyricAt(lines: readonly LyricLine[], t: number): number {
  let i = -1;
  while (i + 1 < lines.length && lines[i + 1]!.t !== null && lines[i + 1]!.t! <= t) i++;
  return i;
}

/** LRC as WebVTT, so lyrics show over a video the way subtitles do. Lines sharing a time share a cue. */
export function lrcToVtt(source: string): string {
  const lines = parseLrc(source).filter((l): l is { t: number; text: string } => l.t !== null);
  const groups: { t: number; text: string }[] = [];
  for (const l of lines) {
    const last = groups.at(-1);
    if (last && last.t === l.t) last.text = [last.text, l.text].filter(Boolean).join("\n");
    else groups.push({ ...l });
  }
  return buildVtt(
    groups
      .map((g, i) => ({ start: Math.round(g.t * 1000), end: Math.round((groups[i + 1]?.t ?? g.t + LAST_LINE) * 1000), text: g.text }))
      .filter((c) => c.text),
  );
}

/** The lines of a WebVTT text, for showing a transcript the way lyrics are shown. */
export function linesFromVtt(vtt: string): LyricLine[] {
  const out: LyricLine[] = [];
  for (const block of vtt.split(/\r?\n\r?\n/)) {
    const m = /(?:(\d+):)?(\d{2}):(\d{2}\.\d{3})\s+-->[^\n]*\n([\s\S]*)/.exec(block);
    if (m) out.push({ t: Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: m[4]!.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim() });
  }
  return out;
}
