// Decodes an AVI or WMV file off the main thread and posts pictures (VideoFrame) and sound
// (PCM). A plain static file beside the decoder, so no bundler has to understand it.
// Driven by src/legacy-media.ts. MIT, like the rest of mediaplay.
import Lib from "./libav-6.9.8.1-video.mjs";

const NOPTS_HI = -2147483648;
const READ = 32768; // bytes of packets per step: small, so a seek interrupts quickly
const FRAMES_AHEAD = 12;
const FRAMES_MAX = 48; // a badly interleaved file may need this many pictures to reach its sound
const SOUND_AHEAD = 2.5; // seconds
const SOUND_MAX = 8;

let la, fmt, readPkt, frameOut;
let video = null;
let audio = null;
const audios = [];
let gen = 0;
let target = 0;
let shown = 0;
let sent = 0;
let soundEnd = 0;
let mediaNow = 0;
let hidden = false;
let everSent = false;
let origin = null; // some recordings do not start at zero
let sws = { key: "", ctx: 0 };

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// setTimeout(0) is clamped to 4 ms once nested; a message round trip is not.
const breathe = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });

async function openStream(st) {
  const [, c, pkt, fr] = await la.ff_init_decoder(st.codec_id, { codecpar: st.codecpar, time_base: [st.time_base_num, st.time_base_den] });
  return { index: st.index, c, pkt, fr, tb: st.time_base_num / st.time_base_den, name: await la.avcodec_get_name(st.codec_id) };
}

async function open(file) {
  la = await Lib.LibAV({ noworker: true, base: new URL(".", import.meta.url).href.replace(/\/+$/, "") });
  await la.mkreadaheadfile("in", file);
  const [f, streams] = await la.ff_init_demuxer_file("in");
  fmt = f;
  readPkt = await la.av_packet_alloc();
  frameOut = await la.av_frame_alloc();
  let duration = 0;
  let width = 0;
  let height = 0;
  for (const st of streams) {
    const isVideo = st.codec_type === la.AVMEDIA_TYPE_VIDEO;
    if (!isVideo && st.codec_type !== la.AVMEDIA_TYPE_AUDIO) continue;
    if (st.duration > 0 && Number.isFinite(st.duration)) duration = Math.max(duration, st.duration);
    try {
      if (isVideo) {
        if (video) continue;
        const name = await la.avcodec_get_name(st.codec_id);
        width = await la.AVCodecParameters_width(st.codecpar);
        height = await la.AVCodecParameters_height(st.codecpar);
        // H.264 is the one codec here the browser has, usually in hardware.
        if (name === "h264") video = { index: st.index, tb: st.time_base_num / st.time_base_den, name, web: true, vd: null, times: [] };
        else video = await openStream(st);
      } else {
        audios.push(await openStream(st));
      }
    } catch (e) {
      postMessage({ k: "warn", m: `stream ${st.index}: ${e?.message ?? e}` });
    }
  }
  if (!video) throw new Error("no video this can decode");
  audio = audios[0] ?? null;
  postMessage({ k: "open", duration, width, height, video: video.name, audios: audios.map((a) => a.name) });
}

const seconds = (lo, hi, tb) => (hi === NOPTS_HI || lo === undefined ? null : la.i64tof64(lo, hi) * tb);

// AVPixelFormat -> [VideoFrame format, full range]
const DIRECT = { 0: ["I420", false], 12: ["I420", true], 4: ["I422", false], 13: ["I422", true], 5: ["I444", false], 14: ["I444", true] };

/** One decoded AVFrame -> VideoFrame; everything the browser has no format for goes through swscale. */
async function toVideoFrame(ptr, timestamp) {
  const w = await la.AVFrame_width(ptr);
  const h = await la.AVFrame_height(ptr);
  const pf = await la.AVFrame_format(ptr);
  const sarN = await la.AVFrame_sample_aspect_ratio_num(ptr);
  const sarD = await la.AVFrame_sample_aspect_ratio_den(ptr);
  // VideoFrame wants even sizes for subsampled formats; odd ones are converted.
  let direct = DIRECT[pf];
  if (direct && direct[0] !== "I444" && (w & 1 || (direct[0] === "I420" && h & 1))) direct = undefined;
  let data;
  let format;
  if (direct) {
    data = (await la.ff_copyout_frame_video_packed(ptr)).data;
    format = direct[0];
  } else {
    const key = `${pf},${w},${h}`;
    if (sws.key !== key) {
      if (sws.ctx) await la.sws_freeContext(sws.ctx);
      sws = { key, ctx: await la.sws_getContext(w, h, pf, w, h, 26 /* RGBA */, 2, 0, 0, 0) };
    }
    if (!sws.ctx) throw new Error(`no conversion from pixel format ${pf}`);
    await la.av_frame_unref(frameOut);
    await la.AVFrame_format_s(frameOut, 26);
    await la.AVFrame_width_s(frameOut, w);
    await la.AVFrame_height_s(frameOut, h);
    await la.sws_scale_frame(sws.ctx, frameOut, ptr);
    data = (await la.ff_copyout_frame_video_packed(frameOut)).data;
    format = "RGBX"; // alpha in these old formats is padding
  }
  const init = { format, codedWidth: w, codedHeight: h, timestamp: Math.round(timestamp * 1e6) };
  if (sarN > 0 && sarD > 0 && sarN !== sarD) {
    // Not square pixels: the width the picture is meant to be shown at.
    const dw = Math.round((w * sarN) / sarD);
    if (dw > w / 4 && dw < w * 4) { init.displayWidth = dw; init.displayHeight = h; }
  }
  if (direct) init.colorSpace = h >= 720 ? { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: direct[1] } : { matrix: "smpte170m", primaries: "smpte170m", transfer: "smpte170m", fullRange: direct[1] };
  return new VideoFrame(data, init);
}

