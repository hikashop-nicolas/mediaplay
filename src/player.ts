import { decodeSubtitleBytes, extractMkvInfo, extractMkvInfoFromBlob, readMkvHeader, subtitleFileToVtt, type MkvAudioTrack, type MkvInfo } from "./mkv";
import type { DirectAudioInfo } from "./synced-audio";
import { strings, type MediaStrings } from "./i18n";
import type { SyncedAudioHandle } from "./synced-audio";
import { registerAlacDecoder, setAlacBase } from "./alac-decoder";
import type { Thumbnailer } from "./thumbs";
import { Visualizer, type VisualMode } from "./visualizer";
import { cueChaptersFor, decodeCue } from "./cue";
import { chapterAt, commentChapters, readChapters, type Chapter } from "./chapters";
import { Deinterlacer, DeinterlaceChoice, mayBeInterlaced, type DeinterlaceMode } from "./deinterlace";
import { linesFromVtt, lrcToVtt, lyricAt, parseLrc, type LyricLine } from "./lrc";
import { fingerprint, placeToKeep, recallFile, rememberFile } from "./resume";
import { PictureWatch, releaseMedia } from "./lifecycle";
import { createLegacyMedia, isLegacyBlob, isTransportStream, looksLegacy, type LegacyControls } from "./legacy-media";

// Matroska audio CodecID -> a MIME to probe the browser with. Only the codecs a browser
// might refuse (the Dolby / DTS family) need probing; everything else (AAC, MP3, Opus,
// Vorbis, FLAC, PCM) plays. When the browser lacks one of these decoders, an in-memory
// transcode can't rescue it either: WebCodecs shares the same platform decoders, so it
// would fail to decode the source too. Hence we detect and inform rather than transcode.
const AUDIO_PROBE: Record<string, string> = {
  A_EAC3: 'audio/mp4; codecs="ec-3"',
  A_AC3: 'audio/mp4; codecs="ac-3"',
  A_DTS: 'audio/mp4; codecs="dtsc"',
  A_TRUEHD: "audio/true-hd",
  A_MLP: "audio/mlp",
};

/** True when the browser has no decoder for this Matroska audio codec (video still plays silently). */
function browserLacksAudioCodec(codec: string, probe: HTMLMediaElement): boolean {
  const mime = AUDIO_PROBE[codec.toUpperCase()];
  return mime ? probe.canPlayType(mime) === "" : false;
}

// Read-only audio/video player. Plays the bytes via a blob URL in a <video> or <audio>
// element (chosen by MIME). Codec support is whatever the platform browser provides; when
// direct playback fails, the file is remuxed in memory (mediabunny, lazy chunk) into a
// container the browser accepts — no re-encode, the document bytes stay untouched — and
// only if that also fails does the clear "not supported" message show.
// Player shortcuts: space/K play-pause, F fullscreen (video), M mute, arrows seek/volume,
// Home/End jump; handled on the wrapper so they work wherever focus sits in the player.

const STYLE_ID = "mediaplay-style";

/** The file to play. */
export interface MediaSource {
  /** The media, ideally as a disk-backed Blob/File so playback, remux and extraction read it
   * on demand instead of holding the whole (multi-GB) file in RAM. `bytes` is still accepted
   * for callers that already have the data in memory; provide one or the other. */
  blob?: Blob;
  bytes?: Uint8Array;
  /** A web address to stream instead, for a source that is not a file. The browser's own bar
   * drives it, and there are no subtitle tracks, thumbnails or visualiser: those read the bytes. */
  url?: string;
  /** MIME type; decides <audio> vs <video> and seeds the blob type. */
  mime?: string;
  /** File name (currently informational; reserved for future export naming). */
  filename?: string;
  /** Subtitle or lyrics files that belong to it (same name, beside it); the first one shows. */
  sidecars?: readonly SidecarFile[];
  /** Its chapters, when the host knows better than the file does. */
  chapters?: readonly Chapter[];
}

export interface SidecarFile {
  name: string;
  load: () => Promise<Blob>;
}

/** How much libass output to keep rendered ahead of the picture, in MiB. */
const RENDER_AHEAD_MIB = 30;

/** The part of the libass renderer we drive by hand: its time offset. */
interface OctopusTiming {
  timeOffset: number;
}

/** Where the libass (SubtitlesOctopus) worker + fallback font are served from. */
export interface LibassAssets {
  /** Same-origin URL of subtitles-octopus-worker.js (its .wasm sits beside it). */
  workerUrl?: string;
  /** URL of the Latin fallback font (default.woff2). */
  fontUrl?: string;
  /** Extra font URLs for libass (e.g. a CJK font); merged with any fonts embedded in the file. */
  fonts?: string[];
}

/** A font file handed to libass at runtime (see MediaPlayerHandle.setSubtitleFonts). */
export interface SubtitleFont {
  /** Stable key for this file (e.g. "Lobster 700 italic"); unchanged keys are not reloaded. */
  name: string;
  /** Plain TTF/OTF/TTC bytes; libass matches the family names inside the file. */
  data: Uint8Array;
  mime?: string;
}

export interface MediaPlayerOptions {
  /** Called with a human-readable message when playback fails irrecoverably. */
  onError?: (message: string) => void;
  /** Override individual UI strings (a host with its own translations wins here). */
  strings?: Partial<MediaStrings>;
  /** Libass asset URLs; default to octopus/… relative to document.baseURI. */
  libass?: LibassAssets;
  /** AC-3/E-AC-3 libav decoder assets; `base` is the served dir (default libav/ under baseURI). */
  libav?: { base?: string };
  /** ALAC decoder assets; `base` is the served dir (default alac/ under baseURI). */
  alac?: { base?: string };
  /** Embedded mode (host drives the player, e.g. a subtitle editor): suppress the
   * document-level keyboard shortcuts and the CC/tracks button so the host owns both. */
  embedded?: boolean;
  /** Control bar: ours (default) or the browser's. Ours looks the same everywhere and
   * owns its timeline. Embedded mode defaults to the native bar. */
  controls?: "own" | "native";
  /** Hover previews on our timeline (video, our bar only). Default: on, off when embedded,
   * where the host has its own timeline. */
  thumbnails?: boolean;
  /** Visualiser over an audio file's empty stage. Default: the waveform, off under
   * prefers-reduced-motion; false forces it off, true forces the waveform. The user's own
   * choice in the player, including the frequency bars, is remembered over both. */
  scope?: boolean;
  /** Come back to where a long file was left. Default: on, off when embedded. Kept in this browser. */
  resume?: boolean;
  /** Called each time something starts to be played (in a queue, for each entry), with its element. */
  onMedia?: (media: HTMLMediaElement, isAudio: boolean) => void;
  /** An element to mount into and keep, instead of making one: a queue swaps what plays inside
   * it, so fullscreen survives from one track to the next. Emptied on destroy, never removed. */
  host?: HTMLElement;
  /** Called once the player's controls exist, with what a queue needs to add its own to them. */
  chrome?: (parts: PlayerChrome) => void;
}

/** The pieces of a mounted player a host may add controls to. */
export interface PlayerChrome {
  wrap: HTMLElement;
  stage: HTMLElement;
  /** Our control bar. Null for audio, and when the browser's own bar is in use. */
  bar: HTMLElement | null;
  media: HTMLMediaElement;
  isAudio: boolean;
}

