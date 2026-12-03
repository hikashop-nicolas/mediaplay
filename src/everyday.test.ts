import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chapterAt, commentChapters, readChapters } from "./chapters";
import { combShare } from "./deinterlace";
import { linesFromVtt, lrcToVtt, lyricAt, parseLrc } from "./lrc";
import { subtitleFileToVtt } from "./mkv";
import { cueChaptersFor, decodeCue, parseCue } from "./cue";
import { parsePlaylist } from "./playlist";
import { fingerprint, placeToKeep, recallFile, recallQueue, rememberFile, rememberQueue } from "./resume";
import { entriesFromFiles, entriesFromPlaylist, fileFinder, sidecarsOf } from "./sources";

const blob = (name: string, hide = "") => {
  const b = readFileSync(`test-corpus/everyday/${name}`);
  if (hide) b.write("free", b.indexOf(hide), "latin1");
  return new Blob([b]);
};

describe("chapters", () => {
  // An MP4 lists them twice: each way is read with the other one hidden.
  for (const [name, hide] of [["book.m4b"], ["book.m4b", "chpl"], ["book.m4b", "chap"], ["book.mp3"], ["film.mkv"]] as const)
    it(`reads ${name}${hide ? ` without ${hide}` : ""}`, async () => {
      const c = await readChapters(blob(name, hide));
      expect(c.map((x) => x.title)).toEqual(["Opening", "Deuxième partie", "終わり"]);
      expect(c.map((x) => Math.round(x.start))).toEqual([0, 300, 700]);
    });
  it("has none to read in other files, broken ones included", async () => {
    for (const name of ["song.mp3", "clip.mp4"]) expect(await readChapters(blob(name))).toEqual([]);
    const cut = blob("book.m4b");
    expect(await readChapters(cut.slice(0, 900))).toEqual([]);
    expect(await readChapters(new Blob([]))).toEqual([]);
  });
  it("reads them from comments, and leaves a single one alone", () => {
    expect(commentChapters({ chapter001: "00:00:00.000", CHAPTER001NAME: "A", CHAPTER002: "01:00:01.500" })).toEqual([
      { start: 0, title: "A" },
      { start: 3601.5, title: "" },
    ]);
    expect(commentChapters({ CHAPTER001: "00:00:00.000" })).toEqual([]);
  });
  it("knows which one is playing", () => {
    const c = [{ start: 1, title: "" }, { start: 5, title: "" }];
    expect([0, 1, 4.9, 5, 99].map((t) => chapterAt(c, t))).toEqual([-1, 0, 0, 1, 1]);
  });
});

describe("lyrics", () => {
  it("reads times, repeats, word times and the offset", () => {
    const l = parseLrc("[ti:x]\n[offset:500]\n[00:04.50][00:12]Again\r\n[00:08.0]<00:08.0>One <00:08.5>two\n[01:00:50]End");
    expect(l).toEqual([
      { t: 4, text: "Again" },
      { t: 7.5, text: "One two" },
      { t: 11.5, text: "Again" },
      { t: 60, text: "End" },
    ]);
    expect([0, 4, 8, 100].map((t) => lyricAt(l, t))).toEqual([-1, 0, 1, 3]);
  });
  it("keeps words that have no times", () => {
    expect(parseLrc("[ar:x]\nOne\n\nTwo\n")).toEqual([{ t: null, text: "One" }, { t: null, text: "" }, { t: null, text: "Two" }]);
  });
  it("becomes subtitles, an empty line clearing the last", () => {
    const vtt = lrcToVtt("[00:01]A\n[00:01]a\n[00:03]\n[00:05]B");
    expect(linesFromVtt(vtt)).toEqual([{ t: 1, text: "A a" }, { t: 5, text: "B" }]);
    expect(vtt).toContain("00:00:01.000 --> 00:00:03.000");
    expect(subtitleFileToVtt("x.LRC", new TextEncoder().encode("[00:01]A"))).toContain("00:00:01.000");
  });
});

describe("sidecars", () => {
  const f = (path: string) => ({ name: path.split("/").at(-1)!, webkitRelativePath: path });
  it("go with the file they are named after", async () => {
    const files = ["a/film.mkv", "a/film.en.srt", "a/film.srt", "a/film 2.srt", "b/film.srt", "a/film.txt"].map(f);
    expect(sidecarsOf(files[0]!, files).map((x) => x.webkitRelativePath)).toEqual(["a/film.srt", "a/film.en.srt"]);
    const [entry] = entriesFromFiles([new File([""], "song.mp3"), new File([""], "song.lrc")]);
    expect((await entry!.load()).sidecars?.map((s) => s.name)).toEqual(["song.lrc"]);
  });
});