function planes(f) {
  const n = f.nb_samples;
  const conv = (x) => {
    if (x instanceof Float32Array) return x.slice(0);
    const scale = x instanceof Int16Array ? 32768 : x instanceof Int32Array ? 2147483648 : 128;
    const bias = x instanceof Uint8Array ? 128 : 0;
    const o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) o[i] = (x[i] - bias) / scale;
    return o;
  };
  if (Array.isArray(f.data)) return f.data.map((p) => conv(p).slice(0, n));
  const ch = Math.max(1, Math.floor(f.data.length / n));
  const d = conv(f.data);
  if (ch === 1) return [d.slice(0, n)];
  return Array.from({ length: ch }, (_, c) => {
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) o[i] = d[i * ch + c];
    return o;
  });
}

/** avc1.PPCCLL from the first SPS in an Annex B packet, or null. */
function avcCodec(d) {
  for (let i = 0; i + 6 < d.length; i++)
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1 && (d[i + 3] & 31) === 7)
      return "avc1." + [d[i + 4], d[i + 5], d[i + 6]].map((b) => b.toString(16).padStart(2, "0")).join("");
  return null;
}
function isAvcKey(d) {
  for (let i = 0; i + 3 < d.length; i++) if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1 && (d[i + 3] & 31) === 5) return true;
  return false;
}

async function seekTo(t) {
  const at = t + (origin ?? 0);
  const [lo, hi] = la.f64toi64(Math.floor(at / video.tb));
  let r = await la.av_seek_frame(fmt, video.index, lo, hi, la.AVSEEK_FLAG_BACKWARD);
  // No usable index: start over and decode up to the target.
  if (r < 0) r = await la.av_seek_frame(fmt, video.index, 0, 0, la.AVSEEK_FLAG_BACKWARD | la.AVSEEK_FLAG_BYTE);
  for (const s of [video, ...audios]) if (s.c) await la.avcodec_flush_buffers(s.c);
  if (video.web) {
    video.times = [];
    if (video.vd && video.vd.state !== "closed") video.vd.close();
    video.vd = null;
  }
}

