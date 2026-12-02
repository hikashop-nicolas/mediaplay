# libav.js — AC-3 / E-AC-3 / DTS / TrueHD decoder (LGPL-2.1)

These files are a **custom [libav.js](https://github.com/Yahweasel/libav.js) build**
containing only FFmpeg's AC-3, E-AC-3, DTS (dca), TrueHD and MLP audio decoders,
compiled to WebAssembly. They are used by mediaplay to play audio tracks that browsers
can't decode natively.

- `libav-6.9.8.1-audio.mjs` — loader/factory
- `libav-6.9.8.1-audio.wasm.mjs` — Emscripten glue
- `libav-6.9.8.1-audio.wasm.wasm` — the compiled decoders

## License

These files incorporate FFmpeg (libavutil, libavcodec) and are licensed under the
**GNU Lesser General Public License, version 2.1 or later (LGPL-2.1+)**. FFmpeg is
Copyright (c) 2000–2024 Fabrice Bellard and the FFmpeg developers; the libav.js wrapper
is Copyright (c) 2019–2025 Yahweasel. No GPL-only components are enabled. Only the
`ac3`/`eac3`/`dca`/`truehd`/`mlp` decoders and the `ac3`/`dca`/`mlp` parsers are built in.

mediaplay itself is MIT; it uses this LGPL component as a separate, replaceable module
(served as its own static assets), which LGPL permits. To exercise your LGPL rights you
may replace these files with your own libav.js build of the same interface.

## Rebuilding

Built with Emscripten 5.0.0 (pinned: the same version gives a byte-identical result, which is how
Omnitext's F-Droid build reproduces these files from source).

```
# in a checkout of https://github.com/Yahweasel/libav.js at tag v6.9.8.1
cd configs
node mkconfig.js audio '["avcodec","decoder-eac3","decoder-ac3","parser-ac3","decoder-dca","parser-dca","decoder-truehd","decoder-mlp","parser-mlp"]'
cd ..
docker run --rm -v "$PWD:/src" -w /src emscripten/emsdk:5.0.0 \
  bash -lc 'apt-get update && apt-get install -y pkg-config && make -j"$(nproc)" build-audio'
# then copy dist/libav-6.9.8.1-audio.mjs, .wasm.mjs, .wasm.wasm here
```

# libav.js — AVI / WMV / MPEG decoder (LGPL-2.1)

`libav-6.9.8.1-video.mjs`, `.wasm.mjs` and `.wasm.wasm` are a second build of the same libav.js and
FFmpeg, under the same license terms as above: the AVI, ASF, DV and MPEG demuxers, the old video and
sound decoders listed below, and swscale. No GPL or nonfree component is enabled.
`video-worker.mjs` and `mpeg-clock.mjs` are mediaplay's own code (MIT).

Same checkout and compiler as above; `-O3 -msimd128` because picture decoding has to keep up:

```
cd configs
node mkconfig.js video '["avformat","avcodec","swscale","demuxer-avi","demuxer-asf","demuxer-dv","demuxer-mpegps","demuxer-mpegts","demuxer-mpegvideo","decoder-mpeg4","decoder-msmpeg4v1","decoder-msmpeg4v2","decoder-msmpeg4v3","decoder-wmv1","decoder-wmv2","decoder-wmv3","decoder-vc1","decoder-mjpeg","decoder-h263","decoder-mpeg1video","decoder-mpeg2video","decoder-cinepak","decoder-msvideo1","decoder-msrle","decoder-indeo3","decoder-indeo4","decoder-indeo5","decoder-huffyuv","decoder-dvvideo","decoder-rawvideo","parser-mpeg4video","parser-vc1","parser-h263","parser-mpegvideo","parser-mjpeg","parser-h264","parser-dvaudio","decoder-mp3","decoder-mp2","decoder-mp1","decoder-pcm_dvd","parser-mpegaudio","decoder-wmav1","decoder-wmav2","decoder-wmapro","decoder-wmavoice","decoder-wmalossless","decoder-ac3","decoder-eac3","parser-ac3","decoder-dca","parser-dca","decoder-aac","parser-aac","decoder-vorbis","decoder-pcm_u8","decoder-pcm_s16le","decoder-pcm_s24le","decoder-pcm_s32le","decoder-pcm_f32le","decoder-pcm_mulaw","decoder-pcm_alaw","decoder-adpcm_ms","decoder-adpcm_ima_wav","decoder-dvaudio","bsf-mpeg4_unpack_bframes"]'
cd ..
docker run --rm -v "$PWD:/src" -w /src emscripten/emsdk:5.0.0 \
  bash -lc 'apt-get update && apt-get install -y pkg-config && make -j"$(nproc)" OPTFLAGS="-O3 -msimd128" dist/libav-6.9.8.1-video.mjs dist/libav-6.9.8.1-video.wasm.mjs'
# then copy dist/libav-6.9.8.1-video.mjs, .wasm.mjs, .wasm.wasm here
```
