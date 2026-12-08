// What keeps a player from outliving itself, and a picture from freezing under live sound.

/** The parts of a media element these helpers touch, so tests can hand in a stand-in. */
export interface ReleasableMedia {
  pause(): void;
  removeAttribute(name: string): void;
  load(): void;
}

/**
 * Stop an element and let go of its source. Taking it out of the page pauses it only later, and
 * anything still pending (a conversion, a track switch) could give it a source and start it again.
 */
export function releaseMedia(m: ReleasableMedia): void {
  try {
    m.pause();
    m.removeAttribute("src");
    m.load(); // drops the decoder and the buffered data now, not at garbage collection
  } catch {
    /* already gone */
  }
}

export interface WatchedVideo {
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking: boolean;
  readonly readyState: number;
  readonly currentTime: number;
  readonly playbackRate: number;
  getVideoPlaybackQuality?(): { totalVideoFrames: number; droppedVideoFrames: number };
}

/** Media seconds that pass with no new picture before the decoder is restarted. */
export const STALL_SECONDS = 4;
/** Wall-clock wait after a restart; it doubles while restarts follow each other (a still scene in
 *  a variable frame rate file has no new pictures either), and resets once pictures flow again. */
export const NUDGE_COOLDOWN_MS = 15000;
const FLOWING_SECONDS = 30;

/**
 * Notices a picture that stopped while the sound goes on: the clock runs and no frame is shown.
 * `check` is called about once a second; true means restart the decoder (seek to where it is).
 */
export class PictureWatch {
  private frames = -1;
  private since = 0; // media time of the last new frame
  private lastNudge = -Infinity;
  private nudges = 0;
  private flowingSince = -1; // media time pictures started flowing without a stall

  constructor(private readonly v: WatchedVideo) {}

  /** Forget what was seen: after a seek, a hidden spell or a new source. */
  reset(): void {
    this.frames = -1;
  }

  check(now: number, visible: boolean): boolean {
    const v = this.v;
    const q = v.getVideoPlaybackQuality?.();
    // Hidden pages stop decoding pictures on purpose, and a paused or loading clock proves nothing.
    if (!q || !visible || v.paused || v.ended || v.seeking || v.readyState < 3 || !(v.playbackRate > 0)) {
      this.reset();
      return false;
    }
    const shown = q.totalVideoFrames - q.droppedVideoFrames;
    if (this.frames < 0 || shown !== this.frames || v.currentTime < this.since) {
      if (this.frames < 0 || v.currentTime < this.since) this.flowingSince = v.currentTime;
      else if (v.currentTime - this.flowingSince >= FLOWING_SECONDS) this.nudges = 0;
      this.frames = shown;
      this.since = v.currentTime;
      return false;
    }
    if (v.currentTime - this.since < STALL_SECONDS) return false;
    this.flowingSince = v.currentTime;
    if (now - this.lastNudge < NUDGE_COOLDOWN_MS * 2 ** Math.min(this.nudges, 3)) return false;
    this.lastNudge = now;
    this.nudges++;
    this.reset();
    return true;
  }
}
