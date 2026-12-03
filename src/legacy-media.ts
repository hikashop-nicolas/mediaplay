// AVI, WMV/WMA (ASF) and MPEG (MPG, VOB): formats no browser opens, decoded by libav in a worker
// and drawn here.
//
// createLegacyMedia returns a <canvas> dressed as a media element: the same properties, methods
// and events, so the player's controls, subtitles and queue drive it without knowing. The sound
// is the clock and each picture is drawn when the clock reaches it.

import { Deinterlacer, DeinterlaceChoice } from "./deinterlace";
import { TimeStretcher } from "./time-stretch";

const AVI = [0x52, 0x49, 0x46, 0x46]; // RIFF
const ASF = [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11];
/** How far ahead sound is handed to the audio graph, in seconds. Hidden pages get one timer a second. */
const SCHEDULE_AHEAD = 1.2;
const SCHEDULE_AHEAD_HIDDEN = 2.4;
/** Sound timestamps this close to where the last piece ended are played on from it, gapless. */
const JOIN = 0.08;

/** Do these first bytes start an AVI, ASF or MPEG program stream (or bare MPEG video)? */
export function isLegacyHeader(b: Uint8Array): boolean {
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3)) return true;
  if (ASF.every((v, i) => b[i] === v)) return true;
  return AVI.every((v, i) => b[i] === v) && String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0) === "AVI";
}

/** MPEG transport stream: a sync byte every 188 bytes (192 in .m2ts). Browsers and the remuxer play
 *  some of these, so they come here only when named .mpg, or when everything else has failed. */
export async function isTransportStream(blob: Blob): Promise<boolean> {
  const b = new Uint8Array(await blob.slice(0, 580).arrayBuffer());
  return [[0, 188], [4, 192]].some(([at, step]) => [0, 1, 2].every((i) => b[at! + i * step!] === 0x47));
}

