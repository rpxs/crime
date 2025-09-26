// marquee.js — lanes, items, p5 lifecycle, pruning & priority splice
// CHANGE: start message audio only when item becomes visible (touches the screen)

import {
  clamp,
  lerp,
  redForSentiment,
  computeInsertionX,
  fallbackInsertionX,
  isVisible,
} from "./util.js";
import {
  getAudioContext,
  startAudio,
  playMessage,
  setMsgVol,
  setBgVol,
} from "./audio.js";

// ---- Config defaults (can be overridden by initMarquee) ----
const CFG = {
  ROWS: 20,
  POLL_MS: 5000,
  BASE_SPEED: 180,
  SPEED_JITTER: 0.08,
  GAP: 40,
  TYPE_MIN: 8,
  TYPE_MAX: 22,
  TEXT_MULT: 0.45,
  MAX_ITEMS: 200, // hard cap
};

let lanes = [];
let seen = new Set();
let lastSince = 0;
let rr = 0; // round-robin lane
let seq = 1; // insertion sequence for "oldest"
let canvasW = 0;

// add near top
let HNT_FONT = null;

// make sure this is defined before setup()
window.preload = function () {
  HNT_FONT = loadFont("fonts/hnt75.otf"); // served from /public/fonts/hnt.ttf
};

class Item {
  constructor({ id, text, iso, sentiment, dir, avgChar, audioUrl }) {
    this.id = id;
    this.full = `${text || ""}`;
    this.dir = dir; // +1 right, -1 left
    this.sentiment = clamp(sentiment ?? 0.5, 0, 1);

    // typing removed: always render full text
    this.typed = this.full.length;

    // layout
    this.x = 0;
    this.slotW = Math.max(1, avgChar * Math.max(3, this.full.length)); // reserved width

    // colors
    const [r, g, b] = redForSentiment(this.sentiment);
    this.tr = r;
    this.tg = g;
    this.tb = b;
    this.playing = false;
    this.fadeT = 0;
    this.fadeDur = 4; // seconds
    this.playEndAt = 0;

    // audio
    this.audioUrl = audioUrl || null;
    this.audioHandle = null;
    this.startedAudio = false; // <- will become true when we start on visibility
    this._wasVisible = false; // track visibility edge

    // bookkeeping
    this.seq = seq++; // insertion order
    this.addedAt = performance.now();
  }

  currentRGB(now) {
    if (this.playing) return [255, 255, 255];
    if (this.fadeT < 1 && this.playEndAt > 0) {
      const t = clamp((now - this.playEndAt) / this.fadeDur, 0, 1);
      this.fadeT = t;
      return [
        Math.round(lerp(255, this.tr, t)),
        Math.round(lerp(255, this.tg, t)),
        Math.round(lerp(255, this.tb, t)),
      ];
    }
    return [this.tr, this.tg, this.tb];
  }
}

class Lane {
  constructor(i, totalH) {
    this.i = i;
    this.dir = i % 2 === 0 ? +1 : -1; // even → right, odd → left
    this.speed =
      CFG.BASE_SPEED * (1 + (Math.random() * 2 - 1) * CFG.SPEED_JITTER);
    this.h = totalH / CFG.ROWS;
    this.y0 = this.h * i;
    this.items = [];
    this.avgChar = 10;
  }
  setFontMetrics() {
    push();
    textSize(this.h * CFG.TEXT_MULT);
    textFont(HNT_FONT || "monospace");
    const w = textWidth("MMMMMMMMMM") / 10.0;
    pop();
    this.avgChar = Math.max(5, w || 9);
  }
  // typing speed calc no longer used (typewriter removed)
  msPerCharFor(len) {
    return CFG.TYPE_MIN; // placeholder, unused
  }
  rightmostEdge(exclude = null) {
    let r = 0;
    for (const e of this.items) {
      if (e === exclude) continue;
      r = Math.max(r, e.x + e.slotW);
    }
    return r;
  }
  leftmostEdge(exclude = null) {
    let l = width;
    for (const e of this.items) {
      if (e === exclude) continue;
      l = Math.min(l, e.x);
    }
    return l;
  }
  async spawnItem(it) {
    const vw = width;

    // priority splice for now-playing (has audioUrl); otherwise fallback
    let x = null;
    if (it.audioUrl) {
      x = computeInsertionX(this.items, this.dir, it.slotW, vw, CFG.GAP);
    }
    if (x === null || x === undefined) {
      x = fallbackInsertionX(this.items, this.dir, it.slotW, vw, CFG.GAP);
    }
    it.x = x;

    // PRUNE before pushing if we are already at cap
    pruneIfNeeded();

    this.items.push(it);

    // NOTE: audio no longer starts here — it starts on first visibility inside step()
  }
  wrapIfPassed(it) {
    if (this.dir === -1 && it.x + it.slotW < -CFG.GAP) {
      it.x = Math.max(width + CFG.GAP, this.rightmostEdge(it) + CFG.GAP);
      it._wasVisible = false; // it left screen; allow visibility trigger again next lap
    } else if (this.dir === +1 && it.x > width + CFG.GAP) {
      it.x = Math.min(
        -it.slotW - CFG.GAP,
        this.leftmostEdge(it) - it.slotW - CFG.GAP
      );
      it._wasVisible = false;
    }
  }
  async maybeStartAudioOnVisibility(it) {
    if (!it.audioUrl || it.startedAudio) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    // Trigger when the item first touches the viewport
    const nowVisible = isVisible(it, width);
    if (nowVisible && !it._wasVisible) {
      it.startedAudio = true;
      it.playing = true;
      const handle = await playMessage(location.origin + it.audioUrl);
      it.audioHandle = handle;
      if (handle && handle.src) {
        handle.src.onended = () => {
          it.playing = false;
          it.playEndAt = performance.now() / 1000;
        };
      } else {
        it.playing = false;
        it.playEndAt = performance.now() / 1000;
      }
    }
    it._wasVisible = nowVisible;
  }
  async step(dt, nowSec) {
    const sp = this.speed * this.dir;
    for (const it of this.items) {
      // typewriter removed; text is always fully shown
      it.x += sp * dt;

      // start audio only when it first becomes visible
      await this.maybeStartAudioOnVisibility(it);

      // wrap (no deletion)
      this.wrapIfPassed(it);

      // advance fade color timing
      it.currentRGB(nowSec);
    }
  }
  draw(nowSec) {
    // stroke(255, 18);
    // line(0, this.y0, width, this.y0);
    push();
    translate(0, this.y0);
    textSize(this.h * CFG.TEXT_MULT);
    textFont(HNT_FONT || "monospace");
    noStroke();
    for (const it of this.items) {
      const [r, g, b] = it.currentRGB(nowSec);
      fill(r, g, b);
      const ty = this.h * 0.7;
      text(it.full, it.x, ty);
    }
    pop();
  }
}