async function run() {
  let first = true;
  for (;;) {
    const g = gen;
    const goal = target;
    if (!first) await seekTo(goal);
    first = false;
    let last = null; // time of the last picture
    let held = []; // pictures with no time yet
    let step = 0.04;
    let spare = null; // the last picture before the goal, shown if the file ends first
    let nextSound = null;
    sent = shown = 0;
    soundEnd = goal;
    mediaNow = goal;

    const post = (f, t) => {
      if (g !== gen || hidden) return f.close();
      if (t < goal - step) { spare?.f.close(); spare = { f, t }; return; }
      spare?.f.close();
      spare = null;
      sent++;
      everSent = true;
      postMessage({ k: "v", g, t, f }, [f]);
    };
    const emit = async (ptr, t) => {
      last = t;
      // Not worth converting a picture nobody will see.
      const unseen = g !== gen || hidden || t < goal - 1;
      try { if (!unseen) post(await toVideoFrame(ptr, t), t); } catch (e) { postMessage({ k: "warn", m: String(e?.message ?? e) }); }
      await la.av_frame_free_js(ptr);
    };
    const pictures = async (packets, fin) => {
      if (video.web) return webPictures(packets, fin, post);
      for (const ptr of await la.ff_decode_multi(video.c, video.pkt, video.fr, packets, { fin, ignoreErrors: true, copyoutFrame: "ptr" })) {
        let t = seconds(await la.AVFrame_best_effort_timestamp(ptr), await la.AVFrame_best_effort_timestamphi(ptr), video.tb);
        if (t !== null) t -= origin ?? 0;
        if (t !== null && last !== null && t <= last) t = null; // repeated or backward time: count on
        if (t === null) {
          if (last === null && held.length < 8) held.push(ptr);
          else await emit(ptr, (last ?? goal) + step);
          continue;
        }
        if (last !== null && t - last < 0.2) step = last === null ? step : Math.min(step, Math.max(0.005, t - last));
        const n = held.length;
        for (const [i, p] of held.entries()) await emit(p, Math.max(0, t - (n - i) * step));
        held = [];
        await emit(ptr, t);
      }
      if (fin) { for (const [i, p] of held.entries()) await emit(p, goal + i * step); held = []; }
    };

    let eof = false;
    while (g === gen && !eof) {
      const pics = sent - shown;
      const sound = audio ? soundEnd - mediaNow : Infinity;
      const enough = hidden ? sound > SOUND_AHEAD && audio : pics >= FRAMES_AHEAD && sound > SOUND_AHEAD;
      if (audio && sound > SOUND_MAX && !everSent && !hidden) throw new Error("no picture this can decode");
      if (enough || pics >= FRAMES_MAX || (audio && sound > SOUND_MAX && pics >= 2)) { await pause(8); continue; }
      if (hidden && !audio) { await pause(100); continue; }
      const [res, packets] = await la.ff_read_frame_multi(fmt, readPkt, { limit: READ });
      eof = res !== 0 && res !== -la.EAGAIN && res !== la.EAGAIN && res !== -6;
      if (origin === null) {
        const p = (packets[video.index] ?? [])[0];
        if (p) {
          const t = seconds(p.pts, p.ptshi, video.tb) ?? seconds(p.dts, p.dtshi, video.tb) ?? 0;
          origin = t > 1 ? t : 0;
        }
      }
      await pictures(packets[video.index] ?? [], eof);
      if (g !== gen) break;
      if (audio) {
        for (const f of await la.ff_decode_multi(audio.c, audio.pkt, audio.fr, packets[audio.index] ?? [], { fin: eof, ignoreErrors: true })) {
          if (!f.nb_samples || !f.sample_rate) continue;
          let t = seconds(f.pts, f.ptshi, audio.tb);
          if (t !== null) t -= origin ?? 0;
          t ??= nextSound ?? goal;
          const d = f.nb_samples / f.sample_rate;
          nextSound = t + d;
          if (t + d <= goal) continue;
          const p = planes(f);
          soundEnd = t + d;
          postMessage({ k: "a", g, t, rate: f.sample_rate, p }, p.map((q) => q.buffer));
        }
      }
      await breathe();
    }
    if (g === gen) {
      if (spare && !sent) { sent++; everSent = true; postMessage({ k: "v", g, t: spare.t, f: spare.f }, [spare.f]); spare = null; }
      if (!everSent && !hidden) throw new Error("no picture this can decode");
      postMessage({ k: "eof", g, t: last });
    }
    spare?.f.close();
    for (const p of held) await la.av_frame_free_js(p);
    while (g === gen) await pause(15);
  }
}

// H.264 in AVI: packets carry decode times only, but the decoder gives pictures back in display
// order, so the k-th picture out takes the k-th smallest time in.
async function webPictures(packets, fin, post) {
  const v = video;
  for (const p of packets) {
    if (!v.vd) {
      const codec = avcCodec(p.data);
      if (!codec || !isAvcKey(p.data)) continue; // nothing decodes before a keyframe
      v.vd = new VideoDecoder({
        output: (f) => {
          const t = v.times.shift() ?? f.timestamp / 1e6;
          const nf = new VideoFrame(f, { timestamp: Math.round(t * 1e6) });
          f.close();
          v.post(nf, t);
        },
        error: (e) => postMessage({ k: "err", m: `h264: ${e.message}` }),
      });
      v.vd.configure({ codec, optimizeForLatency: false });
    }
    v.post = post;
    const t = (seconds(p.pts, p.ptshi, v.tb) ?? seconds(p.dts, p.dtshi, v.tb) ?? 0) - (origin ?? 0);
    v.times.push(t);
    v.times.sort((a, b) => a - b);
    v.vd.decode(new EncodedVideoChunk({ type: isAvcKey(p.data) ? "key" : "delta", timestamp: Math.round(t * 1e6), data: p.data }));
    while (v.vd.decodeQueueSize > 16) await pause(2);
  }
  if (fin && v.vd) await v.vd.flush().catch(() => undefined);
}

onmessage = async ({ data: m }) => {
  if (m.k === "open") {
    try {
      await open(m.file);
    } catch (e) {
      return postMessage({ k: "err", m: String(e?.message ?? e) });
    }
    run().catch((e) => postMessage({ k: "err", m: String(e?.message ?? e) }));
  } else if (m.k === "seek") {
    gen = m.g;
    target = m.t;
  } else if (m.k === "audio") {
    audio = audios[m.i] ?? audio;
  } else if (m.k === "hide") {
    hidden = m.on;
  } else if (m.k === "pos" && m.g === gen) {
    shown = m.shown;
    mediaNow = m.t;
  }
};
