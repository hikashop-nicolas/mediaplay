import { describe, expect, it } from "vitest";
import { NUDGE_COOLDOWN_MS, PictureWatch, STALL_SECONDS, releaseMedia, type WatchedVideo } from "./lifecycle";

describe("releaseMedia", () => {
  it("pauses, drops the source and reloads, in that order", () => {
    const calls: string[] = [];
    releaseMedia({ pause: () => calls.push("pause"), removeAttribute: (n) => calls.push(`remove ${n}`), load: () => calls.push("load") });
    expect(calls).toEqual(["pause", "remove src", "load"]);
  });
  it("does not throw on an element that is already gone", () => {
    expect(() => releaseMedia({ pause: () => { throw new Error("gone"); }, removeAttribute: () => undefined, load: () => undefined })).not.toThrow();
  });
});

/** A video whose clock and frame counter the test moves by hand. */
function video(): WatchedVideo & { frames: number; dropped: number; tick(secs: number, frames: boolean): void } {
  const v = {
    paused: false,
    ended: false,
    seeking: false,
    readyState: 4,
    currentTime: 0,
    playbackRate: 1,
    frames: 0,
    dropped: 0,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: v.frames, droppedVideoFrames: v.dropped }),
    tick(secs: number, frames: boolean) {
      v.currentTime += secs;
      if (frames) v.frames += Math.round(secs * 30);
    },
  };
  return v;
}

/** Run the watch once a second for `secs` seconds; the wall clocks of the nudges it asked for. */
function run(w: PictureWatch, v: ReturnType<typeof video>, from: number, secs: number, frames: boolean, visible = true): number[] {
  const nudges: number[] = [];
  for (let s = 1; s <= secs; s++) {
    v.tick(1, frames);
    const now = (from + s) * 1000;
    if (w.check(now, visible)) nudges.push(now);
  }
  return nudges;
}

describe("PictureWatch", () => {
  it("leaves a picture that keeps moving alone", () => {
    const v = video();
    expect(run(new PictureWatch(v), v, 0, 600, true)).toEqual([]);
  });

  it("restarts the decoder once the clock runs on without pictures", () => {
    const v = video();
    const w = new PictureWatch(v);
    run(w, v, 0, 10, true);
    const nudges = run(w, v, 10, STALL_SECONDS + 1, false);
    expect(nudges).toHaveLength(1);
  });

  it("counts dropped frames as not shown", () => {
    const v = video();
    const w = new PictureWatch(v);
    run(w, v, 0, 10, true);
    let nudged = false;
    for (let s = 1; s <= 6; s++) {
      v.currentTime += 1;
      v.frames += 30;
      v.dropped += 30; // decoded, never shown
      nudged ||= w.check((10 + s) * 1000, true);
    }
    expect(nudged).toBe(true);
  });

  it("waits longer each time a restart did not help, and starts afresh once pictures flow", () => {
    const v = video();
    const w = new PictureWatch(v);
    run(w, v, 0, 10, true);
    const stuck = run(w, v, 10, 200, false);
    const gaps = stuck.slice(1).map((t, i) => t - stuck[i]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(NUDGE_COOLDOWN_MS * 2);
    expect(gaps[1]).toBeGreaterThanOrEqual(NUDGE_COOLDOWN_MS * 4);
    run(w, v, 210, 40, true); // recovered for good
    expect(run(w, v, 250, STALL_SECONDS + 1, false)).toHaveLength(1);
  });

  it("says nothing while hidden, paused, seeking or loading", () => {
    for (const set of [
      (v: ReturnType<typeof video>) => (v.paused = true),
      (v: ReturnType<typeof video>) => (v.seeking = true),
      (v: ReturnType<typeof video>) => (v.readyState = 2),
      (v: ReturnType<typeof video>) => (v.playbackRate = 0),
    ]) {
      const v = video();
      const w = new PictureWatch(v);
      run(w, v, 0, 5, true);
      set(v);
      expect(run(w, v, 5, 30, false)).toEqual([]);
    }
    const v = video();
    const w = new PictureWatch(v);
    run(w, v, 0, 5, true);
    expect(run(w, v, 5, 30, false, false)).toEqual([]);
    // Back on screen, the hidden spell itself is not taken for a stall.
    expect(run(w, v, 35, 2, true)).toEqual([]);
  });

  it("does not take a seek backwards for a stall", () => {
    const v = video();
    const w = new PictureWatch(v);
    run(w, v, 0, 20, true);
    v.currentTime = 2;
    expect(run(w, v, 20, 3, true)).toEqual([]);
  });
});
