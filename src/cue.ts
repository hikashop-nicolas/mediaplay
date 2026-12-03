// CUE sheets: an album kept as one sound file, with the list of its songs beside it.

import { tidyChapters, type Chapter } from "./chapters";

export interface CueFile {
  /** The sound file, as the sheet names it. */
  path: string;
  /** Album, when the sheet says. */
  title?: string;
  artist?: string;
  /** Its songs; empty when it holds a single one. */
  chapters: Chapter[];
  /** The first song, which names a file that holds only that one. */
  first?: { title?: string; artist?: string };
}

const value = (s: string): string => /^"(.*)"/.exec(s.trim())?.[1] ?? s.trim();

export function parseCue(text: string): CueFile[] {
  const files: CueFile[] = [];
  const album: { title?: string; artist?: string } = {};
  let file: CueFile | null = null;
  let track: { title: string; artist?: string; start: number | null; file: CueFile } | null = null;
  const close = (): void => {
    if (!track || track.start === null) return;
    track.file.chapters.push({ start: track.start, title: track.title });
    track.file.first ??= { title: track.title || undefined, artist: track.artist };
  };
  for (const raw of text.replace(/^﻿/, "").split(/\r\n|\n|\r/)) {
    const m = /^\s*(\w+)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const word = m[1]!.toUpperCase();
    const rest = m[2]!;
    if (word === "FILE") {
      file = { path: rest.trim().startsWith('"') ? value(rest) : rest.trim().replace(/\s+\w+$/, ""), chapters: [] };
      files.push(file);
    } else if (word === "TRACK" && file) {
      close();
      track = { title: "", start: null, file };
    } else if (word === "TITLE") {
      if (track) track.title = value(rest);
      else album.title = value(rest);
    } else if (word === "PERFORMER") {
      if (track) track.artist = value(rest);
      else album.artist = value(rest);
    } else if (word === "INDEX" && track && file) {
      const t = /^(\d+)\s+(\d+):(\d+):(\d+)/.exec(rest);
      // INDEX 01 is where the song starts; 00 is the silence before it, sometimes in the file before.
      if (t && Number(t[1]) === 1) {
        track.start = Number(t[2]) * 60 + Number(t[3]) + Number(t[4]) / 75;
        track.file = file;
      }
    }
  }
  close();
  return files.map((f) => ({ ...f, ...album, chapters: tidyChapters(f.chapters) }));
}

const name = (path: string): string => path.split(/[\\/]/).pop()!.toLowerCase();
const stem = (path: string): string => name(path).replace(/\.[^.]+$/, "");

/** The songs a sheet lists for this file. Sheets often still name the .wav the file was made from. */
export function cueChaptersFor(text: string, filename: string, cueName: string): Chapter[] {
  const files = parseCue(text);
  const one =
    files.find((f) => name(f.path) === name(filename)) ??
    files.find((f) => stem(f.path) === stem(filename)) ??
    (files.length === 1 && [stem(filename), name(filename)].includes(stem(cueName)) ? files[0] : undefined);
  return one?.chapters ?? [];
}

/** Sheets come in the writer's own encoding: UTF-8, Japanese, or Western. */
export function decodeCue(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  for (const [label, sure] of [["utf-8", /^/], ["shift_jis", /[぀-ヿ]/]] as const) {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes);
      if (sure.test(text)) return text;
    } catch {
      /* next */
    }
  }
  return new TextDecoder("windows-1252").decode(bytes);
}

/** A playlist file's text, whichever kind it is. */
export async function readPlaylistText(file: Blob, filename: string): Promise<string> {
  return /\.cue$/i.test(filename) ? decodeCue(new Uint8Array(await file.arrayBuffer())) : file.text();
}
