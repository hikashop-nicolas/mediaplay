import { describe, expect, it } from "vitest";
import { isLegacyHeader, looksLegacy, placeSound, SmoothClock } from "./legacy-media";

const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

describe("recognising AVI and WMV", () => {
  it("goes by the first bytes", () => {
    expect(isLegacyHeader(bytes("RIFF\x10\x00\x00\x00AVI LIST"))).toBe(true);
    expect(isLegacyHeader(bytes("RIFF\x10\x00\x00\x00WAVEfmt "))).toBe(false);
    expect(isLegacyHeader(Uint8Array.of(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9))).toBe(true);
    expect(isLegacyHeader(new Uint8Array(0))).toBe(false);
  });

  it("guesses from the name or type, never for sound", () => {
    expect(looksLegacy("video/x-msvideo")).toBe(true);
    expect(looksLegacy("", "Film.AVI")).toBe(true);
    expect(looksLegacy("audio/x-ms-wma", "song.wmv")).toBe(false);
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
