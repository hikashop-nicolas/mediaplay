# mediaplay

A standalone, framework-agnostic, client-side **audio / video player** for the browser.
Give it a `File`/`Blob` and it plays from disk, streaming the media on demand so a
multi-GB file never sits in RAM. When the browser can't play the file directly, it
**remuxes** ([mediabunny](https://mediabunny.dev/)) into a container it accepts,
**without re-encoding**, reading the source from disk as it goes, so the file's data
stays untouched.
Audio codecs the browser can't decode at all (**Dolby AC-3 / E-AC-3**) are decoded by a
bundled FFmpeg WASM decoder and played through Web Audio in sync with the video, and
**Apple Lossless (ALAC)**, which only Safari decodes, by a 21 KB build of Apple's own
decoder.
Embedded and external **subtitles** (SRT / ASS / SSA / VTT) are extracted and rendered,
with styled ASS via [libass](https://github.com/jellyfin/JavascriptSubtitlesOctopus)
using the fonts embedded in the file. No server, no upload: nothing ever leaves the
browser.

**[▶ Live demo](https://hikashop-nicolas.github.io/mediaplay/)** — drop an audio or video
file and play it.

Used in production by **[Omnitext](https://hikashop-nicolas.github.io/omnitext/)**, a free
browser editor for practically any file, as its media player, and by
[subedit](https://github.com/hikashop-nicolas/subedit) for subtitle preview.

```ts
import { createMediaPlayer } from "mediaplay";

const handle = createMediaPlayer(
  containerEl,
  { blob: file, mime: file.type, filename: file.name }, // a File/Blob streams from disk
  { onError: (msg) => console.warn(msg) },
);

// later:
handle.focus();
handle.destroy();
```

## What it does

- **Plays from disk** through a blob URL, using whatever codecs the platform supports.
  The `File`/`Blob` is read on demand (playback, remux, seeking, extraction), so the whole
  file is never held in memory. Only the file you open is touched; the player is read-only.
- **Falls back by remuxing** (stream copy where possible, WebCodecs transcode where the
  platform can decode but not stream-copy) into MP4 / WebM / OGG / WAV when direct
  playback fails, all in memory. If that also fails, a clear "not supported" message shows.
- **Decodes Dolby audio itself.** AC-3 / E-AC-3 tracks (which no browser decodes) go
  through a bundled FFmpeg-based WASM decoder and play via Web Audio, kept in sync with
  the muted video through play / pause / seek / speed changes. Volume and mute (keys and
  the native slider) apply to the decoded sound too.
- **Subtitles.** Text subtitle tracks embedded in Matroska / WebM (`S_TEXT/UTF8`,
  `S_TEXT/ASS`, `S_TEXT/WEBVTT`) are extracted to WebVTT and offered in a track menu;
  ASS/SSA tracks render styled via libass, using the **font attachments embedded in the
  file** (so CJK signs and karaoke render with the intended faces). External `.srt` /
  `.ass` / `.ssa` / `.vtt` files can be loaded from the menu, with legacy encodings
  (Shift_JIS, EUC-KR, GB18030, Windows-1252) auto-detected.
- **Audio-track switching** for files with multiple embedded audio tracks (by in-memory
  stream-copy remux, or by restarting the decoder in decoded-audio mode).
- **Comes back to where you stopped** in a long file (video from 5 minutes, sound from 15),
  with a button to start over. Kept in this browser, under a fingerprint instead of the name.
- **Chapters** of Matroska, MP4 / M4B, MP3 and Ogg / FLAC files: marks on the timeline, a list,
  and `PageUp` / `PageDown`.
- **Lyrics.** An `.lrc` file beside the song (or loaded from the menu), or the lyrics in its tags,
  follow the music line by line; over a video they show as subtitles. Subtitle files named after
  a media file are picked up the same way when a folder or a selection is opened.
- **Subtitle timing**: `G` / `H`, or the subtitles menu, show them earlier or later. Remembered per file.
- **Deinterlacing**, automatic where interlaced pictures are detected (DVD, TV, camcorders), in a
  WebGL shader; the speed menu can force it on or off.
- **Its own control bar**: play/pause, a timeline with the buffered ranges, clock,
  volume, chapters, the tracks menu (subtitles, audio, speed) and fullscreen. Hovering the timeline
  shows the frame under the pointer, decoded from the source bytes, so it also works for
  files the browser cannot play natively. `controls: "native"` keeps the browser's bar,
  `thumbnails: false` drops the hover previews.
- **Keyboard controls:** `Space`/`K` play-pause, `F` fullscreen, `M` mute, `S`/`D`
  speed, `C` subtitles, `←`/`→` seek, `↑`/`↓` volume, `Home`/`End` jump. Shortcuts keep
  working wherever focus sits in the player.

- **Queues and playlists.** Hand it several files, a folder, or a playlist file and it plays
  them one after another: next and previous (`N` / `P`, the bar, or the headset keys where the
  browser has a media session), repeat off / all / one, shuffle for a queue of music, and a
  list to jump around in, reorder (drag, or arrow keys), remove from, and see titles read from the files' tags. Fullscreen
  survives the jump to the next file, and only the file that is playing is ever open.
  A list opened again starts at the entry it was left at. M3U, M3U8, PLS, XSPF and CUE are read
  (a CUE album shows its songs as chapters); a queue can be written back as M3U8. See
  [Playing several files](#playing-several-files).

## Playing several files

```ts
import { createMediaPlayer, entriesFromFiles, entriesFromPlaylist, fileFinder, parsePlaylist, readDropped } from "mediaplay";

// Files, or a dropped folder: the media among them, in the order a person counts.
const files = await readDropped(event.dataTransfer);
const player = createMediaPlayer(el, entriesFromFiles(files), { repeat: "all" });

// A playlist file, with the files its lines name picked alongside it.
const items = parsePlaylist(await playlist.text(), playlist.name);
createMediaPlayer(el, entriesFromPlaylist(items, fileFinder(files, "Album/mix.m3u8")), {
  allowRemote: async () => confirm("This playlist plays from the web. Allow it?"),
  onChooseFolder: () => pickAFolderAndBuildTheEntriesAgain(),
});

player.next(); player.previous(); player.goTo(3);
player.setRepeat("one"); player.setShuffle(true); // shuffle is for all-audio queues only
```

An entry is lazy: `{ title, load() }`. `load()` returns the media when the entry's turn comes,
so a folder of hundreds costs nothing until played, and a host whose files cannot be read in
place (Android, where each is copied out of its provider) pays for one file at a time. A
playlist line with no file to go with it stays in the list, marked missing; a line on the web
is marked remote and plays only if `allowRemote` says yes, once per queue. A track that will
not play is named and passed over, unless every one has failed.

`PlaylistHandle` adds `next`, `previous`, `goTo`, `getQueue`, `getIndex`, `setRepeat`,
`setShuffle`, `add` and `remove` to the usual handle, and the options add `onTrackChange`,
`onQueueChange`, `allowRemote`, `onMissing` and `onChooseFolder`. Repeat and shuffle are
remembered between sessions. `parsePlaylist`, `writeM3u`, `PlayQueue` and the file helpers
work without a player. A `.m3u8` that is really an HLS stream is refused with
`HlsManifestError` instead of becoming a queue of segments. Folders are read one level deep,
by design.

## Supported formats

**Containers.** Direct playback covers whatever the browser's `<video>` / `<audio>`
element accepts (typically MP4 / M4V, WebM, Ogg, MP3, WAV, FLAC; Matroska on Chromium).
When direct playback fails, the in-memory remux fallback covers every container
mediabunny can demux: **MP4 / MOV, Matroska / WebM (.mkv / .mka), MPEG-TS (.mts /
.m2ts), MP3, WAV, Ogg, FLAC, ADTS/AAC**. **AVI, WMV/WMA/ASF and MPEG (MPG, VOB)** are decoded by a bundled
FFmpeg build and drawn on a canvas (see below). Anything else (RM…) shows the "not
supported" message.

**Video codecs.** Whatever the platform decodes — typically H.264/AVC, VP8, VP9, AV1,
and HEVC where the OS licenses it. Inside AVI, WMV/ASF and MPEG, decoded in software: MPEG-4
(DivX, Xvid), MS-MPEG-4, WMV 7/8/9, VC-1, Motion JPEG, DV, H.263, MPEG-1/2, Cinepak, Indeo,
MS Video 1, HuffYUV and raw video; H.264 goes through WebCodecs.

**Audio codecs.**

| Codec | How it plays |
|---|---|
| AAC, MP3, Opus, Vorbis, FLAC, PCM | Natively by the browser (directly or after remux) |
| **AC-3, E-AC-3 (Dolby Digital / Plus)** | Bundled FFmpeg WASM decoder → Web Audio, synced to the video |
| **DTS, TrueHD** | Same bundled decoder, fed from the Matroska reader |
| **ALAC (Apple Lossless)** | Native on Safari; elsewhere a 21 KB WASM build of Apple's own decoder ([`alac/NOTICE.md`](./alac/NOTICE.md)), fetched only when a file turns out to be ALAC |

### AVI, WMV, WMA, MPG and VOB

No browser opens these. `libav/video-worker.mjs` demuxes and decodes them in a worker; the
player draws the pictures on a canvas that behaves like a media element (`currentTime`,
`play()`, events…), with the sound as the clock. The same control bar, keyboard, queue and
subtitles work. `getMediaElement()` then returns that canvas. Files are recognised by their
first bytes, so a wrong extension does not matter. Serve the `libav/` directory (below); its
decoder is 4.7 MB (1.6 MB gzipped) and is fetched only for such a file. MPEG-2 in a transport
stream comes here too, once the browser and the remux have both failed.

The pieces of a DVD film (`VTS_01_1.VOB`, `VTS_01_2.VOB`…) given to `entriesFromFiles` together
become one entry on one timeline; nothing is copied. A clock that restarts inside a file, as on
most DVDs of several recordings, is mapped first (`libav/mpeg-clock.mjs`).

Not covered: timeline thumbnails, picture-in-picture, the subtitles inside the file (DVD ones are
pictures), deinterlacing, copy-protected discs, seeking in bare `.m2v`, and 1080p on slow devices. Reasons and measurements: [`_plans/LEGACY_FORMATS_PLAN.md`](./_plans/LEGACY_FORMATS_PLAN.md).

## Subtitle assets (libass)

Styled ASS rendering runs libass in a same-origin Web Worker, so the host must serve
three files: the worker JS, its `.wasm`, and a fallback font. They ship with the
`@jellyfin/libass-wasm` dependency under `node_modules/@jellyfin/libass-wasm/dist/js/`;
copy them into your served static directory and point the player at them:

```ts
createMediaPlayer(el, source, {
  libass: {
    workerUrl: "/assets/octopus/subtitles-octopus-worker.js", // .wasm must sit beside it
    fontUrl: "/assets/octopus/default.woff2",
  },
});
```

The defaults are `octopus/subtitles-octopus-worker.js` and `octopus/default.woff2`
resolved against `document.baseURI`. Without these assets, ASS tracks fall back to the
plain-text WebVTT rendering; everything else works. See
`scripts/copy-octopus-assets.mjs` for the copy step the demo uses. Fonts embedded in
the media file are extracted and handed to libass automatically; extra host fonts can
be passed via `libass.fonts` (URLs), or as bytes at any time with
`handle.setSubtitleFonts([{ name, data }])` (a subtitle editor hands over the fonts its
styles use; libass reads its fonts only at start, so a running render restarts when the
set changes).

## Dolby decoder assets (libav)

AC-3 / E-AC-3 decoding uses a custom [libav.js](https://github.com/Yahweasel/libav.js)
build containing only FFmpeg's ac3/eac3 decoders (~0.9 MB, LGPL-2.1 — see
`libav/NOTICE.md` for license text and rebuild instructions). The three files ship in
this package's `libav/` directory; copy them into your served static directory and
point the player at them:

```ts
createMediaPlayer(el, source, {
  libav: { base: "/assets/libav/" }, // default: libav/ under document.baseURI
});
```

See `scripts/copy-libav-assets.mjs` for the copy step the demo uses. Without these
assets, AC-3/E-AC-3 files play video-only with an "audio codec unsupported" notice.

## ALAC decoder assets

Apple Lossless decoding uses a WebAssembly build of Apple's own reference decoder
(21 KB, Apache-2.0 — see `alac/NOTICE.md` for provenance and rebuild instructions). The
two files ship in this package's `alac/dist/` directory; copy them into your served
static directory and point the player at them:

```ts
createMediaPlayer(el, source, {
  alac: { base: "/assets/alac/" }, // default: alac/ under document.baseURI
});
```

See `scripts/copy-alac-assets.mjs` for the copy step the demo uses. Nothing is fetched
until a file actually turns out to be ALAC, and on Safari, which decodes ALAC natively,
never at all. Without these assets, ALAC files fail to open on non-Safari browsers.

## API

- `createMediaPlayer(container, source, options?) => MediaPlayerHandle`
  - `source: { blob?: Blob; bytes?: Uint8Array; mime?: string; filename?: string }` — pass a
    `blob` (a `File`, streamed from disk) or `bytes` (already in memory); one or the other.
  - `options: { onError?; strings?; libass?: { workerUrl?, fontUrl?, fonts? }; libav?: { base? }; embedded? }`
  - `handle: { getMediaElement(); setSubtitleText(content, filename); setSubtitleFonts(fonts); getBytes(); focus(); destroy() }`
- `setLocale(code)` / `strings(override?)` — built-in i18n (English, French, Japanese, Spanish, German, Portuguese, Russian, Simplified Chinese, Italian, Polish, Korean, Turkish, Dutch, Swedish, Norwegian Bokmål, Danish, Ukrainian, Czech, Slovak, Bulgarian, Serbian, Croatian, Hebrew, Arabic, Persian and Traditional Chinese);
  a host with its own translations passes `options.strings` to override individual labels.
- Subtitle helpers, usable headlessly: `extractMkvInfo`, `extractMkvSubtitles`,
  `subtitleFileToVtt`, `decodeSubtitleBytes`, `srtToVtt`, `assFileToVtt`.

## Develop

```bash
npm install
npm run dev        # demo at the printed URL (drop a media file)
npm run test       # subtitle-parser unit tests
npm run typecheck
npm run build      # emits dist/
# audio regression harness: symlink a real file to demo/public/movie.mkv, then open
# /gaptest.html on the dev server - an AudioWorklet measures dropouts per second
```

**Two TypeScripts, on purpose.** The typecheck runs TypeScript 7, the native compiler, aliased as
`tsgo` and called by path; `typescript` itself stays on 6. TypeScript 7's package is a launcher for
a binary and exposes no JS compiler API, which Cypress needs to compile its specs, so with 7 under
that name every e2e spec fails to bundle. Keeping both gives the fast typecheck and a working suite.

## License

MIT for mediaplay itself. Two separately-served LGPL components: the libass
worker/wasm/font from `@jellyfin/libass-wasm` (see its `COPYRIGHT`), and the FFmpeg
ac3/eac3 decoder build in `libav/` (LGPL-2.1, see `libav/NOTICE.md`).
