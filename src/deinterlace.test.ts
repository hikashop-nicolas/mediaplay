import { describe, expect, it } from "vitest";
import { DeinterlaceChoice } from "./deinterlace";

describe("deinterlace auto mode", () => {
  /** A choice whose comb finder answers `combs()` and counts its looks. */
  function setup(combs: () => boolean): { choice: DeinterlaceChoice; looks: () => number } {
    let n = 0;
    const choice = new DeinterlaceChoice(() => ({ combed: () => (n++, combs()) }));
    return { choice, looks: () => n };
  }

  /** Plays 1080-line video at 25 frames a second from `start` ms for `seconds`; true if the last picture was deinterlaced. */
  function play(choice: DeinterlaceChoice, seconds: number, start = 0): boolean {
    let wanted = false;
    for (let t = start; t < start + seconds * 1000; t += 40) wanted = choice.wanted({} as CanvasImageSource, 1920, 1080, t);
    return wanted;
  }

  it("looks less and less often at a clean picture, but never stops", () => {
    const { choice, looks } = setup(() => false);
    play(choice, 60);
    const firstMinute = looks();
    expect(firstMinute).toBeLessThan(15); // twice a second would be 120
    play(choice, 600, 60_000);
    // then about every 30 s
    expect(looks() - firstMinute).toBeGreaterThanOrEqual(18);
    expect(looks() - firstMinute).toBeLessThanOrEqual(21);
  });

  it("turns on when combs appear after a long clean opening", () => {
    let combs = false;
    const { choice } = setup(() => combs);
    expect(play(choice, 120)).toBe(false);
    combs = true;
    expect(play(choice, 31, 120_000)).toBe(true);
  });
});
