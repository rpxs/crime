// audio.js — background loop, per-message playback with alternating pan

let ctx = null;
let bgGain = null;
let bgNode = null;
let bgBuffer = null;
let panFlip = -1; // alternate L/R

let MSG_VOL = 0.9;
let BG_VOL = 0.35;

export function getAudioContext() {
  return ctx;
}
export function setMsgVol(v) {
  MSG_VOL = Math.max(0, Math.min(1, Number(v) || 0));
}
export function setBgVol(v) {
  BG_VOL = Math.max(0, Math.min(1, Number(v) || 0));
  if (bgGain) bgGain.gain.value = BG_VOL;
}

async function fetchBuffer(url) {
  const res = await fetch(url, { cache: "no-cache" });
  const ab = await res.arrayBuffer();
  return new Promise((resolve, reject) => {
    ctx.decodeAudioData(ab, resolve, reject);
  });
}

export async function startAudio(bgUrl = "/luprm.mp3") {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state !== "running") await ctx.resume();

  if (!bgBuffer) bgBuffer = await fetchBuffer(bgUrl);
  if (!bgGain) {
    bgGain = ctx.createGain();
    bgGain.gain.value = BG_VOL;
    bgGain.connect(ctx.destination);
  }
  if (!bgNode) {
    bgNode = ctx.createBufferSource();
    bgNode.buffer = bgBuffer;
    bgNode.loop = true;
    bgNode.connect(bgGain);
    try {
      bgNode.start();
    } catch {}
  }
}

export async function playMessage(url) {
  try {
    if (!ctx) return null;
    const res = await fetch(url, { cache: "no-cache" });
    const ab = await res.arrayBuffer();
    const buf = await ctx.decodeAudioData(ab);
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const gain = ctx.createGain();
    gain.gain.value = MSG_VOL;

    const panner = new StereoPannerNode(ctx, { pan: 0 });
    panFlip *= -1;
    panner.pan.value = panFlip < 0 ? -1 : +1;

    src.connect(gain).connect(panner).connect(ctx.destination);
    src.start();
    return { src, gain, panner, duration: buf.duration };
  } catch {
    return null;
  }
}