function totalItems() {
  return lanes.reduce((n, l) => n + l.items.length, 0);
}

function oldestOffscreenCandidate() {
  // Find oldest (min seq) item that is offscreen in any lane
  let oldest = null,
    oldestLane = null;
  for (const ln of lanes) {
    for (const it of ln.items) {
      if (!isVisible(it, canvasW)) {
        if (!oldest || it.seq < oldest.seq) {
          oldest = it;
          oldestLane = ln;
        }
      }
    }
  }
  return oldest ? { item: oldest, lane: oldestLane } : null;
}

function absoluteOldest() {
  // if none offscreen, remove the absolute oldest for safety
  let oldest = null,
    oldestLane = null;
  for (const ln of lanes) {
    for (const it of ln.items) {
      if (!oldest || it.seq < oldest.seq) {
        oldest = it;
        oldestLane = ln;
      }
    }
  }
  return oldest ? { item: oldest, lane: oldestLane } : null;
}

function pruneIfNeeded() {
  let count = totalItems();
  if (count < CFG.MAX_ITEMS) return;
  const cand = oldestOffscreenCandidate() || absoluteOldest();
  if (cand) {
    const { item, lane } = cand;
    const idx = lane.items.indexOf(item);
    if (idx >= 0) lane.items.splice(idx, 1);
  }
}

// ---- Public API ----
export function initMarquee(userCfg = {}) {
  Object.assign(CFG, userCfg || {});
  window.setup = function () {
    createCanvas(window.innerWidth, window.innerHeight);
    frameRate(60);
    canvasW = width;
    lanes = [];
    seen.clear();
    rr = 0;
    seq = 1;

    for (let i = 0; i < CFG.ROWS; i++) {
      const ln = new Lane(i, height);
      lanes.push(ln);
    }
    lanes.forEach((l) => l.setFontMetrics());
  };
  window.windowResized = function () {
    resizeCanvas(window.innerWidth, window.innerHeight);
    canvasW = width;
    lanes.forEach((l) => l.setFontMetrics());
  };
  window.draw = function () {
    background(0);
    const dt = deltaTime / 1000;
    const nowSec = performance.now() / 1000;
    for (const ln of lanes) {
      ln.step(dt, nowSec);
      ln.draw(nowSec);
    }
  };

  function nextLane() {
    const ln = lanes[rr];
    rr = (rr + 1) % CFG.ROWS;
    return ln;
  }

  async function handleNew(items) {
    items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const it of items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);

      const ln = nextLane();
      const iso = it.iso || new Date((it.ts || 0) * 1000).toISOString();
      const node = new Item({
        id: it.id,
        text: it.text || "",
        iso,
        sentiment: it.sentiment ?? 0.5,
        dir: ln.dir,
        avgChar: ln.avgChar,
        audioUrl: it.audioUrl || null,
      });
      await ln.spawnItem(node); // pruning is handled inside
    }
  }

  function setTextMult(val) {
    CFG.TEXT_MULT = Number(val) || CFG.TEXT_MULT;
    lanes.forEach((l) => l.setFontMetrics());
  }

  function getCounts() {
    return { items: totalItems(), rows: CFG.ROWS };
  }

  return { handleNew, setTextMult, getCounts };
}