export interface MediaPlayerHandle {
  /** The original document bytes (the player never mutates them). */
  getBytes(): Uint8Array | undefined;
  /** The underlying <video>/<audio> element, for hosts that drive playback (seek,
   * currentTime, play/pause). Undefined until mounted, or for an empty source. */
  getMediaElement(): HTMLMediaElement | undefined;
  /** Show subtitles from raw text (SRT/VTT/ASS/SSA by filename), replacing any previously
   * set with this method. For live preview of an edited document; video sources only. */
  setSubtitleText(content: string, filename: string): void;
  /** Font files for styled (libass) subtitles, replacing the previous set. Fonts embedded in
   * the media file still come first. A running render restarts only when the set changes. */
  setSubtitleFonts(fonts: readonly SubtitleFont[]): void;
  /** Move keyboard focus into the player. */
  focus(): void;
  /** Tear down: stop playback, revoke blob URLs, remove listeners and DOM. */
  destroy(): void;
}

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
    .ot-media { height:100%; overflow:auto; background:#000; position:relative;
      display:flex; align-items:center; justify-content:center; outline:none;
      user-select:none; -webkit-user-select:none; -webkit-tap-highlight-color:transparent; }
    /* Column: the bar sits under the picture, where it needs no tap to appear. In
       fullscreen it goes back to floating over the video, like every player does. */
    .ot-media-stage { position:relative; display:flex; flex-direction:column; max-width:100%; max-height:100%; }
    .ot-media-stage video, .ot-media-canvas { min-height:0; }
    .ot-media video, .ot-media-canvas { max-width:100%; max-height:100%; }
    /* AVI and WMV: pictures we decode ourselves, drawn as a video element would. */
    .ot-media-canvas { display:block; object-fit:contain; background:#000; }
    .ot-media-canvas[hidden] { display:none; }
    /* Deinterlaced pictures, over the video they come from and under its subtitles. */
    .ot-media-deint { position:absolute; z-index:0; object-fit:contain; pointer-events:none; }
    .ot-media-deint[hidden] { display:none; }
    .ot-media-lyrics { box-sizing:border-box; width:520px; max-width:100%; height:min(240px, 34vh); overflow:auto; overscroll-behavior:contain;
      margin-bottom:8px; padding:8px; background:#0b0b0f; border-radius:8px; color:#a8a8b3; font:16px/1.4 system-ui, sans-serif;
      user-select:text; -webkit-user-select:text; }
    .ot-media-lyrics[hidden] { display:none; }
    .ot-media-lyrics button { display:block; width:100%; padding:5px 8px; border:0; border-radius:6px; background:none;
      color:inherit; font:inherit; text-align:center; cursor:pointer; }
    .ot-media-lyrics button[aria-current="true"] { color:#fff; font-weight:700; }
    @media (hover: hover) { .ot-media-lyrics button:hover { background:rgba(255,255,255,0.1); } }
    .ot-media-lyrics button:focus-visible { outline:2px solid #fff; outline-offset:-2px; }
    .ot-media-lyrics p { margin:0; padding:2px 8px; min-height:1.4em; text-align:center; }
    .ot-media-toast button { margin-left:12px; min-height:36px; padding:0 12px; border:1px solid rgba(255,255,255,0.4); border-radius:8px;
      background:none; color:inherit; font:inherit; cursor:pointer; }
    .ot-media-toast button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
    /* One more button than a phone has room for: the timeline moves to a row of its own. */
    .ot-media-bar-full { flex-wrap:wrap; row-gap:2px; min-width:min(320px, 90vw); }
    @container (max-width: 420px) { .ot-media-bar-full .ot-media-timeline { order:-1; flex:1 0 100%; } }
    .ot-media-tick { position:absolute; top:5px; width:2px; height:6px; margin-left:-1px; background:#16161c; pointer-events:none; }
    .ot-media-bar-audio { width:520px; max-width:100%; border-radius:8px; }
    .ot-media-cues { position:absolute; left:4%; right:4%; bottom:60px; z-index:1; pointer-events:none;
      text-align:center; color:#fff; font:600 clamp(15px, 2.6vw, 30px)/1.35 system-ui, sans-serif; text-shadow:0 0 4px #000, 0 1px 2px #000; }
    .ot-media-cues div { white-space:pre-line; }
    /* F fullscreens the whole player (wrap), so the libass canvas and the overlays
       ride along; the video then fills the screen with letterboxing. */
    .ot-media:fullscreen .ot-media-stage { width:100%; height:100%; }
    .ot-media:fullscreen video, .ot-media:fullscreen .ot-media-canvas { width:100%; height:100%; max-width:none; max-height:none; object-fit:contain; }
    /* libass canvas parent: out of the flex flow, pinned to the video's box (octopus
       sets position:relative inline, hence the !important). */
    .ot-media-stage .libassjs-canvas-parent { position:absolute !important; top:0; left:0; z-index:1;
      pointer-events:none; } /* decoration: a tap on a subtitle still reaches the video */
    /* A percentage here would resolve against the stage, which sizes itself from this
       element: the two waited on each other and the player came up empty. */
    .ot-media audio { width:520px; max-width:100%; }
    /* Oscilloscope: same width as the audio element, above it, with its switch over them. */
    .ot-media-scoperow { display:flex; justify-content:flex-end; width:520px; max-width:100%; padding:0 0 6px; }
    /* 44px of height: this is a phone control, and the row has the space for it. */
    .ot-media-vizbtn { display:inline-flex; align-items:center; min-height:44px; padding:0 14px;
      background:rgba(20,20,24,0.85); color:#fff; font:600 13px system-ui, sans-serif;
      border:1px solid rgba(255,255,255,0.25); border-radius:10px; cursor:pointer; }
    /* The state is in the label text, never in the colour alone; the tint only seconds it.
       A filled accent background would put white text at 3.3:1, under the 4.5:1 needed. */
    .ot-media-vizbtn.on { color:#f3a39c; border-color:rgba(243,163,156,0.5); }
    @media (hover: hover) { .ot-media-vizbtn:hover { background:rgba(60,60,70,0.9); } }
    .ot-media-vizbtn:focus-visible { outline:2px solid #fff; outline-offset:2px; }
    .ot-media-scope { display:block; width:520px; max-width:100%; height:140px; margin-bottom:8px;
      background:#0b0b0f; border-radius:8px; }
    .ot-media-scope[hidden] { display:none; }
    .ot-media-msg { color:#bbb; padding:24px; font:14px system-ui, sans-serif; text-align:center; }
    .ot-media-rate { position:absolute; top:14px; right:16px; z-index:1; pointer-events:none;
      background:rgba(20,20,24,0.85); color:#fff; font:600 14px system-ui, sans-serif;
      padding:6px 10px; border-radius:8px; opacity:0; transition:opacity .2s; }
    .ot-media-rate.show { opacity:1; }
    .ot-media-toast { position:absolute; top:14px; left:50%; transform:translateX(-50%); z-index:2;
      max-width:min(80%, 560px); background:rgba(20,20,24,0.9); color:#fff; font:600 13px system-ui, sans-serif;
      padding:8px 14px; border-radius:8px; text-align:center; line-height:1.4; opacity:0; transition:opacity .3s; }
    .ot-media-toast.show { opacity:1; }
    .ot-media-tracksbtn { position:absolute; top:12px; left:14px; z-index:2;
      background:rgba(20,20,24,0.85); color:#fff; font:600 13px system-ui, sans-serif;
      padding:6px 10px; border:1px solid rgba(255,255,255,0.25); border-radius:8px; cursor:pointer;
      transition:opacity .25s; }
    /* Only where a pointer can actually hover: on a touch screen :hover sticks after a
       tap, leaving a grey block on the button that was last pressed. */
    @media (hover: hover) { .ot-media-tracksbtn:hover { background:rgba(50,50,58,0.9); } }
    .ot-media-fsbtn { left:84px; font-size:15px; line-height:1; padding:5px 9px; }
    /* The native button fullscreens the bare video, where the styled-subtitle canvas
       cannot follow; ours fullscreens the whole player instead (only where we can). */
    .ot-media-ownfs video::-webkit-media-controls-fullscreen-button { display:none; }
    /* Fullscreen with an idle mouse: hide our chrome like the native controls do. */
    .ot-media.ot-media-idle { cursor:none; }
    .ot-media.ot-media-idle .ot-media-tracksbtn { opacity:0; pointer-events:none; }
    .ot-media:fullscreen.ot-media-idle .ot-media-bar { opacity:0; pointer-events:none; }
    .ot-media-bar { container-type:inline-size; z-index:2; box-sizing:border-box; width:100%;
      user-select:none; -webkit-user-select:none; -webkit-tap-highlight-color:transparent;
      display:flex; align-items:center; gap:10px; padding:8px 12px; color:#fff;
      font:12px system-ui, sans-serif; transition:opacity .25s; background:#16161c; }
    .ot-media:fullscreen .ot-media-bar { position:absolute; left:0; right:0; bottom:0;
      padding:14px 12px 8px; background:linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0.75)); }
    .ot-media-barbtn { flex:none; background:none; border:0; color:inherit; font:inherit; font-size:15px;
      line-height:1; padding:5px 6px; border-radius:6px; cursor:pointer; }
    @media (hover: hover) { .ot-media-barbtn:hover { background:rgba(255,255,255,0.18); } }
    .ot-media-barbtn svg { display:block; }
    .ot-media-timeline { position:relative; flex:1 1 40px; min-width:40px; height:16px; cursor:pointer; touch-action:none; }
    /* The groove; the played/buffered bars and the knob sit on top of it. */
    .ot-media-timeline::before { content:""; position:absolute; left:0; right:0; top:6px; height:4px;
      border-radius:2px; background:rgba(255,255,255,0.3); }
    .ot-media-buffered, .ot-media-played { position:absolute; left:0; top:6px; height:4px; width:0; border-radius:2px; }
    .ot-media-buffered { background:rgba(255,255,255,0.45); }
    .ot-media-played { background:#e2483d; }
    .ot-media-knob { position:absolute; top:2px; left:0; width:12px; height:12px; margin-left:-6px;
      border-radius:50%; background:#e2483d; }
    .ot-media-barbtn:focus-visible, .ot-media-timeline:focus-visible, .ot-media-vol:focus-visible,
    .ot-media-tracksbtn:focus-visible, .ot-media-bigplay:focus-visible { outline:2px solid #fff; outline-offset:2px; }
    @media (prefers-reduced-motion: reduce) {
      .ot-media-bar, .ot-media-tracksbtn, .ot-media-rate, .ot-media-toast { transition:none; }
    }
    /* Fullscreen: a play/pause target in the middle of the screen, where a thumb is,
       rather than only the small one in the corner of the bar. */
    .ot-media-bigplay { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
      z-index:2; display:none; align-items:center; justify-content:center; width:76px; height:76px;
      padding:0; border:0; border-radius:50%; color:#fff; cursor:pointer;
      background:rgba(20,20,24,0.55); transition:opacity .25s; }
    .ot-media-bigplay svg { width:38px; height:38px; }
    .ot-media:fullscreen:not(.ot-media-idle) .ot-media-bigplay { display:flex; }
    .ot-media-preview[hidden] { display:none; }
    .ot-media-preview { position:absolute; bottom:22px; transform:translateX(-50%); pointer-events:none;
      display:flex; flex-direction:column; align-items:center; gap:3px; padding:4px;
      background:rgba(20,20,24,0.92); border:1px solid rgba(255,255,255,0.25); border-radius:8px; }
    .ot-media-preview canvas { display:block; width:min(160px, 38vw); height:auto; border-radius:4px; background:#000; }
    .ot-media-preview span { font:600 11px system-ui, sans-serif; color:#fff; font-variant-numeric:tabular-nums; }
    .ot-media-clock { flex:none; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .ot-media-volwrap { position:relative; flex:none; display:flex; }
    .ot-media-volpop { position:absolute; bottom:calc(100% + 6px); left:50%; transform:translateX(-50%);
      z-index:3; padding:10px 6px; background:rgba(24,24,30,0.97);
      border:1px solid rgba(255,255,255,0.2); border-radius:10px; }
    .ot-media-volpop[hidden] { display:none; }
    /* Bridges the gap down to the button, so the pointer stays "inside" on its way up. */
    .ot-media-volpop::after { content:""; position:absolute; left:-10px; right:-10px; top:100%; height:14px; }
    /* Vertical slider: writing-mode is the modern way, the appearance is the old fallback. */
    .ot-media-vol { writing-mode:vertical-lr; direction:rtl; -webkit-appearance:slider-vertical;
      width:20px; height:96px; accent-color:#fff; }
    .ot-media-ratebtn { font:600 12px system-ui, sans-serif; font-variant-numeric:tabular-nums; }
    .ot-media-menu { position:absolute; top:44px; left:14px; z-index:3; width:max-content; max-width:min(280px, 80vw);
      background:rgba(24,24,30,0.97); color:#eee; font:13px system-ui, sans-serif;
      border:1px solid rgba(255,255,255,0.2); border-radius:10px; padding:6px; overflow:auto; }
    .ot-media-menu .ot-media-step { display:flex; align-items:center; gap:6px; padding:2px 8px 2px 22px; }
    .ot-media-menu .ot-media-step span { flex:1 1 auto; font-variant-numeric:tabular-nums; }
    .ot-media-menu .ot-media-step button { width:40px; min-height:36px; padding:0; text-align:center; font-size:17px; }
    .ot-media-menu h4 { margin:4px 8px; font-size:11px; text-transform:uppercase; letter-spacing:.4px; color:#9aa; }
    .ot-media-menu button { display:block; width:100%; text-align:left; font:inherit; color:inherit;
      background:none; border:0; border-radius:6px; padding:6px 8px; cursor:pointer; }
    @media (hover: hover) { .ot-media-menu button:hover { background:rgba(255,255,255,0.12); } }
    .ot-media-menu button.on::before { content:"✓ "; }
    .ot-media-menu button:not(.on) { padding-left:22px; }
    /* Anchored to our own bar instead of a floating button: above it, right-aligned. */
    .ot-media-menu.ot-media-menu-up { top:auto; left:auto; bottom:52px; right:14px; }
  `;
  document.head.appendChild(s);
}

const SVG = (body: string) => `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="currentColor">${body}</svg>`;
/** Bar icons, inline so the library stays a single file with no icon font or asset. */
const ICONS = {
  play: SVG('<path d="M8 5v14l11-7z"/>'),
  pause: SVG('<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'),
  volume: SVG('<path d="M4 9v6h3.5L12 19V5L7.5 9H4z"/><path d="M15 8.8a4 4 0 0 1 0 6.4M17.4 6a7 7 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'),
  muted: SVG('<path d="M4 9v6h3.5L12 19V5L7.5 9H4z"/><path d="m15.5 9.5 5 5m0-5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'),
  audio: SVG('<path d="M4 10h2v4H4zm3.5-3h2v10h-2zM11 4h2v16h-2zm3.5 4h2v8h-2zM18 10h2v4h-2z"/>'),
  chapters: SVG('<path d="M6 3h12v18l-6-4-6 4z"/>'),
  lyrics: SVG('<path d="M10 4v9.6A3.5 3.5 0 1 0 12 17V8h5V4zM3 6h5v2H3zm0 4h5v2H3z"/>'),
  fullscreen: SVG('<path d="M4 9V4h5v2H6v3H4zm11-5h5v5h-2V6h-3V4zM4 15h2v3h3v2H4v-5zm14 0h2v5h-5v-2h3v-3z"/>'),
};

const SEEK_STEP = 5; // seconds
const DELAY_STEP = 0.1; // seconds, for subtitle timing
const VOLUME_STEP = 0.05;
const RATE_STEP = 0.2;
const RATE_KEY = "mediaplay.rate"; // playback speed, remembered across files
const SCOPE_KEY = "mediaplay.scope"; // visualiser mode, remembered across files
const SCOPE_MODES = ["scope", "bars", "off"] as const; // what the button cycles through
const SCOPE_COLOUR = "#e2483d"; // the same red as the timeline

/** Rebuild the file keeping only the chosen audio track (stream copy), for audio switching:
 * browsers expose no API to pick among a file's embedded audio tracks. */
async function remuxWithAudioTrack(blob: Blob, keepTrackId: number): Promise<Blob | null> {
  const mb = await import("mediabunny");
  try {
    const input = new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS });
    const target = new mb.BufferTarget();
    const format = new mb.MkvOutputFormat();
    const output = new mb.Output({ format, target });
    const conversion = await mb.Conversion.init({
      input,
      output,
      audio: (track) => (track.id === keepTrackId ? {} : { discard: true }),
    });
    if (!conversion.isValid) return null;
    await conversion.execute();
    return target.buffer ? new Blob([target.buffer], { type: format.mimeType }) : null;
  } catch {
    return null;
  }
}

/**
 * Repackage the bytes into a browser-friendly container (stream copy where the codec is
 * allowed in the target, WebCodecs transcode where the platform can decode but the copy
 * isn't allowed). Returns null when no target container can represent the tracks.
 */
async function tryRemux(blob: Blob, isAudio: boolean): Promise<Blob | null> {
  const mb = await import("mediabunny");
  // ALAC has no browser decoder outside Safari, so a conversion of one needs ours. This
  // only registers it; the 21 KB of wasm is fetched by the decoder's own init, and only if
  // a track actually turns out to be ALAC. On Safari the file plays natively, no error
  // fires, and this path is never reached at all.
  registerAlacDecoder();
  const targets = isAudio
    ? [new mb.Mp4OutputFormat(), new mb.OggOutputFormat(), new mb.WavOutputFormat()]
    : [new mb.Mp4OutputFormat(), new mb.WebMOutputFormat()];
  for (const format of targets) {
    try {
      const input = new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS });
      const target = new mb.BufferTarget();
      const output = new mb.Output({ format, target });
      const conversion = await mb.Conversion.init({ input, output });
      if (!conversion.isValid) continue;
      await conversion.execute();
      if (target.buffer) return new Blob([target.buffer], { type: format.mimeType });
    } catch {
      // try the next container
    }
  }
  return null;
}

class MediaPlayer implements MediaPlayerHandle {
  private wrap: HTMLElement | null = null;
  private url: string | null = null;
  private srcBlob: Blob | null = null; // disk-backed source for playback/remux (no full copy in RAM)
  private eagerBytes: Uint8Array | null = null; // set only when the caller passed bytes directly
  private media: HTMLMediaElement | null = null;
  private remounted = false;
  private legacy: LegacyControls | null = null; // set while we decode the file ourselves
  private applyLiveSubtitle: ((content: string, filename: string) => void) | null = null;
  // Host fonts for libass: key -> blob URL, and the hook that restarts a running render.
  private hostFonts = new Map<string, string>();
  private onHostFonts: (() => void) | null = null;
  private fallbackWorkerUrl: string | null = null;
  private onDocKey: ((e: KeyboardEvent) => void) | null = null;
  private subUrls: string[] = [];
  private teardown: (() => void)[] = [];
  private decodedAudio: SyncedAudioHandle | null = null;
  private refreshControls: (() => void) | null = null;
  private keepPlace: (() => void) | null = null;
  private readonly S: MediaStrings;
  private readonly workerUrl: string;
  private readonly fontUrl: string;

  constructor(container: HTMLElement, source: MediaSource, private opts: MediaPlayerOptions) {
    this.S = strings(opts.strings);
    this.workerUrl = opts.libass?.workerUrl ?? new URL("octopus/subtitles-octopus-worker.js", document.baseURI).toString();
    this.fontUrl = opts.libass?.fontUrl ?? new URL("octopus/default.woff2", document.baseURI).toString();
    // Just a string: nothing is fetched until a track actually needs the ALAC decoder.
    setAlacBase(opts.alac?.base ?? new URL("alac/", document.baseURI).toString());
    this.mount(container, source, looksLegacy(source.mime ?? "", source.filename));
  }

  /** Start over, in the same place, with the other way of playing: the name of a file misled us. */
  private remount(container: HTMLElement, source: MediaSource, asLegacy: boolean): void {
    const after = this.wrap?.nextSibling ?? null;
    const fonts = new Map(this.hostFonts);
    this.hostFonts.clear(); // survive the teardown: the host will not hand them over again
    this.destroy();
    this.hostFonts = fonts;
    this.remounted = true;
    this.mount(container, source, asLegacy);
    if (!this.opts.host && this.wrap) container.insertBefore(this.wrap, after);
  }

  private mount(container: HTMLElement, source: MediaSource, asLegacy: boolean): void {
    ensureStyles();
    const S = this.S;
    this.eagerBytes = source.bytes ?? null;
    const mime = source.mime ?? "";
    // Prefer the disk-backed Blob/File; only build one from bytes if that's all we were given.
    this.srcBlob = source.blob ?? (source.bytes && source.bytes.length ? new Blob([source.bytes as BlobPart], mime ? { type: mime } : undefined) : null);
    const reused = !!this.opts.host;
    const wrap = this.opts.host ?? document.createElement("div");
    wrap.replaceChildren();
    wrap.className = "ot-media";
    wrap.tabIndex = 0;
    // A reused wrap outlives this mount, so what listens on it has to let go with it.
    const wrapListeners = new AbortController();
    this.teardown.push(() => wrapListeners.abort());
    // A mouse click leaves focus on the button it pressed, where Space then activates that
    // button again instead of playing: clicking fullscreen and pressing Space left
    // fullscreen. A pointer click hands focus back to the player; keyboard activation
    // (detail 0) keeps it, so Tab and Space still work through the controls.
    wrap.addEventListener("click", (e) => {
      if (e.detail > 0 && e.target instanceof HTMLElement && e.target.closest("button")) wrap.focus({ preventScroll: true });
    }, { signal: wrapListeners.signal });
    if (this.srcBlob) {
      const srcBlob = this.srcBlob;
      this.url = URL.createObjectURL(srcBlob);
      const isAudio = mime.startsWith("audio/");
      const legacy = asLegacy
        ? createLegacyMedia(srcBlob, this.opts.libav?.base ?? new URL("libav/", document.baseURI).toString(), isAudio)
        : null;
      this.legacy = legacy?.controls ?? null;
      const m = legacy?.media ?? (document.createElement(isAudio ? "audio" : "video") as HTMLMediaElement);
      this.media = m;
      if (!legacy) m.src = this.url;
      if (!legacy && !isAudio) this.watchPicture(m as HTMLVideoElement);
      // Embedded hosts (a subtitle editor) keep the native bar unless they ask for ours:
      // they lay out around the player and drive playback themselves.
      const ownBar = !!legacy || (this.opts.controls ?? (this.opts.embedded ? "native" : "own")) === "own";
      m.controls = !ownBar;
      // Inline playback, or iOS hands the video to the system player and our bar is gone.
      if (ownBar) (m as HTMLVideoElement).playsInline = true;
      // Standalone: opening a file is intent to play (policy-blocked = stays paused).
      // Embedded (a subtitle editor): the host decides when to play, so don't autoplay.
      m.autoplay = !this.opts.embedded;
      // Shortcut list goes to assistive tech only; a title tooltip here pops up on
      // every hover over the player, which gets old fast.
      wrap.setAttribute("aria-label", isAudio ? S.mediaKeysAudio : S.mediaKeys);
      // Top-right OSD badge: speed, volume and seek feedback for the keyboard controls.
      const rateBadge = document.createElement("div");
      rateBadge.className = "ot-media-rate";
      let rateTimer = 0;
      const flashBadge = (text: string) => {
        rateBadge.textContent = text;
        rateBadge.classList.add("show");
        window.clearTimeout(rateTimer);
        rateTimer = window.setTimeout(() => rateBadge.classList.remove("show"), 900);
      };
      const fmtClock = (secs: number): string => {
        const s = Math.max(0, Math.floor(secs));
        const h = Math.floor(s / 3600);
        const mn = Math.floor((s % 3600) / 60);
        const sc = s % 60;
        const p = (n: number) => String(n).padStart(2, "0");
        return h ? `${h}:${p(mn)}:${p(sc)}` : `${mn}:${p(sc)}`;
      };
      // Top-centre banner that fades on its own; used for notices like "audio codec
      // unsupported", which shouldn't permanently cover the (still-playing) video.
      const showToast = (text: string, ms = 6500, action?: { label: string; run: () => void }) => {
        const toast = document.createElement("div");
        toast.className = "ot-media-toast";
        toast.textContent = text;
        if (action) {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = action.label;
          b.addEventListener("click", () => {
            action.run();
            toast.remove();
          });
          toast.appendChild(b);
        }
        wrap.appendChild(toast);
        window.requestAnimationFrame(() => toast.classList.add("show"));
        window.setTimeout(() => {
          toast.classList.remove("show");
          window.setTimeout(() => toast.remove(), 350);
        }, ms);
      };
      const flashSeek = () => flashBadge(Number.isFinite(m.duration) ? `${fmtClock(m.currentTime)} / ${fmtClock(m.duration)}` : fmtClock(m.currentTime));
      const flashVolume = () => flashBadge(m.muted || !m.volume ? "🔇" : `🔊 ${Math.round(m.volume * 100)}%`);
      // Mute is a toggle that gives back the level it had: unmuting from 0 restores it.
      let lastVolume = m.volume >= 0.05 ? m.volume : 1;
      m.addEventListener("volumechange", () => {
        if (m.volume >= 0.05) lastVolume = m.volume;
      });
      const toggleMute = (flash: boolean) => {
        // An autoplay force-mute is not the user's: lift it first, so this toggles the real state.
        this.decodedAudio?.releaseForceMute();
        if (m.muted || !m.volume) {
          m.muted = false;
          if (!m.volume) m.volume = lastVolume;
        } else m.muted = true;
        if (flash) flashVolume();
      };
      // Playback speed: S slower / D faster, remembered across files (like a player).
      const setRate = (rate: number, show: boolean) => {
        const r = Math.min(4, Math.max(0.2, Math.round(rate * 10) / 10));
        m.playbackRate = r;
        try {
          localStorage.setItem(RATE_KEY, String(r));
        } catch {
          /* private mode */
        }
        if (show) flashBadge(`${r}×`);
      };
      const savedRate = Number(localStorage.getItem(RATE_KEY));
      if (savedRate && savedRate !== 1) m.addEventListener("loadeddata", () => setRate(savedRate, false), { once: true });
      // Where this file was left, and how late its subtitles are shown.
      const fileId = source.filename ? fingerprint(source.filename, srcBlob.size) : null;
      const remembered = fileId && !this.opts.embedded ? recallFile(fileId) : {};
      let subDelay = remembered.delay ?? 0;
      if (fileId && (this.opts.resume ?? !this.opts.embedded)) this.followPlace(m, fileId, isAudio, remembered.t, (t) =>
        showToast(S.resumedAt.replace("{time}", fmtClock(t)), 8000, { label: S.startOver, run: () => (m.currentTime = 0) }));
      // Assigned in the tracks section below; C toggles subtitles, G and H shift them.
      let toggleSubs: () => void = () => undefined;
      let shiftSubs: (by: number) => void = () => undefined;
      let chapters: Chapter[] = [];
      const goChapter = (by: number): void => {
        const at = chapterAt(chapters, m.currentTime);
        // Back goes to the start of this chapter first, unless it has only just begun.
        const back = by < 0 && at >= 0 && m.currentTime - chapters[at]!.start > 3;
        const to = chapters[Math.max(0, back ? at : at + by)];
        if (!to) return;
        m.currentTime = to.start;
        flashBadge(to.title || fmtClock(to.start));
      };
      const choice = isAudio ? null : legacy?.controls.deinterlace ?? new DeinterlaceChoice();
      // Our control bar, built after the tracks section below (it hosts no track UI yet);
      // the idle-hide and the click handlers there need to know whether it exists.
      let bar: HTMLElement | null = null;
      let drawTicks: () => void = () => undefined;
      let bigPlay: HTMLElement | null = null; // centre play/pause, fullscreen only
      // Every popup in the bar registers here: opening one closes the others.
      const popClosers: (() => void)[] = [];
      const closeAllPops = () => {
        for (const c of popClosers) c();
      };
      const stage = document.createElement("div");
      stage.className = "ot-media-stage";
      stage.appendChild(m);
      // An audio file leaves this stage empty above the controls, which is what the
      // oscilloscope fills. Video keeps its picture.
      if (isAudio) this.mountScope(stage, m, S);
      const togglePlay = () => {
        if (m.paused) void m.play();
        else m.pause();
      };
      const toggleFullscreen = () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void wrap.requestFullscreen?.().catch(() => undefined); // wrap, so subs/overlays come along
      };
      const fail = () => {
        wrap.textContent = "";
        const d = document.createElement("div");
        d.className = "ot-media-msg";
        d.textContent = S.mediaUnsupported;
        wrap.appendChild(d);
        this.opts.onError?.(S.mediaUnsupported);
      };
      let remuxed = false;
      const remounted = this.remounted; // one change of mind per file
      m.addEventListener("error", () => void onMediaError());
      const onMediaError = async () => {
        const at = m.currentTime; // a failure mid-film carries on from here once converted
        const isLegacy = await isLegacyBlob(srcBlob).catch(() => false);
        if (this.media !== m) return;
        // The name said one thing and the bytes another: play it as what it is.
        if (legacy && !isLegacy && !remounted && !(await isTransportStream(srcBlob).catch(() => false))) return this.remount(container, source, false);
        if (legacy) return fail();
        if (isLegacy && !remounted) return this.remount(container, source, true);
        // Nothing else plays this transport stream (MPEG-2 television, mostly): decode it ourselves.
        if (remuxed && !remounted && (await isTransportStream(srcBlob).catch(() => false))) return this.remount(container, source, true);
        // Sound alone still beats a refusal.
        if (remuxed) return m.readyState > 0 && !m.error ? undefined : fail();
        remuxed = true;
        const note = document.createElement("div");
        note.className = "ot-media-msg";
        note.textContent = S.mediaConverting;
        wrap.appendChild(note);
        tryRemux(srcBlob, isAudio).then(
          (blob) => {
            note.remove();
            // Torn down or started over meanwhile: this element is released and must stay silent.
            if (this.media !== m) return;
            if (!blob) return void onMediaError();
            if (this.url) URL.revokeObjectURL(this.url);
            this.url = URL.createObjectURL(blob);
            // The conversion leaves out a picture it cannot decode (MPEG-2 television): that is not playing it.
            if (!isAudio)
              m.addEventListener("loadedmetadata", () => {
                if (this.media === m && !(m as HTMLVideoElement).videoWidth) m.dispatchEvent(new Event("error"));
              }, { once: true });
            if (at > 0)
              m.addEventListener("loadedmetadata", () => {
                if (this.media === m) m.currentTime = at;
              }, { once: true });
            m.src = this.url; // a second error on the remuxed source falls through to fail()
          },
          () => {
            note.remove();
            if (this.media === m) void onMediaError();
          },
        );
      };
      // Document-level, CAPTURE phase, so the shortcuts work no matter where focus sits
      // (the open dialog returns focus to the toolbar, drag-drop leaves it on the body)
      // AND win over the video's native controls: after clicking the timeline, focus is
      // inside the controls' shadow DOM, which otherwise consumes Space (native pause
      // toggle fighting ours) and F before our bubble-phase handler ever saw them.
      // Typing and button/menu interaction is never hijacked.
      this.onDocKey = (e: KeyboardEvent) => {
        // Gone, or hidden by a view switch. NOT offsetParent: the fullscreen top layer
        // makes the wrap position:fixed, where offsetParent is null while fully visible.
        if (!wrap.isConnected) return;
        if (wrap.checkVisibility ? !wrap.checkVisibility() : wrap.offsetParent === null && !document.fullscreenElement) return;
        // Already claimed by someone else (e.g. a speed-controller browser extension
        // handling S/D itself): don't double-handle, or every press fires twice.
        if (e.defaultPrevented) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        // Interactive elements keep their keys (typing, menus, our CC buttons) - except
        // the media element itself: keys on the focused native controls are ours.
        const el = e.target instanceof HTMLElement ? e.target : null;
        if (el && el !== m && el.closest("input, textarea, select, button, a, [contenteditable], [role=dialog], [role=menu], [role=listbox]"))
          return;
        const key = e.key === " " ? " " : e.key.length === 1 ? e.key.toLowerCase() : e.key;
        switch (key) {
          case " ":
          case "k":
            togglePlay();
            break;
          case "f":
            if (isAudio) return;
            toggleFullscreen();
            break;
          case "m":
            toggleMute(true);
            break;
          case "s":
            setRate(m.playbackRate - RATE_STEP, true);
            break;
          case "d":
            setRate(m.playbackRate + RATE_STEP, true);
            break;
          case "c":
            toggleSubs();
            break;
          case "g":
            shiftSubs(-DELAY_STEP);
            break;
          case "h":
            shiftSubs(DELAY_STEP);
            break;
          case "PageUp":
          case "PageDown":
            if (!chapters.length) return;
            goChapter(key === "PageUp" ? -1 : 1);
            break;
          case "ArrowLeft":
            m.currentTime = Math.max(0, m.currentTime - SEEK_STEP);
            flashSeek();
            break;
          case "ArrowRight":
            m.currentTime = Math.min(m.duration || Infinity, m.currentTime + SEEK_STEP);
            flashSeek();
            break;
          case "ArrowUp":
            this.decodedAudio?.releaseForceMute();
            m.volume = Math.min(1, m.volume + VOLUME_STEP);
            m.muted = false;
            flashVolume();
            break;
          case "ArrowDown":
            m.volume = Math.max(0, m.volume - VOLUME_STEP);
            flashVolume();
            break;
          case "Home":
            m.currentTime = 0;
            flashSeek();
            break;
          case "End":
            if (Number.isFinite(m.duration)) m.currentTime = m.duration;
            flashSeek();
            break;
          default:
            return;
        }
        e.preventDefault();
      };
      // Embedded hosts (a subtitle editor) own the keyboard; skip the global shortcuts.
      if (!this.opts.embedded) document.addEventListener("keydown", this.onDocKey, true);
      // After a pointer interaction with the native controls (e.g. clicking the
      // timeline to seek), return focus to the player: it removes the lingering focus
      // ring on the control and keeps the keyboard model consistent.
      m.addEventListener("pointerup", () => {
        window.setTimeout(() => {
          if (wrap.isConnected) wrap.focus({ preventScroll: true });
        }, 0);
      });
      // The open dialog's focus-restore lands on the toolbar after mount (and Chrome
      // shows the focused button's title tooltip over the video). Pull focus into the
      // player once ready, with retries because the restore can land after us.
      const pullFocus = () => {
        if (!wrap.isConnected || wrap.contains(document.activeElement)) return;
        // Someone typing or answering a dialog has the focus on purpose: a track starting
        // in a queue must not take it from the command palette.
        if (document.activeElement?.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
        wrap.focus();
      };
      m.addEventListener("loadeddata", pullFocus, { once: true });
      window.setTimeout(pullFocus, 600);
      window.setTimeout(pullFocus, 1500);
      // Tracks (video only): embedded subtitles are extracted to WebVTT <track>s (the
      // video element ignores in-container subs), a menu switches subtitle and audio
      // tracks and loads external .srt/.ass/.vtt files, and C toggles subtitles.
      /** Our control bar: play/pause, timeline with the buffered ranges, clock, volume. */
      const buildBar = (extras: HTMLElement[]): HTMLElement => {
        const el = document.createElement("div");
        el.className = "ot-media-bar";
        const playBtn = document.createElement("button");
        playBtn.type = "button";
        playBtn.className = "ot-media-barbtn";
        playBtn.addEventListener("click", togglePlay);
        const bigBtn = document.createElement("button");
        bigBtn.type = "button";
        bigBtn.className = "ot-media-bigplay";
        bigBtn.addEventListener("click", togglePlay);
        bigPlay = bigBtn;
        const timeline = document.createElement("div");
        timeline.className = "ot-media-timeline";
        timeline.tabIndex = 0;
        timeline.setAttribute("role", "slider");
        timeline.setAttribute("aria-label", S.timeline);
        timeline.setAttribute("aria-valuemin", "0");
        const buffered = document.createElement("div");
        buffered.className = "ot-media-buffered";
        const played = document.createElement("div");
        played.className = "ot-media-played";
        const knob = document.createElement("div");
        knob.className = "ot-media-knob";
        timeline.append(buffered, played, knob);
        drawTicks = () => {
          timeline.querySelectorAll(".ot-media-tick").forEach((t) => t.remove());
          if (!(m.duration > 0) || !Number.isFinite(m.duration)) return;
          for (const c of chapters) {
            if (c.start <= 0 || c.start >= m.duration) continue;
            const tick = document.createElement("div");
            tick.className = "ot-media-tick";
            tick.style.left = `${(c.start / m.duration) * 100}%`;
            knob.before(tick);
          }
        };
        m.addEventListener("durationchange", drawTicks);
        const clock = document.createElement("span");
        clock.className = "ot-media-clock";
        // Volume: just the icon in the bar, with the slider in a popup above it, so the
        // timeline keeps the width a phone needs. Mouse: hover opens it, click mutes.
        // Touch: the tap opens it, since there is no hover to open it with. Keyboard: focus opens it.
        const volWrap = document.createElement("div");
        volWrap.className = "ot-media-volwrap";
        const muteBtn = document.createElement("button");
        muteBtn.type = "button";
        muteBtn.className = "ot-media-barbtn";
        const volPop = document.createElement("div");
        volPop.className = "ot-media-volpop";
        volPop.hidden = true;
        const vol = document.createElement("input");
        vol.type = "range";
        vol.className = "ot-media-vol";
        vol.min = "0";
        vol.max = "1";
        vol.step = "0.01";
        vol.setAttribute("aria-label", S.volume);
        vol.addEventListener("input", () => {
          this.decodedAudio?.releaseForceMute();
          m.volume = Number(vol.value);
          m.muted = Number(vol.value) === 0;
        });
        volPop.appendChild(vol);
        volWrap.append(muteBtn, volPop);
        let volTouch = false;
        let volHover = false;
        let volDrag = false;
        let volCloseTimer = 0;
        const openVol = () => {
          window.clearTimeout(volCloseTimer);
          if (volPop.hidden) {
            closeAllPops();
            volPop.hidden = false;
          }
        };
        const closeVol = () => {
          window.clearTimeout(volCloseTimer);
          volPop.hidden = true;
        };
        // A short grace period, so a pointer on its way to the slider doesn't close it.
        const closeVolSoon = () => {
          window.clearTimeout(volCloseTimer);
          volCloseTimer = window.setTimeout(() => {
            if (!volHover && !volDrag && !volWrap.querySelector(":focus-visible")) closeVol();
          }, 350);
        };
        this.teardown.push(() => window.clearTimeout(volCloseTimer));
        popClosers.push(closeVol);
        const closeVolOutside = (e: MouseEvent) => {
          if (!volWrap.contains(e.target as Node)) closeVol();
        };
        document.addEventListener("click", closeVolOutside);
        const endVolDrag = () => {
          if (!volDrag) return;
          volDrag = false;
          if (!volHover) closeVolSoon();
        };
        document.addEventListener("pointerup", endVolDrag);
        document.addEventListener("pointercancel", endVolDrag);
        this.teardown.push(() => {
          document.removeEventListener("click", closeVolOutside);
          document.removeEventListener("pointerup", endVolDrag);
          document.removeEventListener("pointercancel", endVolDrag);
        });
        vol.addEventListener("pointerdown", () => (volDrag = true));
        muteBtn.addEventListener("pointerdown", (e) => (volTouch = e.pointerType !== "mouse"));
        volWrap.addEventListener("pointerenter", (e) => {
          if (e.pointerType !== "mouse") return;
          volHover = true;
          openVol();
        });
        volWrap.addEventListener("pointerleave", (e) => {
          if (e.pointerType !== "mouse") return;
          volHover = false;
          if (!volDrag) closeVolSoon();
        });
        volWrap.addEventListener("focusin", (e) => {
          if ((e.target as HTMLElement).matches?.(":focus-visible")) openVol(); // keyboard focus only
        });
        volWrap.addEventListener("focusout", (e) => {
          if (!volWrap.contains(e.relatedTarget as Node | null)) closeVolSoon();
        });
        volPop.addEventListener("keydown", (e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          closeVol();
          muteBtn.focus();
        });
        muteBtn.addEventListener("click", () => {
          if (!volTouch) {
            toggleMute(false);
            return;
          }
          volTouch = false;
          if (volPop.hidden) openVol();
          else closeVol();
        });
        el.append(playBtn, timeline, clock, volWrap, ...extras);

        const pct = (t: number) => (Number.isFinite(m.duration) && m.duration > 0 ? Math.min(100, (t / m.duration) * 100) : 0);
        let scrubAt = -1; // >= 0 while a drag is in progress: the time it is pointing at
        const render = () => {
          const p = pct(scrubAt >= 0 ? scrubAt : m.currentTime);
          played.style.width = `${p}%`;
          knob.style.left = `${p}%`;
          clock.textContent = `${fmtClock(scrubAt >= 0 ? scrubAt : m.currentTime)} / ${Number.isFinite(m.duration) ? fmtClock(m.duration) : "--:--"}`;
          timeline.setAttribute("aria-valuetext", clock.textContent);
          timeline.setAttribute("aria-valuenow", String(Math.floor(m.currentTime)));
          timeline.setAttribute("aria-valuemax", String(Number.isFinite(m.duration) ? Math.floor(m.duration) : 0));
          const end = m.buffered.length ? m.buffered.end(m.buffered.length - 1) : 0;
          buffered.style.width = `${pct(end)}%`;
        };
        // The element is muted while the decoded-audio path carries the sound (that mute is
        // what let it autoplay), so the button must not call that muted.
        const isMuted = () => m.muted && !this.decodedAudio?.forceMuted();
        const renderState = () => {
          playBtn.innerHTML = m.paused ? ICONS.play : ICONS.pause;
          playBtn.title = m.paused ? S.play : S.pause;
          playBtn.setAttribute("aria-label", playBtn.title);
          playBtn.setAttribute("aria-pressed", String(!m.paused));
          bigBtn.innerHTML = playBtn.innerHTML;
          bigBtn.title = playBtn.title;
          bigBtn.setAttribute("aria-label", playBtn.title);
          muteBtn.innerHTML = isMuted() || !m.volume ? ICONS.muted : ICONS.volume;
          muteBtn.title = isMuted() ? S.unmute : S.mute;
          muteBtn.setAttribute("aria-label", muteBtn.title);
          muteBtn.setAttribute("aria-pressed", String(isMuted()));
          vol.value = String(isMuted() ? 0 : m.volume);
        };
        // rAF only while playing, for a timeline that moves smoothly (timeupdate fires ~4/s).
        let raf = 0;
        const loop = () => {
          render();
          raf = requestAnimationFrame(loop);
        };
        const startLoop = () => {
          if (!raf) raf = requestAnimationFrame(loop);
          renderState();
        };
        const stopLoop = () => {
          cancelAnimationFrame(raf);
          raf = 0;
          render();
          renderState();
        };
        m.addEventListener("play", startLoop);
        m.addEventListener("pause", stopLoop);
        m.addEventListener("ended", stopLoop);
        for (const ev of ["loadedmetadata", "timeupdate", "progress", "seeked", "volumechange", "durationchange"])
          m.addEventListener(ev, () => {
            render();
            renderState();
          });
        renderState();
        render();
        this.refreshControls = renderState; // the decoded-audio path appears later

        // Hover preview: the frame under the pointer, decoded from the source bytes.
        const preview = document.createElement("div");
        preview.className = "ot-media-preview";
        preview.hidden = true;
        preview.setAttribute("aria-hidden", "true");
        const shot = document.createElement("canvas");
        const shotCtx = shot.getContext("2d");
        const stamp = document.createElement("span");
        preview.append(shot, stamp);
        timeline.appendChild(preview);
        const wantThumbs = !legacy && !isAudio && (this.opts.thumbnails ?? !this.opts.embedded);
        let thumbs: Thumbnailer | null = null;
        let thumbsAsked = false;
        let hoverAt = -1;
        let painting = false;
        let prefetched = false;
        const paint = async () => {
          if (painting) return;
          painting = true;
          try {
            while (thumbs && !preview.hidden) {
              const t = hoverAt;
              const frame = await thumbs.get(t);
              if (preview.hidden) break;
              if (hoverAt !== t) continue; // moved on while decoding: draw where we are now
              if (frame) {
                shot.width = frame.width;
                shot.height = frame.height;
                shotCtx?.drawImage(frame, 0, 0);
                // Warm the rest of the timeline only once the hovered frame is on screen:
                // the decoder is single-file, and the pointer must not queue behind it.
                if (!prefetched && Number.isFinite(m.duration)) {
                  prefetched = true;
                  void thumbs.prefetch(m.duration);
                }
                break;
              }
              await new Promise((r) => window.setTimeout(r, 100)); // a decode is running
            }
          } finally {
            painting = false;
          }
        };
        const timeAt = (clientX: number): number | null => {
          const r = timeline.getBoundingClientRect();
          if (!r.width || !Number.isFinite(m.duration)) return null;
          return Math.min(m.duration, Math.max(0, ((clientX - r.left) / r.width) * m.duration));
        };
        const hover = (clientX: number) => {
          const t = timeAt(clientX);
          if (t === null) return;
          const r = timeline.getBoundingClientRect();
          hoverAt = t;
          preview.hidden = false;
          // Clamp against the bar: on a phone the timeline is narrower than the preview.
          const box = (preview.parentElement?.parentElement ?? timeline).getBoundingClientRect();
          const half = preview.offsetWidth / 2 || 85;
          const x = Math.min(box.right - 4 - half, Math.max(box.left + 4 + half, clientX));
          preview.style.left = `${x - r.left}px`;
          const named = chapters[chapterAt(chapters, t)]?.title;
          stamp.textContent = named ? `${fmtClock(t)} · ${named}` : fmtClock(t);
          if (!thumbsAsked) {
            thumbsAsked = true;
            void import("./thumbs").then(async ({ createThumbnailer }) => {
              if (!this.wrap || !srcBlob) return;
              const made = await createThumbnailer(srcBlob);
              if (this.media !== m) return made?.destroy(); // torn down while it opened
              thumbs = made;
              this.teardown.push(() => made?.destroy());
              void paint();
            });
          }
          void paint();
        };
        if (wantThumbs) {
          timeline.addEventListener("pointermove", (e) => hover(e.clientX));
          timeline.addEventListener("pointerleave", () => (preview.hidden = true));
          for (const ev of ["pointerup", "pointercancel"])
            timeline.addEventListener(ev, (e) => {
              if ((e as PointerEvent).pointerType !== "mouse") preview.hidden = true;
            });
        }

        // Scrubbing: pointer capture so a drag keeps working outside the bar's box. The
        // drag only moves the handle and the preview; the video is seeked when the finger
        // lifts, so the picture does not jump about while the preview already shows it.
        const aimAt = (clientX: number) => {
          const t = timeAt(clientX);
          if (t === null) return;
          scrubAt = t;
          render();
        };
        // The drag is tracked by pointer id rather than by the capture state: if capture
        // is refused, the drag still ends properly instead of sticking to the pointer.
        let scrubId = -1;
        timeline.addEventListener("pointerdown", (e) => {
          scrubId = e.pointerId;
          try {
            timeline.setPointerCapture(e.pointerId);
          } catch {
            /* capture refused: the window listeners below still finish the drag */
          }
          e.preventDefault(); // no text selection, and no drag of the bar itself
          closeAllPops(); // preventDefault also swallows the click that would close them
          aimAt(e.clientX);
        });
        const moveScrub = (e: PointerEvent) => {
          if (e.pointerId === scrubId) aimAt(e.clientX);
        };
        const endScrub = (e: PointerEvent) => {
          if (e.pointerId !== scrubId) return;
          scrubId = -1;
          try {
            timeline.releasePointerCapture(e.pointerId);
          } catch {
            /* never captured */
          }
          if (scrubAt >= 0) m.currentTime = scrubAt;
          scrubAt = -1;
          render();
        };
        timeline.addEventListener("pointermove", moveScrub);
        window.addEventListener("pointermove", moveScrub); // drag beyond the bar
        window.addEventListener("pointerup", endScrub);
        window.addEventListener("pointercancel", endScrub);
        this.teardown.push(() => {
          window.removeEventListener("pointermove", moveScrub);
          window.removeEventListener("pointerup", endScrub);
          window.removeEventListener("pointercancel", endScrub);
        });
        this.teardown.push(stopLoop);
        return el;
      };
      {
        interface SubEntry {
          label: string;
          lang: string;
          vtt: string;
          /** Sound has no picture to write over: the lines, for the panel above the controls. */
          lines?: LyricLine[];
          /** Full .ass text: selected tracks render styled via libass (lazy WASM). */
          assDoc?: string;
          el: HTMLTrackElement | null;
        }
        const subTracks: SubEntry[] = [];
        let activeSub = -1;
        let lastSub = 0;
        let audioTracks: MkvAudioTrack[] = [];
        let mkvInfo: MkvInfo | null = null;
        // Routing info for the DTS/TrueHD direct-decode path (Matroska only).
        const directFor = (i: number): DirectAudioInfo | undefined => {
          const t = audioTracks[i];
          return t && mkvInfo ? { mkvTrackNumber: t.number, mkvCodec: t.codec, info: mkvInfo } : undefined;
        };
        let activeAudio = 0;
        // Fonts handed to libass so styled subs use the intended faces (fonts embedded in
        // the file + any the host supplied); populated once track info is parsed, below.
        const fileFonts: string[] = [...(this.opts.libass?.fonts ?? [])];
        const libassFonts = (): string[] => [...fileFonts, ...this.hostFonts.values()];
        let octopus: { dispose(): void; resize?: () => void } | null = null;
        let octopusFor = -1;
        const dropOctopus = () => {
          try {
            octopus?.dispose();
          } catch {
            /* worker already gone */
          }
          octopus = null;
          octopusFor = -1;
          wrap.querySelector(".libassjs-canvas-parent")?.remove(); // stage child
        };
        this.teardown.push(dropOctopus);
        // libass renders for video.currentTime, which trails the picture on screen, so
        // subtitles typeset one event per frame (to sit on moving text) draw a frame or more
        // late. Measure the real timing off the frame callback and lead by it.
        let retime: () => void = () => undefined;
        const followFrames = (oct: OctopusTiming) => {
          const v = m as HTMLVideoElement & {
            requestVideoFrameCallback?: (cb: (now: number, md: { mediaTime: number }) => void) => number;
          };
          retime = () => { if (octopus === (oct as unknown)) oct.timeOffset = -subDelay; };
          retime();
          if (!v.requestVideoFrameCallback) return;
          let offset = 0;
          let frame = 0;
          let last = -1;
          let paint = 0;
          let lastPaint = 0;
          let stopped = false;
          this.teardown.push(() => { stopped = true; });
          // Paused, the picture is simply the frame at currentTime, so the lead would show
          // the next frame's subtitle: drop it, and let playback measure it again.
          const onPause = () => { if (octopus === (oct as unknown)) oct.timeOffset = -subDelay; };
          const onPlay = () => { if (octopus === (oct as unknown) && offset) oct.timeOffset = offset - subDelay; };
          retime = () => { if (octopus === (oct as unknown)) oct.timeOffset = (m.paused ? 0 : offset) - subDelay; };
          m.addEventListener("pause", onPause);
          m.addEventListener("playing", onPlay);
          this.teardown.push(() => {
            m.removeEventListener("pause", onPause);
            m.removeEventListener("playing", onPlay);
          });
          const step = (_now: number, md: { mediaTime: number }): void => {
            if (stopped || octopus !== (oct as unknown)) return;
            const gap = md.mediaTime - last;
            last = md.mediaTime;
            // The shortest gap seen is the frame interval: a longer one means a frame was
            // dropped or the page stalled, and averaging those in would aim too far ahead.
            if (gap > 0.005 && gap < 0.2 && (!frame || gap < frame)) frame = gap;
            const skew = md.mediaTime - v.currentTime;
            // What we draw now is shown one display refresh later than the picture already on
            // screen, so aim that far ahead, and at the middle of the frame that lands on, so
            // timing noise cannot reach its neighbours. Never lead by more than a frame and a
            // half: on a page too slow to paint every frame, aiming further is just wrong.
            if (frame && paint && skew > 0 && skew < 0.2) {
              const want = Math.min(skew + frame / 2 + Math.min(paint, frame), frame * 1.5);
              if (Math.abs(want - offset) > 0.005) {
                offset = want;
                oct.timeOffset = want - subDelay;
              }
            }
            v.requestVideoFrameCallback?.(step);
          };
          const onPaint = (now: number): void => {
            if (stopped || octopus !== (oct as unknown)) return;
            const d = lastPaint ? (now - lastPaint) / 1000 : 0;
            lastPaint = now;
            // Likewise the display's own interval: the shortest, not the average.
            if (d > 0.002 && d < 0.1 && (!paint || d < paint)) paint = d;
            requestAnimationFrame(onPaint);
          };
          requestAnimationFrame(onPaint);
          v.requestVideoFrameCallback(step);
        };
        // Styled ASS rendering via SubtitlesOctopus (libass WASM, same-origin worker
        // assets under octopus/). Falls back to the plain-text VTT track on failure.
        const startOctopus = async (i: number) => {
          const entry = subTracks[i]!;
          try {
            const mod = await import("@jellyfin/libass-wasm");
            if (!this.wrap || activeSub !== i) return; // switched away while loading
            const SubtitlesOctopus = mod.default;
            octopus = new SubtitlesOctopus({
              video: m as HTMLVideoElement,
              subContent: entry.assDoc!,
              // With font files, the fallback font joins them under a known name (see
              // fallbackWorker), so a family nobody supplied still draws in it.
              workerUrl: libassFonts().length ? this.fallbackWorker() : this.workerUrl,
              fallbackFont: this.fontUrl,
              fonts: libassFonts().length ? [this.fontUrl, ...libassFonts()] : undefined,
              onError: () => {
                dropOctopus();
                showVttFallback(i);
              },
              // Render events ahead into a buffer, in MiB: drawing is then a copy rather
              // than a worker round trip that lands a frame or two after the picture.
              // Missing from the package's types, hence the cast.
              ...({ renderAhead: RENDER_AHEAD_MIB } as object),
            });
            octopusFor = i;
            followFrames(octopus as unknown as OctopusTiming);
          } catch {
            showVttFallback(i);
          }
        };
        const showVttFallback = (i: number) => {
          if (activeSub !== i) return;
          const entry = subTracks[i]!;
          if (!entry.el) entry.el = attachTrackEl(entry);
          entry.el.track.mode = "showing";
        };
        // When only the bare video is fullscreen (a state we failed to upgrade, below),
        // no sibling canvas can follow; bridge styled subs with the in-video text track.
        const bridgeSubs = () => {
          const entry = activeSub >= 0 ? subTracks[activeSub] : undefined;
          if (!entry || !octopus) return;
          if (document.fullscreenElement === m) {
            if (!entry.el) entry.el = attachTrackEl(entry);
            entry.el.track.mode = "showing";
          } else if (entry.el) {
            entry.el.track.mode = "disabled";
          }
        };

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ot-media-tracksbtn";
        btn.textContent = "CC ▾";
        btn.title = S.tracksMenu;
        btn.setAttribute("aria-label", S.tracksMenu);
        // One popup per button: subtitles, audio and speed each get their own, instead of
        // one menu piling up three unrelated lists. The native bar keeps a combined one.
        type MenuKind = "subs" | "audio" | "speed" | "picture" | "chapters";
        const pops: { el: HTMLElement; btn: HTMLElement; kinds: MenuKind[] }[] = [];
        let audioBtn: HTMLButtonElement | null = null;
        let chapterBtn: HTMLButtonElement | null = null;
        let repaintPicture: () => void = () => undefined;
        const closePops = closeAllPops;
        const placePop = (el: HTMLElement, anchor: HTMLElement) => {
          if (!bar) return; // the floating menu keeps its CSS position
          const s = stage.getBoundingClientRect();
          const b = anchor.getBoundingClientRect();
          el.style.maxHeight = `${Math.max(120, Math.round(bar.getBoundingClientRect().top - wrap.getBoundingClientRect().top - 20))}px`;
          el.style.bottom = `${Math.round(s.bottom - bar.getBoundingClientRect().top + 8)}px`;
          const w = el.offsetWidth;
          el.style.left = `${Math.round(Math.min(s.width - w - 8, Math.max(8, b.left + b.width / 2 - s.left - w / 2)))}px`;
        };
        const makePop = (anchor: HTMLButtonElement, kinds: MenuKind[]): HTMLElement => {
          const el = document.createElement("div");
          el.className = "ot-media-menu";
          el.setAttribute("role", "menu");
          el.hidden = true;
          // aria-expanded must follow every path that closes the menu, not just the button.
          const obs = new MutationObserver(() => anchor.setAttribute("aria-expanded", String(!el.hidden)));
          obs.observe(el, { attributes: true, attributeFilter: ["hidden"] });
          this.teardown.push(() => obs.disconnect());
          anchor.setAttribute("aria-haspopup", "true");
          anchor.setAttribute("aria-expanded", "false");
          anchor.addEventListener("click", () => {
            const open = el.hidden;
            closePops();
            if (!open) return;
            fillMenu(el, kinds);
            el.hidden = false;
            placePop(el, anchor);
          });
          pops.push({ el, btn: anchor, kinds });
          popClosers.push(() => (el.hidden = true));
          fillMenu(el, kinds);
          return el;
        };
        const closeMenu = (e: MouseEvent) => {
          const t = e.target as Node;
          for (const p of pops) if (!p.el.hidden && !p.el.contains(t) && !p.btn.contains(t)) p.el.hidden = true;
        };
        document.addEventListener("click", closeMenu);
        this.teardown.push(() => document.removeEventListener("click", closeMenu));

        // Hide our chrome (and the cursor) after 2.5s of mouse idle, like the native
        // controls do: in fullscreen always, and over a playing video once we own the bar.
        let idleTimer = 0;
        const poke = () => {
          wrap.classList.remove("ot-media-idle");
          window.clearTimeout(idleTimer);
          if (document.fullscreenElement === wrap)
            idleTimer = window.setTimeout(() => {
              if (pops.every((p) => p.el.hidden)) wrap.classList.add("ot-media-idle");
            }, 2500);
        };
        wrap.addEventListener("pointermove", poke, { signal: wrapListeners.signal });

        // Double-click toggles fullscreen (like F); without this, Chrome's native
        // handler fullscreens the bare video where none of our overlays can live.
        m.addEventListener("dblclick", (e) => {
          const r = m.getBoundingClientRect();
          if (!bar && e.clientY > r.bottom - 70) return; // over the native control bar
          e.preventDefault();
          window.clearTimeout(clickTimer); // the two clicks must not also toggle playback
          toggleFullscreen();
        });
        // Click the picture to play/pause, delayed so a double click only fullscreens. A
        // touch tap shows or hides the bar instead, as every phone player does.
        let clickTimer = 0;
        let touched = false;
        let wasIdle = false;
        m.addEventListener("pointerdown", (e) => {
          touched = e.pointerType !== "mouse";
          // A finger never lands perfectly still: the move pokes the chrome visible before
          // the click arrives, so the tap must toggle from the state it started in.
          wasIdle = wrap.classList.contains("ot-media-idle");
        });
        m.addEventListener("click", () => {
          if (!bar) return;
          window.clearTimeout(clickTimer);
          if (touched && document.fullscreenElement) {
            if (wasIdle) poke();
            else wrap.classList.add("ot-media-idle");
            return;
          }
          clickTimer = window.setTimeout(togglePlay, 220);
        });

        // Any native path that still fullscreens the bare video (the controls' own
        // fullscreen button) is upgraded to wrap fullscreen. Request wrap DIRECTLY (it
        // contains the video, so fullscreen just moves up to it): exiting first and then
        // re-requesting loses the user activation, so the re-request is rejected and the
        // player drops out of fullscreen entirely. If the direct upgrade still fails, the
        // video stays fullscreen with bridged subs, which never reverts.
        let upgrading = false;
        const onFsChange = () => {
          poke();
          if (document.fullscreenElement === m && !upgrading) {
            upgrading = true;
            wrap.requestFullscreen().then(
              () => (upgrading = false),
              () => {
                upgrading = false;
                bridgeSubs(); // couldn't upgrade: keep the video fullscreen with subtitles
              },
            );
            return;
          }
          bridgeSubs();
          // Nudge libass once the fullscreen layout settles (its own listeners can
          // fire before the video has its final box).
          window.setTimeout(() => octopus?.resize?.(), 250);
        };
        document.addEventListener("fullscreenchange", onFsChange);
        this.teardown.push(() => document.removeEventListener("fullscreenchange", onFsChange));

        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.accept = ".srt,.vtt,.ass,.ssa,.lrc";
        fileInput.hidden = true;
        fileInput.addEventListener("change", async () => {
          const f = fileInput.files?.[0];
          fileInput.value = "";
          closePops();
          if (!f) return;
          await loadSubFile(f.name, f, true).catch(() => undefined); // unreadable subtitle file
        });

        const loadSubFile = async (name: string, file: Blob, select: boolean): Promise<void> => {
          const raw = new Uint8Array(await file.arrayBuffer());
          if (!this.wrap) return;
          const label = name.replace(/\.[^.]+$/, "");
          const text = decodeSubtitleBytes(raw);
          if (/\.lrc$/i.test(name)) return addLyrics(text, label, select);
          addSubTrack({ label, lang: "und", vtt: subtitleFileToVtt(name, raw), assDoc: /\.(ass|ssa)$/i.test(name) ? text : undefined }, select);
        };
        const addLyrics = (text: string, label: string, select: boolean): void => {
          const lines = parseLrc(text);
          if (!lines.length || (!isAudio && lines[0]!.t === null)) return; // untimed words have no place over a picture
          addSubTrack({ label, lang: "und", vtt: isAudio ? "" : lrcToVtt(text), lines }, select);
        };

        // Cue times as the file has them, so shifting is always from the original.
        const cueTimes = new WeakMap<TextTrackCue, [number, number]>();
        const shiftCues = (el: HTMLTrackElement | null): void => {
          for (const c of el?.track.cues ?? []) {
            const at = cueTimes.get(c) ?? [c.startTime, c.endTime];
            cueTimes.set(c, at);
            c.endTime = Math.max(0, at[1] + subDelay);
            c.startTime = Math.max(0, at[0] + subDelay);
          }
        };
        let showDelay: () => void = () => undefined;
        shiftSubs = (by) => {
          if (activeSub < 0) return;
          subDelay = by ? Math.round((subDelay + by) * 10) / 10 : 0;
          for (const e of subTracks) shiftCues(e.el);
          retime();
          lyrics?.paint();
          const live = octopus as { lastRenderTime?: number; setCurrentTime?: (t: number) => void } | null;
          if (live && m.paused) {
            if (typeof live.lastRenderTime === "number") live.lastRenderTime = -1;
            live.setCurrentTime?.(m.currentTime - subDelay + 0.001);
          }
          if (fileId) rememberFile(fileId, { delay: subDelay || null });
          showDelay();
          flashBadge(`${S.subtitleDelay} ${fmtDelay()}`);
        };
        const fmtDelay = () => `${subDelay > 0 ? "+" : ""}${subDelay.toFixed(1)} s`;
        const lyrics = isAudio ? this.mountLyrics(stage, m, () => subDelay) : null;
        let overlayOn = false; // our own picture covers the video, and with it its text tracks
        const onOverlay = (on: boolean): void => {
          overlayOn = on;
          for (const e of subTracks) {
            e.el?.remove();
            e.el = null;
          }
          if (activeSub >= 0) setSub(activeSub);
        };

        let cueHost: HTMLVideoElement | null = null;
        const attachTrackEl = (entry: SubEntry): HTMLTrackElement => {
          const track = document.createElement("track");
          track.kind = "subtitles";
          track.label = entry.label;
          track.srclang = entry.lang;
          const url = URL.createObjectURL(new Blob([entry.vtt], { type: "text/vtt" }));
          this.subUrls.push(url);
          track.src = url;
          // A canvas shows no text tracks: a spare video element parses the cues, we draw them.
          track.addEventListener("load", () => shiftCues(track));
          if (legacy || overlayOn) {
            cueHost ??= this.mountCues(stage, m);
            cueHost.appendChild(track);
          } else m.appendChild(track);
          return track;
        };
        const setSub = (i: number) => {
          activeSub = i;
          if (i >= 0) lastSub = i;
          if (lyrics) {
            const e = subTracks[i];
            lyrics.show(e ? (e.lines ?? linesFromVtt(e.vtt)) : []);
            rebuildMenu();
            return;
          }
          if (octopusFor !== i) dropOctopus();
          const target = i >= 0 ? subTracks[i] : undefined;
          // ASS tracks render styled via libass; the file's embedded fonts (and any host
          // fonts) are handed to it, so CJK signs/songs use the intended faces, not tofu.
          const styled = !!target?.assDoc;
          subTracks.forEach((entry, j) => {
            if (entry.el) entry.el.track.mode = j === i && !styled ? "showing" : "disabled";
          });
          if (target && !styled && !target.el) {
            target.el = attachTrackEl(target);
            target.el.track.mode = "showing";
          }
          if (target && styled && octopusFor !== i) void startOctopus(i);
          rebuildMenu();
        };
        toggleSubs = () => {
          if (subTracks.length) setSub(activeSub >= 0 ? -1 : Math.min(lastSub, subTracks.length - 1));
        };
        const addSubTrack = (entry: Omit<SubEntry, "el">, select: boolean) => {
          subTracks.push({ ...entry, el: null });
          if (select) setSub(subTracks.length - 1);
          else rebuildMenu();
        };

        // Host-driven live subtitle: one dedicated track, replaced (not accumulated) on
        // each call, for previewing an edited document. Updates a running libass render
        // in place when possible so ASS previews don't restart the worker each keystroke.
        let liveIndex = -1;
        this.applyLiveSubtitle = (content: string, filename: string) => {
          let vtt: string;
          try {
            vtt = subtitleFileToVtt(filename, new TextEncoder().encode(content));
          } catch {
            return; // unparseable mid-edit; keep the last good render
          }
          const assDoc = /\.(ass|ssa)$/i.test(filename) ? content : undefined;
          if (liveIndex < 0) {
            addSubTrack({ label: S.subtitles, lang: "und", vtt, assDoc }, true);
            liveIndex = subTracks.length - 1;
            return;
          }
          const entry = subTracks[liveIndex]!;
          entry.vtt = vtt;
          entry.assDoc = assDoc;
          const live = octopus as { setTrack?: (s: string) => void; setCurrentTime?: (t: number) => void; lastRenderTime?: number } | null;
          if (assDoc && octopusFor === liveIndex && live?.setTrack) {
            live.setTrack(assDoc);
            if (m.paused) {
              // Paused: setTrack alone doesn't repaint, and octopus drops a render whose
              // timestamp isn't greater than the last drawn frame's. Clear that guard and
              // nudge the render time forward so octopus draws the new content at the
              // current position, whether the cue moved off (renders empty -> the canvas
              // is cleared first) or was repositioned / retexted (renders in the new spot).
              if (typeof live.lastRenderTime === "number") live.lastRenderTime = -1;
              live.setCurrentTime?.(m.currentTime + 0.001);
            }
            // Playing: the render loop repaints on the next frame; setTrack is enough.
            return;
          }
          if (entry.el) {
            URL.revokeObjectURL(entry.el.src);
            entry.el.remove();
            entry.el = null;
          }
          if (activeSub === liveIndex) {
            dropOctopus();
            setSub(liveIndex);
          }
        };

        // New host fonts: libass only reads its font dir at start, so restart a live render.
        this.onHostFonts = () => {
          if (octopus && activeSub >= 0) {
            const i = activeSub;
            dropOctopus();
            setSub(i);
          }
        };

        const switchAudio = async (i: number) => {
          closePops();
          if (i === activeAudio) return;
          if (this.legacy) {
            this.legacy.selectAudio(i);
            activeAudio = i;
            rebuildMenu();
            return;
          }
          // Decoded-audio mode: every track is browser-undecodable, so restart the libav
          // decoder on the newly chosen track rather than remuxing.
          if (this.decodedAudio) {
            activeAudio = i;
            this.decodedAudio.destroy();
            this.decodedAudio = null;
            rebuildMenu();
            await this.startDecodedAudio(m, i, showToast, directFor(i));
            return;
          }
          const note = document.createElement("div");
          note.className = "ot-media-msg";
          note.textContent = S.mediaConverting;
          wrap.appendChild(note);
          const blob = await remuxWithAudioTrack(srcBlob, audioTracks[i]!.number);
          note.remove();
          if (!blob || this.media !== m) return;
          const pos = m.currentTime;
          const wasPaused = m.paused;
          const rate = m.playbackRate;
          if (this.url) URL.revokeObjectURL(this.url);
          this.url = URL.createObjectURL(blob);
          m.src = this.url;
          m.addEventListener(
            "loadeddata",
            () => {
              m.currentTime = pos;
              m.playbackRate = rate;
              if (!wasPaused) void m.play();
              else m.pause(); // autoplay would otherwise restart a paused player
            },
            { once: true },
          );
          activeAudio = i;
          rebuildMenu();
        };

        /** Fill one popup with the lists it owns. */
        const fillMenu = (host: HTMLElement, kinds: MenuKind[]) => {
          host.textContent = "";
          const shown = kinds.filter((k) => k !== "picture" || (choice && mayBeInterlaced((m as HTMLVideoElement).videoHeight)));
          const section = (label: string) => {
            if (shown.length < 2) return; // a single-list popup needs no heading
            const h = document.createElement("h4");
            h.textContent = label;
            host.appendChild(h);
          };
          const item = (label: string, on: boolean, fn: () => void, action = false) => {
            const b = document.createElement("button");
            b.type = "button";
            b.setAttribute("role", action ? "menuitem" : "menuitemradio");
            if (!action) b.setAttribute("aria-checked", String(on));
            b.textContent = label;
            if (on) b.classList.add("on");
            b.addEventListener("click", fn);
            host.appendChild(b);
          };
          if (kinds.includes("subs")) {
            section(S.subtitles);
            item(S.subtitlesOff, activeSub < 0, () => {
              setSub(-1);
              closePops();
            });
            subTracks.forEach((entry, i) =>
              item(entry.label || `#${i + 1}`, activeSub === i, () => {
                setSub(i);
                closePops();
              }),
            );
            item(isAudio ? S.loadLyrics : S.loadSubtitles, false, () => fileInput.click(), true);
            if (activeSub >= 0) {
              const row = document.createElement("div");
              row.className = "ot-media-step";
              const value = document.createElement("span");
              showDelay = () => (value.textContent = `${S.subtitleDelay} ${fmtDelay()}`);
              showDelay();
              row.appendChild(value);
              for (const [sign, label, by] of [["\u2212", S.subtitlesEarlier, -DELAY_STEP], ["+", S.subtitlesLater, DELAY_STEP]] as const) {
                const b = document.createElement("button");
                b.type = "button";
                b.setAttribute("role", "menuitem");
                b.textContent = sign;
                b.title = label;
                b.setAttribute("aria-label", label);
                b.addEventListener("click", () => shiftSubs(by));
                row.appendChild(b);
              }
              host.appendChild(row);
            }
          }
          if (kinds.includes("chapters"))
            chapters.forEach((c, i) =>
              item(`${fmtClock(c.start)}  ${c.title || `#${i + 1}`}`, i === chapterAt(chapters, m.currentTime), () => {
                m.currentTime = c.start;
                closePops();
              }),
            );
          if (kinds.includes("audio") && audioTracks.length > 1) {
            section(S.audioTracks);
            audioTracks.forEach((a, i) => item(a.label || a.language || `#${i + 1}`, activeAudio === i, () => void switchAudio(i)));
          }
          if (kinds.includes("speed")) {
            section(S.speed);
            for (const r of [0.5, 0.75, 1, 1.25, 1.5, 2])
              item(`${r}\u00d7`, Math.abs(m.playbackRate - r) < 0.01, () => {
                setRate(r, false);
                closePops();
              });
          }
          if (shown.includes("picture") && choice) {
            section(S.deinterlace);
            for (const [mode, label] of [["auto", S.automatic], ["on", S.on], ["off", S.off]] as [DeinterlaceMode, string][])
              item(label, choice.mode === mode, () => {
                choice.set(mode);
                repaintPicture();
                closePops();
              });
          }
        };
        const rebuildMenu = () => {
          for (const p of pops) fillMenu(p.el, p.kinds);
          if (audioBtn) audioBtn.hidden = audioTracks.length < 2; // only worth a button with a choice
          if (chapterBtn) chapterBtn.hidden = !chapters.length;
          bar?.classList.toggle("ot-media-bar-full", chapters.length > 0);
        };

        // Decoded audio needs only the track list, which sits at the head of the file: start it
        // from there at once, before the full scan (subtitles, fonts) has read the whole file.
        let audioChecked = false;
        const useTracks = (info: MkvInfo) => {
          mkvInfo = info;
          audioTracks = info.audio;
          rebuildMenu();
          if (audioChecked) return;
          audioChecked = true;
          // Video plays but the audio codec has no browser decoder: the element stays
          // silent with no error event. For AC-3/E-AC-3/DTS/TrueHD we decode it ourselves
          // (libav) and play it in sync with the muted video; other codecs we just report.
          const activeCodec = audioTracks[activeAudio]?.codec ?? "";
          if (activeCodec && browserLacksAudioCodec(activeCodec, m)) {
            if (/^A_(E?AC3|DTS|TRUEHD|MLP)$/i.test(activeCodec)) void this.startDecodedAudio(m, activeAudio, showToast, directFor(activeAudio));
            else showToast(S.mediaAudioUnsupported);
          }
        };
        if (legacy)
          m.addEventListener("loadedmetadata", () => {
            audioTracks = legacy.controls.audioTracks().map((codec, i) => ({ number: i, codec, language: "", label: "" }));
            rebuildMenu();
          });
        else if (!isAudio) window.setTimeout(async () => {
          if (!this.wrap) return;
          try {
            const blob = this.eagerBytes ? null : srcBlob;
            if (blob) {
              const head = await readMkvHeader(blob);
              if (!head || !this.wrap) return; // not Matroska
              useTracks(head);
            }
            const stop = { aborted: false };
            this.teardown.push(() => (stop.aborted = true));
            const info = blob ? await extractMkvInfoFromBlob(blob, stop) : extractMkvInfo(await this.buffer());
            if (!this.wrap || stop.aborted) return;
            // Keep the head's Cues index if the scan found no clusters (it never does less).
            if (!info.clusters.length && mkvInfo) info.clusters = mkvInfo.clusters;
            // Hand the file's embedded fonts to libass BEFORE selecting a track, so the
            // first styled render already resolves the intended (incl. CJK) faces.
            for (const f of info.fonts) {
              const url = URL.createObjectURL(new Blob([f.data as BlobPart], { type: f.mime || "font/otf" }));
              this.subUrls.push(url); // revoked on dispose alongside the VTT blobs
              fileFonts.push(url);
            }
            // Embedded hosts (subtitle editor) drive subtitles themselves, so don't add
            // or auto-select the file's own subtitle tracks; keep fonts and audio though.
            if (!this.opts.embedded)
              info.subtitles.forEach((s, i) => addSubTrack({ label: s.label || s.language, lang: s.language, vtt: s.vtt, assDoc: s.assDoc }, i === 0));
            useTracks(info);
          } catch {
            /* track info is best-effort */
          }
        });
        // Subtitles and lyrics lying beside the file, then what the file says about itself.
        const showChapters = (list: readonly Chapter[]): void => {
          if (!this.wrap || !list.length) return;
          chapters = [...list];
          drawTicks();
          rebuildMenu();
        };
        void (async () => {
          await Promise.resolve(); // once mounted
          showChapters(source.chapters ?? []);
          for (const side of source.sidecars ?? []) {
            const file = await side.load().catch(() => null);
            if (!file) continue;
            if (!/\.cue$/i.test(side.name)) await loadSubFile(side.name, file, !subTracks.length).catch(() => undefined);
            else if (!chapters.length && file.size < 1 << 20)
              showChapters(cueChaptersFor(decodeCue(new Uint8Array(await file.arrayBuffer())), source.filename ?? "", side.name));
          }
          if (legacy || !this.wrap || this.opts.embedded) return;
          let found = chapters.length ? chapters : await readChapters(srcBlob).catch(() => []);
          if (isAudio) {
            const mb = await import("mediabunny");
            const tags = await new mb.Input({ source: new mb.BlobSource(srcBlob), formats: mb.ALL_FORMATS }).getMetadataTags().catch(() => null);
            if (!this.wrap) return;
            if (!found.length) found = commentChapters(tags?.raw as Record<string, unknown> | undefined);
            if (tags?.lyrics) addLyrics(tags.lyrics, S.lyrics, activeSub < 0);
          }
          showChapters(found);
        })().catch(() => undefined);
        if (choice) {
          if (legacy) repaintPicture = () => legacy.controls.repaint();
          else repaintPicture = this.mountDeinterlacer(stage, m as HTMLVideoElement, choice, onOverlay);
        }
        const ownFs = !isAudio && !!document.fullscreenEnabled && !!wrap.requestFullscreen;
        // Our own fullscreen button: the native bar's takes the bare video, where the
        // styled-subtitle canvas cannot follow, so that one is hidden when it exists.
        if (ownFs && !ownBar) wrap.classList.add("ot-media-ownfs");
        const fsBtn = document.createElement("button");
        fsBtn.type = "button";
        fsBtn.innerHTML = ICONS.fullscreen;
        fsBtn.title = S.fullscreen;
        fsBtn.setAttribute("aria-label", S.fullscreen);
        fsBtn.addEventListener("click", toggleFullscreen);
        // In embedded mode the host owns subtitle choice, so hide the CC button/menu.
        const showCC = !this.opts.embedded;
        if (ownBar) {
          btn.className = "ot-media-barbtn";
          if (isAudio) btn.innerHTML = ICONS.lyrics;
          else btn.textContent = "CC";
          btn.title = isAudio ? S.lyrics : S.subtitles;
          btn.setAttribute("aria-label", btn.title);
          fsBtn.className = "ot-media-barbtn";
          // The speed button wears the current rate, which is also what it is for.
          const speedBtn = document.createElement("button");
          speedBtn.type = "button";
          speedBtn.className = "ot-media-barbtn ot-media-ratebtn";
          speedBtn.title = S.speed;
          speedBtn.setAttribute("aria-label", S.speed);
          const showRate = () => (speedBtn.textContent = `${Math.round(m.playbackRate * 100) / 100}\u00d7`);
          m.addEventListener("ratechange", showRate);
          showRate();
          audioBtn = document.createElement("button");
          audioBtn.type = "button";
          audioBtn.className = "ot-media-barbtn";
          audioBtn.innerHTML = ICONS.audio;
          audioBtn.title = S.audioTracks;
          audioBtn.setAttribute("aria-label", S.audioTracks);
          audioBtn.hidden = true; // shown once the file turns out to have several tracks
          chapterBtn = document.createElement("button");
          chapterBtn.type = "button";
          chapterBtn.className = "ot-media-barbtn";
          chapterBtn.innerHTML = ICONS.chapters;
          chapterBtn.title = S.chapters;
          chapterBtn.setAttribute("aria-label", S.chapters);
          chapterBtn.hidden = true; // shown once the file turns out to have some
          const extras: HTMLElement[] = [chapterBtn, speedBtn];
          if (showCC) extras.push(audioBtn, btn);
          if (ownFs) extras.push(fsBtn);
          bar = buildBar(extras);
          if (isAudio) bar.classList.add("ot-media-bar-audio");
          stage.append(makePop(speedBtn, ["speed", "picture"]), makePop(chapterBtn, ["chapters"]));
          if (showCC) stage.append(makePop(audioBtn, ["audio"]), makePop(btn, ["subs"]));
          for (const p of pops) p.el.classList.add("ot-media-menu-up"); // they hang above the bar
        } else {
          fsBtn.className = "ot-media-tracksbtn ot-media-fsbtn";
          if (this.opts.embedded) fsBtn.style.left = "14px";
          if (showCC && !isAudio) {
            wrap.appendChild(btn);
            wrap.appendChild(makePop(btn, ["subs", "audio"])); // one floating menu, as before
          }
          if (ownFs) wrap.appendChild(fsBtn); // iPhone keeps the native one: no element fullscreen there
        }
        rebuildMenu();
        wrap.appendChild(fileInput);
      }
      if (bar) stage.appendChild(bar);
      if (bigPlay && !isAudio) stage.appendChild(bigPlay);
      wrap.appendChild(stage);
      wrap.appendChild(rateBadge);
      this.opts.chrome?.({ wrap, stage, bar, media: m, isAudio });
      this.opts.onMedia?.(m, isAudio);
    } else if (source.url) {
      this.mountRemote(wrap, source.url, mime);
    } else {
      const d = document.createElement("div");
      d.className = "ot-media-msg";
      d.textContent = S.mediaEmpty;
      wrap.appendChild(d);
    }
    if (!reused) container.appendChild(wrap);
    this.wrap = wrap;
    wrap.focus();
  }

  /** Go back to where the file was left, and keep note of where it is. */
  private followPlace(m: HTMLMediaElement, id: string, isAudio: boolean, from: number | undefined, tell: (t: number) => void): void {
    let settled = !from; // until the old place is reached, 0:00 must not overwrite it
    let told = false;
    let last = 0;
    const back = () => {
      if (settled || !from) return;
      if (Number.isFinite(m.duration) && from >= m.duration) return void (settled = true);
      m.currentTime = from;
      if (!told) tell(from);
      told = true;
    };
    m.addEventListener("loadedmetadata", back); // again if the file had to be converted
    const keep = () => {
      if (settled && m.duration > 0 && Number.isFinite(m.duration)) rememberFile(id, { t: m.ended ? null : placeToKeep(m.currentTime, m.duration, isAudio) });
    };
    m.addEventListener("timeupdate", () => {
      if (!settled && m.readyState >= 2 && !m.seeking) settled = m.currentTime > 1;
      if (performance.now() - last < 5000) return;
      last = performance.now();
      keep();
    });
    for (const ev of ["pause", "ended", "seeked"]) m.addEventListener(ev, keep);
    const hidden = () => document.hidden && keep();
    document.addEventListener("visibilitychange", hidden);
    this.teardown.push(() => document.removeEventListener("visibilitychange", hidden));
    this.keepPlace = keep;
  }

  /** Lyrics above the controls of a sound: the line being sung stands out and stays in view. */
  private mountLyrics(stage: HTMLElement, m: HTMLMediaElement, delay: () => number): { show(lines: LyricLine[]): void; paint(): void } {
    const panel = document.createElement("div");
    panel.className = "ot-media-lyrics";
    panel.hidden = true;
    panel.tabIndex = 0;
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", this.S.lyrics);
    stage.insertBefore(panel, m);
    let lines: LyricLine[] = [];
    let at = -1;
    let touchedAt = -Infinity; // someone reading ahead is not pulled back at once
    for (const ev of ["wheel", "pointerdown", "touchmove"]) panel.addEventListener(ev, () => (touchedAt = performance.now()), { passive: true });
    const paint = () => {
      const i = lyricAt(lines, m.currentTime - delay());
      if (i === at || panel.hidden) return;
      panel.children[at]?.removeAttribute("aria-current");
      at = i;
      const el = panel.children[i] as HTMLElement | undefined;
      el?.setAttribute("aria-current", "true");
      if (performance.now() - touchedAt < 4000) return;
      const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      panel.scrollTo({ top: el ? el.offsetTop - panel.offsetTop - (panel.clientHeight - el.offsetHeight) / 2 : 0, behavior: smooth ? "smooth" : "auto" });
    };
    const timer = window.setInterval(() => !document.hidden && paint(), 100);
    this.teardown.push(() => window.clearInterval(timer));
    const show = (next: LyricLine[]) => {
      lines = next;
      at = -1;
      panel.hidden = !next.length;
      panel.replaceChildren(
        ...next.map((l) => {
          const el = document.createElement(l.t === null ? "p" : "button");
          el.textContent = l.text || (l.t === null ? "" : "\u266a");
          if (l.t !== null) {
            (el as HTMLButtonElement).type = "button";
            el.addEventListener("click", () => {
              touchedAt = -Infinity;
              m.currentTime = Math.max(0, l.t! + delay() + 0.01);
            });
          }
          return el;
        }),
      );
      paint();
    };
    return { show, paint };
  }

  /** Draws deinterlaced pictures over a video the browser plays. Returns what repaints the current one. */
  private mountDeinterlacer(stage: HTMLElement, v: HTMLVideoElement, choice: DeinterlaceChoice, onOverlay: (on: boolean) => void): () => void {
    const callback = (v as { requestVideoFrameCallback?: (cb: (now: number, md: { mediaTime: number }) => void) => number }).requestVideoFrameCallback?.bind(v);
    let frameTime = -1;
    if (!callback) return () => undefined;
    let d: Deinterlacer | null = null;
    let failed = false;
    let on = false;
    let stopped = false;
    const place = () => {
      if (d && on) Object.assign(d.canvas.style, { left: `${v.offsetLeft}px`, top: `${v.offsetTop}px`, width: `${v.offsetWidth}px`, height: `${v.offsetHeight}px` });
    };
    const ro = new ResizeObserver(place);
    ro.observe(v);
    ro.observe(stage);
    const paint = () => {
      const w = v.videoWidth;
      const h = v.videoHeight;
      let show = !failed && w > 0 && mayBeInterlaced(h) && choice.wanted(v, w, h, performance.now());
      if (show && !d) {
        d = Deinterlacer.create();
        if (d) {
          d.canvas.className = "ot-media-deint";
          d.canvas.setAttribute("aria-hidden", "true");
          stage.insertBefore(d.canvas, v.nextSibling);
        }
      }
      if (show && !d?.draw(v, w, h, frameTime)) {
        failed = true;
        show = false;
      }
      if (show !== on) {
        on = show;
        if (d) d.canvas.hidden = !on;
        place();
        onOverlay(on);
      }
    };
    const step = (_now: number, md: { mediaTime: number }) => {
      if (stopped) return;
      frameTime = md.mediaTime;
      paint();
      callback(step);
    };
    callback(step);
    this.teardown.push(() => {
      stopped = true;
      ro.disconnect();
      d?.canvas.remove();
      d?.destroy();
    });
    return paint;
  }

  /** Draws the showing text track over our own picture. Returns the element that parses the cues. */
  private mountCues(stage: HTMLElement, m: HTMLMediaElement): HTMLVideoElement {
    const host = document.createElement("video");
    const box = document.createElement("div");
    box.className = "ot-media-cues";
    stage.insertBefore(box, m.nextSibling);
    let shown = "";
    const paint = () => {
      const t = m.currentTime;
      const cues: VTTCue[] = [];
      for (const track of host.textTracks)
        if (track.mode === "showing" && track.cues) for (const c of track.cues) if (c.startTime <= t && t < c.endTime) cues.push(c as VTTCue);
      const key = cues.map((c) => `${c.startTime} ${c.text}`).join("\n");
      if (key === shown) return;
      shown = key;
      box.replaceChildren(
        ...cues.map((c) => {
          const line = document.createElement("div");
          line.appendChild(c.getCueAsHTML());
          return line;
        }),
      );
    };
    const timer = window.setInterval(paint, 50);
    this.teardown.push(() => window.clearInterval(timer));
    return host;
  }

  /** A stream by address: the browser's bar and nothing that needs the bytes. */
  private mountRemote(wrap: HTMLElement, url: string, mime: string): void {
    const S = this.S;
    const isAudio = mime.startsWith("audio/") || /\.(mp3|m4a|aac|flac|wav|oga|ogg|opus|weba)(\?|#|$)/i.test(url);
    const m = document.createElement(isAudio ? "audio" : "video") as HTMLMediaElement;
    this.media = m;
    m.controls = true;
    m.autoplay = !this.opts.embedded;
    m.src = url;
    wrap.setAttribute("aria-label", isAudio ? S.mediaKeysAudio : S.mediaKeys);
    const stage = document.createElement("div");
    stage.className = "ot-media-stage";
    stage.appendChild(m);
    m.addEventListener("error", () => {
      wrap.textContent = "";
      const d = document.createElement("div");
      d.className = "ot-media-msg";
      d.textContent = S.mediaUnsupported;
      wrap.appendChild(d);
      this.opts.onError?.(S.mediaUnsupported);
    });
    wrap.appendChild(stage);
    this.opts.chrome?.({ wrap, stage, bar: null, media: m, isAudio });
    this.opts.onMedia?.(m, isAudio);
  }

  /** The oscilloscope over an audio file's empty stage, with its own on/off button.
   *  Drawing is in visualizer.ts; what lives here is where the samples come from. */
  private mountScope(stage: HTMLElement, m: HTMLMediaElement, S: MediaStrings): void {
    const AudioCtx = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return; // no Web Audio: no scope, and no button promising one
    const row = document.createElement("div");
    row.className = "ot-media-scoperow";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ot-media-vizbtn";
    btn.textContent = S.scope;
    btn.setAttribute("aria-live", "polite"); // the label is the state, so read the change
    row.appendChild(btn);
    const canvas = document.createElement("canvas");
    canvas.className = "ot-media-scope";
    canvas.setAttribute("aria-hidden", "true"); // decoration: the audio is the content
    stage.insertBefore(row, m);
    stage.insertBefore(canvas, m);

    // The element's own graph, built once. Routing an element through a suspended context
    // plays it silently, so this waits until a context actually runs (that needs a user
    // gesture in every browser) and leaves the scope flat until then.
    let ctx: AudioContext | null = null;
    let elementAnalyser: AnalyserNode | null = null;
    let building = false;
    const buildGraph = async (): Promise<void> => {
      if (elementAnalyser || building || this.decodedAudio || this.legacy) return;
      building = true;
      try {
        const c = new AudioCtx();
        await c.resume().catch(() => undefined);
        if (c.state !== "running") {
          await c.close().catch(() => undefined);
          return; // no user gesture yet; a later play or click tries again
        }
        const src = c.createMediaElementSource(m);
        const an = c.createAnalyser();
        an.fftSize = 2048;
        src.connect(an);
        an.connect(c.destination); // the analyser passes the sound through, so this is the output
        ctx = c;
        elementAnalyser = an;
        this.teardown.push(() => void ctx?.close().catch(() => undefined));
      } catch (e) {
        console.warn("[mediaplay:scope] no analyser for this element:", e);
      } finally {
        building = false;
      }
    };
    // AC-3, DTS, TrueHD and ALAC carry their sound in their own graph, which already has an
    // analyser; the element is muted there, so its own graph would show a flat line.
    const analyser = (): AnalyserNode | null => this.decodedAudio?.analyser() ?? this.legacy?.analyser() ?? elementAnalyser;

    const viz = new Visualizer(canvas, analyser, { colour: SCOPE_COLOUR });
    this.teardown.push(() => viz.destroy());

    // One button cycling waveform -> bars -> off, labelled with what it is showing: three
    // states, and a second button for a decoration would crowd a phone.
    let mode: (typeof SCOPE_MODES)[number] = "off";
    const label = { scope: S.scope, bars: S.scopeBars, off: S.scopeOff };
    const apply = (next: (typeof SCOPE_MODES)[number], save: boolean): void => {
      mode = next;
      const on = mode !== "off";
      canvas.hidden = !on;
      btn.textContent = label[mode];
      // The visible label is just the mode, which says nothing on its own out of context:
      // the accessible name carries what the control is as well as where it stands.
      btn.setAttribute("aria-label", `${S.visualiser}: ${label[mode]}`);
      btn.classList.toggle("on", on);
      if (save) {
        try {
          localStorage.setItem(SCOPE_KEY, mode);
        } catch {
          /* private mode */
        }
      }
      if (!on) return void viz.stop();
      viz.setMode(mode as VisualMode);
      void buildGraph().then(() => viz.start());
      viz.start(); // draws the empty shape straight away, so the canvas is never blank
    };
    btn.addEventListener("click", () => apply(SCOPE_MODES[(SCOPE_MODES.indexOf(mode) + 1) % SCOPE_MODES.length]!, true));
    m.addEventListener("play", () => {
      void ctx?.resume().catch(() => undefined);
      if (mode !== "off") void buildGraph().then(() => viz.start());
    });
    // Autoplay starts before any gesture, so the graph cannot be built yet, and a later
    // play() on an already-playing element fires no event to try again: watch for the
    // gesture itself, as the decoded path does, and stop once there is a graph.
    const gestures = ["pointerdown", "keydown", "touchstart"];
    const onGesture = () => {
      if (mode === "off") return;
      void buildGraph().then(() => {
        if (elementAnalyser || this.legacy?.analyser()) {
          dropGesture();
          viz.start();
        }
      });
    };
    const dropGesture = () => gestures.forEach((ev) => document.removeEventListener(ev, onGesture));
    gestures.forEach((ev) => document.addEventListener(ev, onGesture, { passive: true }));
    this.teardown.push(dropGesture);
    m.addEventListener("pause", () => viz.pause()); // freeze the trace, like a scope on hold
    m.addEventListener("ended", () => viz.pause());

    // Waveform by default, since that stage is empty anyway, except where motion is
    // unwelcome. "1" and "0" are what the first version of this stored.
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(SCOPE_KEY);
    } catch {
      /* private mode */
    }
    if (saved === "1") saved = "scope";
    else if (saved === "0") saved = "off";
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const host = this.opts.scope === undefined ? null : this.opts.scope ? "scope" : "off";
    const chosen = saved ?? host ?? (reduced ? "off" : "scope"); // a choice made here outlives the host's default
    apply(SCOPE_MODES.includes(chosen as (typeof SCOPE_MODES)[number]) ? (chosen as (typeof SCOPE_MODES)[number]) : "scope", false);
  }

  /** Decode an AC-3/E-AC-3 track with libav and play it in sync with the muted video. */
  private async startDecodedAudio(video: HTMLMediaElement, audioIndex: number, showToast: (text: string) => void, direct?: DirectAudioInfo): Promise<void> {
    const base = this.opts.libav?.base ?? new URL("libav/", document.baseURI).toString();
    // The native track is silent (undecodable) anyway; muting also lets it autoplay
    // (unmuted autoplay is policy-blocked, which left it paused and starved the audio
    // scheduler, since audio only advances while the video clock runs). The engine's
    // first-gesture handler lifts this mute and resumes on the user's play. Embedded
    // hosts drive playback, so don't force play there (it would autoplay in an editor).
    video.muted = true;
    if (!this.opts.embedded) void video.play().catch(() => undefined);
    try {
      const { playSyncedAudio } = await import("./synced-audio");
      if (!this.srcBlob) return;
      const handle = await playSyncedAudio(video, this.srcBlob, audioIndex, base, direct);
      if (this.media !== video) {
        if (handle && handle !== "undecodable") handle.destroy();
        return;
      }
      if (handle && handle !== "undecodable") {
        this.decodedAudio = handle;
        this.refreshControls?.(); // it carries the sound now, so the mute icon changes
      } else showToast(this.S.mediaAudioUnsupported);
    } catch (e) {
      console.warn("[mediaplay:audio] decode path failed:", e);
      if (this.media === video) showToast(this.S.mediaAudioUnsupported);
    }
  }

  /** Restart the video decoder when the picture stops while the clock (and the sound) runs on. */
  private watchPicture(v: HTMLVideoElement): void {
    const watch = new PictureWatch(v);
    for (const ev of ["seeked", "emptied", "loadstart"]) v.addEventListener(ev, () => watch.reset());
    const timer = window.setInterval(() => {
      if (this.media !== v || !watch.check(performance.now(), document.visibilityState === "visible")) return;
      console.warn("[mediaplay] the picture stopped at", v.currentTime.toFixed(2), "s; restarting the video decoder");
      v.currentTime = v.currentTime; // a seek in place flushes and restarts the decoder
    }, 1000);
    this.teardown.push(() => window.clearInterval(timer));
  }

  /** Read the whole file into a TRANSIENT buffer (not cached), for the paths that still need
   * random access: the one-time info/subtitle/font extraction (buffer freed right after), and,
   * until it's streamed, the AC-3/E-AC-3 audio reader (which holds it only while that audio
   * plays). Not caching is what keeps the file out of RAM during normal editing. */
  private async buffer(): Promise<Uint8Array> {
    if (this.eagerBytes) return this.eagerBytes;
    if (!this.srcBlob) return new Uint8Array(0);
    return new Uint8Array(await this.srcBlob.arrayBuffer());
  }

  getBytes(): Uint8Array | undefined {
    return this.eagerBytes ?? undefined;
  }

  getMediaElement(): HTMLMediaElement | undefined {
    return this.media ?? undefined;
  }

  setSubtitleText(content: string, filename: string): void {
    this.applyLiveSubtitle?.(content, filename);
  }

  // libass asks fontconfig for a fallback when a family is missing, and fontconfig picks
  // among the font files it was handed (the default font is only a last resort and is
  // never indexed). That made an unsupplied Arial draw in, say, Klee One. This worker
  // wrapper rewrites the worker's fonts.conf so the default font, passed first in
  // `fonts`, gets a family name that sans-serif prefers; a glyph it lacks (CJK) still
  // falls through to a supplied font that has it.
  private fallbackWorker(): string {
    if (this.fallbackWorkerUrl) return this.fallbackWorkerUrl;
    const xml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const file = `/fonts/font0-${this.fontUrl.split("/").pop() ?? ""}`;
    const conf = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
<dir>/fonts</dir>
<match target="pattern"><test qual="any" name="family"><string>mono</string></test><edit name="family" mode="assign" binding="same"><string>monospace</string></edit></match>
<match target="pattern"><test qual="any" name="family"><string>sans serif</string></test><edit name="family" mode="assign" binding="same"><string>sans-serif</string></edit></match>
<match target="pattern"><test qual="any" name="family"><string>sans</string></test><edit name="family" mode="assign" binding="same"><string>sans-serif</string></edit></match>
<match target="scan"><test name="file"><string>${xml(file)}</string></test><edit name="family" mode="prepend" binding="strong"><string>mediaplay fallback</string></edit></match>
<alias binding="strong"><family>sans-serif</family><prefer><family>mediaplay fallback</family></prefer></alias>
<cachedir>/fontconfig</cachedir>
</fontconfig>`;
    const worker = new URL(this.workerUrl, document.baseURI).href; // a blob worker resolves nothing relative
    // Emscripten runs preRun callbacks last-pushed first: ours, pushed before the worker's own
    // (which writes the stock fonts.conf), runs after them. A failure keeps the stock file.
    const src = `self.Module = {
  locateFile: (p) => new URL(p, ${JSON.stringify(worker)}).href,
  preRun: [() => { try { Module.FS.writeFile("/assets/fonts.conf", ${JSON.stringify(conf)}); } catch (e) {} }],
};
importScripts(${JSON.stringify(worker)});`;
    this.fallbackWorkerUrl = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    return this.fallbackWorkerUrl;
  }

  setSubtitleFonts(fonts: readonly SubtitleFont[]): void {
    const next = new Map<string, SubtitleFont>();
    for (const f of fonts) if (!next.has(f.name)) next.set(f.name, f);
    const same = next.size === this.hostFonts.size && [...next.keys()].every((k) => this.hostFonts.has(k));
    if (same) return;
    for (const [k, url] of this.hostFonts) {
      if (next.has(k)) continue;
      URL.revokeObjectURL(url);
      this.hostFonts.delete(k);
    }
    for (const [k, f] of next) {
      if (this.hostFonts.has(k)) continue;
      this.hostFonts.set(k, URL.createObjectURL(new Blob([f.data as BlobPart], { type: f.mime || "font/ttf" })));
    }
    this.onHostFonts?.();
  }

  focus(): void {
    this.wrap?.focus?.();
  }

  destroy(): void {
    this.keepPlace?.();
    this.keepPlace = null;
    // Stopped here, not when the page gets round to it: a stale callback must find nothing to play.
    if (this.media && !this.legacy) releaseMedia(this.media);
    this.decodedAudio?.destroy();
    this.decodedAudio = null;
    this.refreshControls = null;
    this.applyLiveSubtitle = null;
    this.onHostFonts = null;
    for (const u of this.hostFonts.values()) URL.revokeObjectURL(u);
    this.hostFonts.clear();
    if (this.fallbackWorkerUrl) URL.revokeObjectURL(this.fallbackWorkerUrl);
    this.fallbackWorkerUrl = null;
    this.legacy?.destroy();
    this.legacy = null;
    this.media = null;
    for (const fn of this.teardown) fn();
    this.teardown = [];
    if (this.onDocKey) document.removeEventListener("keydown", this.onDocKey, true);
    this.onDocKey = null;
    for (const u of this.subUrls) URL.revokeObjectURL(u);
    this.subUrls = [];
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    if (this.opts.host) this.wrap?.replaceChildren();
    else this.wrap?.remove();
    this.wrap = null;
  }
}

/**
 * Mount a read-only media player into `container` and start playing `source`.
 * Returns a handle to read the original bytes, focus, or tear the player down.
 */
export function createMediaPlayer(container: HTMLElement, source: MediaSource, opts: MediaPlayerOptions = {}): MediaPlayerHandle {
  return new MediaPlayer(container, source, opts);
}