export async function isLegacyBlob(blob: Blob): Promise<boolean> {
  return isLegacyHeader(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
}

/** Does the name or MIME type promise such a file? Cheap and synchronous; the bytes decide later. */
export function looksLegacy(mime: string, filename = ""): boolean {
  if (/^audio\/x-ms-wma$/i.test(mime)) return true;
  if (/^video\/(x-msvideo|avi|msvideo|vnd\.avi|x-ms-wmv|x-ms-asf|x-ms-wm|mpeg|mp2p|dvd)$/i.test(mime)) return true;
  return !mime.startsWith("audio/") && /\.(avi|wmv|asf|mpe?g|mpe|vob|m2v)$/i.test(filename);
}

/**
 * Time from a clock that ticks coarsely. Phones report the audio clock in steps of 80 ms or more,
 * which would skip every second picture: run on performance.now() and follow the clock gently.
 */
export class SmoothClock {
  private offset: number | null = null;
  private last = 0;

  reset(): void {
    this.offset = null;
  }

  read(clock: number, now: number): number {
    if (this.offset === null) {
      this.offset = clock - now;
      this.last = clock;
    } else if (clock !== this.last) {
      const error = clock - now - this.offset;
      this.offset += Math.abs(error) > 0.15 ? error : error * 0.1;
      this.last = clock;
    }
    return now + this.offset;
  }
}

/** Where a piece of sound goes, given where the previous one ended (both on the same clock). */
export function placeSound(at: number, end: number | null): { start: number } | "drop" {
  if (end === null) return { start: at };
  if (Math.abs(at - end) < JOIN) return { start: end };
  return at < end ? "drop" : { start: at }; // late ones overlap what is already queued
}

interface Picture { t: number; f: VideoFrame }
interface Sound { t: number; rate: number; p: Float32Array<ArrayBuffer>[] }
type FromWorker =
  | { k: "open"; duration: number; width: number; height: number; video: string; audios: string[] }
  | { k: "v"; g: number; t: number; f: VideoFrame }
  | { k: "a"; g: number; t: number; rate: number; p: Float32Array<ArrayBuffer>[] }
  | { k: "eof"; g: number; t: number | null }
  | { k: "warn" | "err"; m: string };

/** What the player needs beyond a media element. */
export interface LegacyControls {
  /** Codec names of the sound tracks; empty until `loadedmetadata`. */
  audioTracks(): string[];
  selectAudio(index: number): void;
  /** Whether pictures are deinterlaced, and the person's say in it. */
  readonly deinterlace: DeinterlaceChoice;
  /** Draw the current picture again, after that choice changed. */
  repaint(): void;
  /** What is being heard, for the visualiser. Null until there is sound. */
  analyser(): AnalyserNode | null;
  destroy(): void;
}

class LegacyEngine implements LegacyControls {
  readonly canvas = document.createElement("canvas");
  private readonly g2 = this.canvas.getContext("2d");
  private worker: Worker | null = null;
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private tap: AnalyserNode | null = null;
  readonly deinterlace = new DeinterlaceChoice();
  private weaver: Deinterlacer | null | undefined; // undefined: not tried yet
  private clock = new SmoothClock();
  private dead = false;

  private pictures: Picture[] = [];
  private sounds: Sound[] = [];
  private nodes = new Set<AudioBufferSourceNode>();
  private stretcher: TimeStretcher | null = null;
  private soundEnd: number | null = null; // audio clock, end of the last piece scheduled
  private heardEnd = 0; // media time of the same

  private gen = 0;
  private shown = 0;
  private shownT = 0;
  private drewFirst = false;
  private anchored = false;
  private anchorClock = 0;
  private anchorMedia = 0;
  private pos = 0;
  private frozen = false;
  private eof = false;
  private lastTick = 0;

  private tracks: string[] = [];
  private duration = NaN;
  private paused = true;
  private ended = false;
  private seeking = false;
  private volume = 1;
  private muted = false;
  private rate = 1;
  private wantsPlay = false;
  private autoplay = false;
  private loop = false;
  private readyState = 0;
  private opened = false;
  private hasVideo = true;
  private width = 0;
  private height = 0;

  private raf = 0;
  private timer = 0;
  private readonly onVisibility = () => this.visibility();

  constructor(private readonly blob: Blob, private readonly base: string, private readonly soundOnly: boolean) {
    this.dress();
    void this.open();
  }

  // --- the media element face ---------------------------------------------------------

  private dress(): void {
    const c = this.canvas;
    c.className = "ot-media-canvas";
    const get = (name: string, g: () => unknown, s?: (v: never) => void) =>
      Object.defineProperty(c, name, { configurable: true, get: g, set: s ?? (() => undefined) });
    get("currentTime", () => this.now(), (v: number) => this.seek(v));
    get("duration", () => this.duration);
    get("paused", () => this.paused);
    get("ended", () => this.ended);
    get("seeking", () => this.seeking);
    get("readyState", () => this.readyState);
    get("videoWidth", () => this.width);
    get("videoHeight", () => this.height);
    get("autoplay", () => this.autoplay, (v: boolean) => (this.autoplay = v));
    get("loop", () => this.loop, (v: boolean) => (this.loop = v));
    get("volume", () => this.volume, (v: number) => this.setVolume(Math.min(1, Math.max(0, v)), this.muted));
    get("muted", () => this.muted, (v: boolean) => this.setVolume(this.volume, !!v));
    get("playbackRate", () => this.rate, (v: number) => this.setRate(v));
    get("buffered", () => {
      const end = this.pictures.at(-1)?.t;
      return { length: end === undefined ? 0 : 1, start: () => this.now(), end: () => end ?? 0 };
    });
    const methods = { play: () => this.play(), pause: () => this.pause(), load: () => undefined, canPlayType: () => "" };
    for (const [name, value] of Object.entries(methods)) Object.defineProperty(c, name, { configurable: true, value });
  }

  private emit(type: string): void {
    if (!this.dead) this.canvas.dispatchEvent(new Event(type));
  }

  // --- opening --------------------------------------------------------------------------

  private async open(): Promise<void> {
    const known = (await isLegacyBlob(this.blob).catch(() => false)) || (await isTransportStream(this.blob).catch(() => false));
    if (!known || (!this.soundOnly && typeof VideoFrame === "undefined")) return this.fail("not a format this decodes");
    if (this.dead) return;
    const w = new Worker(new URL("video-worker.mjs", this.base), { type: "module" });
    this.worker = w;
    w.onerror = (e) => this.fail(e.message || "the decoder did not load");
    w.onmessage = ({ data }: MessageEvent<FromWorker>) => this.receive(data);
    w.postMessage({ k: "open", file: this.blob, soundOnly: this.soundOnly });
  }

  private fail(message: string): void {
    if (this.dead) return;
    console.warn("[mediaplay:legacy]", message);
    this.worker?.terminate();
    this.worker = null;
    // Deferred: the player attaches its error handler after creating us.
    window.setTimeout(() => this.emit("error"));
  }

  private receive(m: FromWorker): void {
    if (this.dead) {
      if (m.k === "v") m.f.close();
      return;
    }
    if (m.k === "v") {
      if (m.g !== this.gen) m.f.close();
      else {
        this.pictures.push(m);
        if (m.t > this.duration) this.setDuration(m.t); // it was an estimate
      }
    } else if (m.k === "a") {
      if (m.g === this.gen) this.sounds.push(m);
    } else if (m.k === "eof") {
      if (m.g !== this.gen) return;
      this.eof = true;
      if (!(this.duration > 0) && m.t !== null) this.setDuration(m.t);
    } else if (m.k === "open") {
      this.opened = true;
      this.tracks = m.audios;
      this.hasVideo = !!m.video;
      this.size(m.width, m.height);
      if (m.audios.length) {
        this.ctx = new AudioContext();
        this.gain = this.ctx.createGain();
        this.tap = this.ctx.createAnalyser();
        this.gain.connect(this.tap);
        this.tap.connect(this.ctx.destination);
        this.setVolume(this.volume, this.muted);
      }
      this.readyState = 1;
      this.setDuration(m.duration > 0 ? m.duration : NaN);
      this.emit("loadedmetadata");
      if (!this.hasVideo) {
        this.canvas.hidden = true;
        this.readyState = 4;
        this.emit("loadeddata");
        this.emit("canplay");
      }
      document.addEventListener("visibilitychange", this.onVisibility);
      this.timer = window.setInterval(() => document.hidden && this.tick(), 250);
      const loop = () => {
        this.tick();
        this.raf = requestAnimationFrame(loop);
      };
      loop();
      if (document.hidden) this.visibility();
      if (this.autoplay || this.wantsPlay) void this.play().catch(() => undefined);
    } else if (m.k === "err") {
      this.fail(m.m);
    } else console.warn("[mediaplay:legacy]", m.m);
  }

  private setDuration(d: number): void {
    this.duration = d;
    this.emit("durationchange");
  }

  private size(w: number, h: number): void {
    if (!w || !h || (w === this.width && h === this.height)) return;
    this.width = this.canvas.width = w;
    this.height = this.canvas.height = h;
    this.emit("resize");
  }

  // --- the clock --------------------------------------------------------------------------

  private clockNow(): number {
    const p = performance.now() / 1000;
    return this.ctx ? this.clock.read(this.ctx.currentTime, p) : p;
  }

  private latency(): number {
    return this.ctx ? this.ctx.outputLatency || this.ctx.baseLatency || 0 : 0;
  }

  private now(): number {
    if (!this.anchored || this.paused || this.frozen) return this.pos;
    const t = Math.max(this.anchorMedia, this.anchorMedia + (this.clockNow() - this.anchorClock - this.latency()) * this.rate);
    return this.duration > 0 ? Math.min(t, this.duration) : t;
  }

  private running(): boolean {
    return !this.ctx || this.ctx.state === "running";
  }

  /** Stop the clock where it is; what is already scheduled waits with it. */
  private hold(): void {
    this.pos = this.now();
    if (!this.ctx) this.anchored = false;
    else void this.ctx.suspend();
    this.clock.reset();
  }

  // --- what a media element does -------------------------------------------------------

  private async play(): Promise<void> {
    if (this.dead) return;
    this.wantsPlay = true;
    if (!this.opened) return; // starts once the file is open
    if (this.ended) this.seek(0);
    if (!this.paused) return;
    if (this.ctx && this.ctx.state !== "running") {
      // Browsers start sound only after a click or key; without one, stay paused like they do.
      await Promise.race([this.ctx.resume().catch(() => undefined), new Promise((r) => window.setTimeout(r, 500))]);
      if (this.dead || !this.wantsPlay) return;
      if (!this.running()) {
        // The pending resume() would start the clock later with nobody playing.
        void this.ctx.suspend();
        this.emit("pause");
        throw new DOMException("play() needs a user gesture", "NotAllowedError");
      }
    }
    if (!this.paused) return;
    this.clock.reset();
    this.paused = false;
    this.frozen = false;
    this.emit("play");
    this.emit("playing");
  }

  private pause(): void {
    this.wantsPlay = false;
    if (this.paused) return;
    this.hold();
    this.paused = true;
    this.emit("timeupdate");
    this.emit("pause");
  }

  private seek(t: number): void {
    const max = this.duration > 0 ? this.duration : Infinity;
    this.ended = false;
    this.restartAt(Math.min(max, Math.max(0, Number.isFinite(t) ? t : 0)));
    this.seeking = true;
    this.emit("seeking");
    this.emit("timeupdate");
  }

  /** Throw away what is queued and decode from `t`. */
  private restartAt(t: number): void {
    this.stopSound();
    for (const p of this.pictures) p.f.close();
    this.pictures = [];
    this.sounds = [];
    this.anchored = false;
    this.eof = false;
    this.pos = t;
    this.shown = 0;
    this.drewFirst = false;
    // A buffering pause suspended the clock; this fresh start ends it.
    if (this.frozen) {
      this.frozen = false;
      if (!this.paused) void this.ctx?.resume();
    }
    this.worker?.postMessage({ k: "seek", g: ++this.gen, t });
  }

  private setRate(r: number): void {
    if (!(r > 0) || r === this.rate) return;
    const t = this.now();
    this.rate = r;
    if (this.opened && !this.ended) this.restartAt(t);
    this.emit("ratechange");
  }

  private setVolume(volume: number, muted: boolean): void {
    const changed = volume !== this.volume || muted !== this.muted;
    this.volume = volume;
    this.muted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : volume;
    if (changed) this.emit("volumechange");
  }

  analyser(): AnalyserNode | null {
    return this.tap;
  }

  audioTracks(): string[] {
    return this.tracks;
  }

  repaint(): void {
    if (this.opened && this.paused) this.seek(this.now());
  }

  selectAudio(index: number): void {
    const t = this.now();
    this.worker?.postMessage({ k: "audio", i: index });
    this.restartAt(t);
  }

  /** A hidden page keeps its sound: pictures are not decoded for nobody. */
  private visibility(): void {
    this.worker?.postMessage({ k: "hide", on: document.hidden });
    if (!document.hidden && this.opened && !this.ended && this.hasVideo) this.restartAt(this.now());
  }

  // --- sound ------------------------------------------------------------------------------

  private stopSound(): void {
    for (const n of this.nodes) {
      n.onended = null;
      n.stop();
      n.disconnect();
    }
    this.nodes.clear();
    this.stretcher = null;
    this.soundEnd = null;
  }

  private scheduleSound(): void {
    const ctx = this.ctx;
    if (!ctx || !this.gain) return;
    const ahead = document.hidden ? SCHEDULE_AHEAD_HIDDEN : SCHEDULE_AHEAD;
    while (this.sounds.length) {
      const s = this.sounds[0]!;
      const at = this.anchorClock + (s.t - this.anchorMedia) / this.rate;
      if (at - ctx.currentTime > ahead) return;
      this.sounds.shift();
      const length = s.p[0]!.length / s.rate;
      this.heardEnd = s.t + length;
      let data = s.p;
      let start: number;
      let skip = 0;
      if (this.rate === 1) {
        const place = placeSound(at, this.soundEnd);
        if (place === "drop") continue;
        start = place.start;
        skip = Math.max(0, Math.max(this.anchorClock, ctx.currentTime) - start);
        if (skip >= length) {
          this.soundEnd = start + length;
          continue;
        }
      } else {
        // Speed without pitch: pieces join up, so only the first one is placed by its time.
        if (!this.stretcher && s.t < this.anchorMedia - length) continue;
        this.stretcher ??= new TimeStretcher(s.p.length, s.rate, this.rate);
        const out = this.stretcher.push(s.p);
        if (!out) continue;
        data = out;
        start = Math.max(this.soundEnd ?? this.anchorClock, ctx.currentTime);
      }
      const b = ctx.createBuffer(data.length, data[0]!.length, s.rate);
      for (const [c, p] of data.entries()) b.copyToChannel(p, c);
      const n = ctx.createBufferSource();
      n.buffer = b;
      n.connect(this.gain);
      n.onended = () => this.nodes.delete(n);
      n.start(start + skip, skip);
      this.nodes.add(n);
      this.soundEnd = start + b.duration;
    }
  }

  // --- pictures -------------------------------------------------------------------------

  private draw(p: Picture): void {
    this.size(p.f.displayWidth, p.f.displayHeight);
    const { displayWidth: w, displayHeight: h } = p.f;
    let picture: CanvasImageSource = p.f;
    if (this.deinterlace.wanted(p.f, w, h, performance.now())) {
      this.weaver ??= this.weaver === undefined ? Deinterlacer.create() : null;
      if (this.weaver?.draw(p.f, w, h, p.t)) picture = this.weaver.canvas;
    }
    this.g2?.drawImage(picture, 0, 0, this.canvas.width, this.canvas.height);
    p.f.close();
    this.shownT = p.t;
    this.drewFirst = true;
    if (this.readyState < 4) {
      this.readyState = 4;
      this.emit("loadeddata");
      this.emit("canplay");
    }
    this.settleSeek();
  }

  private settleSeek(): void {
    if (!this.seeking) return;
    this.seeking = false;
    this.emit("seeked");
    this.emit("timeupdate");
  }

  private tick(): void {
    if (this.dead || !this.opened) return;
    const hidden = document.hidden;
    if (!this.drewFirst && this.pictures.length) {
      this.draw(this.pictures.shift()!); // the place asked for, at once, even paused
      this.shown++;
    } else if (!this.drewFirst && (this.eof || hidden || (!this.hasVideo && this.sounds.length))) this.settleSeek();

    const queued = this.sounds.reduce((d, s) => d + s.p[0]!.length / s.rate, 0);
    if (!this.paused && !this.anchored && this.running()) {
      // Plenty of pictures and still no sound: the file has a silent stretch here.
      const sound = !this.ctx || queued > 0.2 || this.eof || this.pictures.length >= 40;
      const picture = hidden || !this.hasVideo || this.eof || (this.drewFirst && this.pictures.length >= 2) || queued > 4;
      if (sound && picture) {
        this.anchored = true;
        this.anchorMedia = this.pos;
        this.clock.reset();
        this.anchorClock = this.clockNow() + (this.ctx ? 0.06 : 0);
        this.soundEnd = null;
        this.heardEnd = this.pos;
      }
    }

    if (!this.paused && this.frozen) {
      // Refilled: let the clock go on from where it stopped.
      if (this.eof || this.pictures.length >= 6 || queued > (this.hasVideo ? 4 : 0.5)) {
        this.frozen = false;
        this.clock.reset();
        void this.ctx?.resume();
        this.emit("playing");
      }
    } else if (!this.paused && this.anchored && this.running()) {
      this.scheduleSound();
      const t = this.now();
      let next: Picture | null = null;
      while (this.pictures.length && this.pictures[0]!.t <= t + 0.008) {
        next?.f.close();
        next = this.pictures.shift()!;
        this.shown++;
      }
      if (next) this.draw(next);
      const soundLeft = this.ctx ? Math.max(0, this.heardEnd - t) + queued : 0;
      if (this.eof && !this.pictures.length && !this.sounds.length && !this.nodes.size) this.finish(t);
      else if (!hidden && !this.eof && !this.pictures.length && (!this.hasVideo || t - this.shownT > 0.3) && soundLeft < (this.hasVideo ? 0.2 : 0.05)) {
        this.hold(); // the decoder fell behind: wait for it rather than run away
        this.frozen = true;
        this.emit("waiting");
      }
      if (performance.now() - this.lastTick > 240) {
        this.lastTick = performance.now();
        this.emit("timeupdate");
        this.emit("progress");
      }
    }
    this.worker?.postMessage({ k: "pos", g: this.gen, shown: this.shown, t: this.now() });
  }

  private finish(t: number): void {
    if (this.loop) return this.restartAt(0);
    this.pos = this.duration > 0 ? this.duration : t;
    this.anchored = false;
    this.paused = true;
    this.wantsPlay = false;
    this.ended = true;
    void this.ctx?.suspend();
    this.emit("timeupdate");
    this.emit("pause");
    this.emit("ended");
  }

  destroy(): void {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    window.clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.worker?.terminate();
    this.worker = null;
    this.stopSound();
    for (const p of this.pictures) p.f.close();
    this.pictures = [];
    this.weaver?.destroy();
    void this.ctx?.close().catch(() => undefined);
  }
}

/** Such a file as a media element (a canvas with the same face), plus what it can do extra. */
export function createLegacyMedia(blob: Blob, libavBase: string, soundOnly = false): { media: HTMLMediaElement; controls: LegacyControls } {
  const engine = new LegacyEngine(blob, libavBase.endsWith("/") ? libavBase : `${libavBase}/`, soundOnly);
  return { media: engine.canvas as unknown as HTMLMediaElement, controls: engine };
}
