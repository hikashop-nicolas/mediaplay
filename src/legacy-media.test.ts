import { describe, expect, it } from "vitest";
import { clockMap, findTime, packClock, WRAP } from "../libav/mpeg-clock.mjs";
import { isLegacyHeader, looksLegacy, placeSound, SmoothClock } from "./legacy-media";

const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

describe("recognising AVI and WMV", () => {
  it("goes by the first bytes", () => {
    expect(isLegacyHeader(bytes("RIFF\x10\x00\x00\x00AVI LIST"))).toBe(true);
    expect(isLegacyHeader(bytes("RIFF\x10\x00\x00\x00WAVEfmt "))).toBe(false);
    expect(isLegacyHeader(Uint8Array.of(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9))).toBe(true);
    expect(isLegacyHeader(Uint8Array.of(0, 0, 1, 0xba))).toBe(true);
    expect(isLegacyHeader(new Uint8Array(0))).toBe(false);
  });

  it("guesses from the name or type", () => {
    expect(looksLegacy("video/x-msvideo")).toBe(true);
    expect(looksLegacy("", "Film.AVI")).toBe(true);
    expect(looksLegacy("audio/x-ms-wma", "song.wma")).toBe(true);
    expect(looksLegacy("audio/mpeg", "song.mpg")).toBe(false);
    expect(looksLegacy("", "VTS_01_1.VOB")).toBe(true);
    expect(looksLegacy("video/mp4", "film.mp4")).toBe(false);
  });
});

describe("the clock", () => {
  it("moves smoothly when the audio clock ticks in 80 ms steps", () => {
    const c = new SmoothClock();
    const seen: number[] = [];
    for (let ms = 0; ms < 2000; ms += 16) seen.push(c.read(Math.floor(ms / 80) * 0.08, ms / 1000));
    const steps = seen.slice(1).map((v, i) => v - seen[i]!);
    expect(Math.max(...steps)).toBeLessThan(0.03);
    expect(Math.min(...steps)).toBeGreaterThan(0);
    expect(seen.at(-1)).toBeGreaterThan(1.85);
  });

  it("jumps when the audio clock really jumped", () => {
    const c = new SmoothClock();
    c.read(0, 0);
    expect(c.read(5, 0.016)).toBeCloseTo(5, 1);
  });
});

describe("placing sound", () => {
  it("joins pieces whose times are rounded", () => expect(placeSound(1.003, 1)).toEqual({ start: 1 }));
  it("keeps a real gap", () => expect(placeSound(2, 1)).toEqual({ start: 2 }));
  it("drops what would overlap", () => expect(placeSound(0.5, 1)).toBe("drop"));
  it("starts where it is told", () => expect(placeSound(7, null)).toEqual({ start: 7 }));
});

describe("the clock of an MPEG stream", () => {
  /** A fake stream: one 2048-byte pack per tenth of a second, with the clocks given. */
  const stream = (clocks: number[]) => {
    const b = new Uint8Array(clocks.length * 2048).fill(0xff);
    clocks.forEach((c, i) => {
      const t = Math.round(c * 90000);
      b.set([0, 0, 1, 0xba, 0x44 | (Math.floor(t / 2 ** 30) << 3) | (Math.floor(t / 2 ** 28) & 3), (t / 2 ** 20) & 255, ((t >> 12) & 0xf8) | 4 | ((t >> 13) & 3), (t >> 5) & 255, ((t & 31) << 3) | 4], i * 2048);
    });
    return b;
  };
  const run = (start: number, seconds: number) => Array.from({ length: seconds * 10 }, (_, i) => start + i / 10);
  const reader = (b: Uint8Array) => async (from: number, to: number) => b.slice(from, to);

  it("reads a pack header", () => {
    expect(packClock(stream([1234.5]))).toBeCloseTo(1234.5, 3);
    expect(packClock(new Uint8Array(100))).toBe(null);
    expect(WRAP).toBeCloseTo(95443.72, 1);
  });

  it("needs no map when the clock is steady", async () => {
    const b = stream(run(0.5, 300));
    expect(await clockMap(reader(b), b.length)).toBe(null);
  });

  it("lays restarted stretches end to end and finds a time in the right one", async () => {
    const b = stream([...run(500, 100), ...run(0, 80), ...run(40, 120)]);
    const map = (await clockMap(reader(b), b.length))!;
    expect(map.segments.length).toBe(3);
    expect(map.duration).toBeGreaterThan(290);
    expect(map.duration).toBeLessThan(301);
    const place = await findTime(map, 150, reader(b), b.length);
    expect(place.byte / 2048 / 10).toBeGreaterThan(146);
    expect(place.byte / 2048 / 10).toBeLessThan(151);
  });
});