describe("where a file was left", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) });
  });
  it("is worth keeping only in the middle of something long", () => {
    expect(placeToKeep(60, 200, false)).toBeNull();
    expect(placeToKeep(60, 400, true)).toBeNull();
    expect(placeToKeep(5, 4000, false)).toBeNull();
    expect(placeToKeep(3900, 4000, false)).toBeNull();
    expect(placeToKeep(60, 4000, false)).toBe(60);
  });
  it("is kept without the name, with the subtitle delay, and the oldest are forgotten", () => {
    const id = fingerprint("secret name.mkv", 5);
    rememberFile(id, { t: 61.234 });
    rememberFile(id, { delay: -0.3 });
    expect(recallFile(id)).toMatchObject({ t: 61.23, delay: -0.3 });
    expect(localStorage.getItem("mediaplay.positions")).not.toContain("secret");
    rememberFile(id, { t: null });
    expect(recallFile(id).t).toBeUndefined();
    rememberFile(id, { delay: null });
    expect(recallFile(id)).toEqual({});
    for (let i = 0; i < 230; i++) rememberFile(`x${i}`, { t: i });
    expect(Object.keys(JSON.parse(localStorage.getItem("mediaplay.positions")!)).length).toBe(200);
    expect(fingerprint("a", 1)).not.toBe(fingerprint("a", 2));
  });
});

describe("combs", () => {
  const W = 64;
  const H = 96;
  const picture = (fn: (x: number, y: number) => number) => Uint8Array.from({ length: W * H }, (_, i) => fn(i % W, Math.floor(i / W)));
  it("are seen where something moved between the two moments, and only there", () => {
    const edge = (x: number, at: number) => (x < at ? 30 : 200);
    expect(combShare(picture((x, y) => edge(x, y % 2 ? 24 : 40)), W, H)).toBeGreaterThan(0.1);
    expect(combShare(picture((x) => edge(x, 32)), W, H)).toBe(0);
    expect(combShare(picture((x, y) => edge(x, y / 2)), W, H)).toBe(0);
    expect(combShare(picture((x, y) => 100 + ((x * 7 + y * 13) % 11)), W, H)).toBe(0);
  });
});

describe("a list's place", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) });
  });
  it("is found again, reordered too, and forgotten at the end", () => {
    rememberQueue(["a", "b", "c"], 1);
    expect(recallQueue(["a", "b", "c"])).toBe(1);
    expect(recallQueue(["c", "a", "b"])).toBe(2);
    expect(recallQueue(["a", "b"])).toBeNull();
    rememberQueue(["a", "b", "c"], null);
    expect(recallQueue(["a", "b", "c"])).toBeNull();
    rememberQueue(["a"], 0);
    expect(recallQueue(["a"])).toBeNull();
  });
});

describe("CUE sheets", () => {
  const sheet = `PERFORMER "Band"\r\nTITLE "Album"\r\nFILE "Album.wav" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE "One"\r\n    INDEX 01 00:00:00\r\n  TRACK 02 AUDIO\r\n    TITLE "Two"\r\n    INDEX 00 00:58:00\r\n    INDEX 01 01:00:37\r\n`;
  it("give the songs of one file", () => {
    const [f] = parseCue(sheet);
    expect(f).toMatchObject({ path: "Album.wav", title: "Album", artist: "Band" });
    expect(f!.chapters.map((c) => [c.title, Math.round(c.start * 100) / 100])).toEqual([["One", 0], ["Two", 60.49]]);
  });
  it("find the file they were converted to, and no other", () => {
    expect(cueChaptersFor(sheet, "album.flac", "x.cue")).toHaveLength(2);
    expect(cueChaptersFor(sheet, "renamed.flac", "renamed.flac.cue")).toHaveLength(2);
    expect(cueChaptersFor(sheet, "other.flac", "x.cue")).toEqual([]);
  });
  it("are playlists on their own, one entry per file", async () => {
    const list = entriesFromPlaylist(parsePlaylist(sheet, "x.cue"), fileFinder([new File([""], "album.flac")]));
    expect(list[0]).toMatchObject({ title: "Album", artist: "Band" });
    expect(list[0]!.unavailable).toBeUndefined();
    expect((await list[0]!.load()).chapters).toHaveLength(2);
    const split = parsePlaylist('FILE "1.wav" WAVE\nTRACK 01 AUDIO\nTITLE "One"\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nTITLE "Two"\nINDEX 00 01:00:00\nFILE "2.wav" WAVE\nINDEX 01 00:00:00', "x.cue");
    expect(split).toEqual([{ path: "1.wav", title: "One" }, { path: "2.wav", title: "Two" }]);
  });
  it("come in several encodings, or inside the file's tags", () => {
    expect(decodeCue(Uint8Array.from([0xe9, 0x74, 0xe9]))).toBe("été");
    expect(decodeCue(Uint8Array.from([0x83, 0x65, 0x83, 0x58]))).toBe("テス");
    expect(commentChapters({ CUESHEET: sheet })).toHaveLength(2);
    expect(parseCue("garbage\nFILE\nTRACK 01")).toEqual([]);
  });
});
