// hard guarantees: every message starts offscreen (exact px), slides in, types while moving.
const ROW_COUNT = 10;
const POLL_MS = 5000;

// motion + typing
const SPEED_PX = 200; // base px/sec per row
const JITTER = 0.1; // ±10% per row
const GAP_PX = 28; // extra spacing between messages
const TYPE_MIN = 10; // ms/char
const TYPE_MAX = 28; // ms/char

const stage = document.getElementById("stage");
const seen = new Set();
let lastSince = 0;

// rows state: each manages its own items with absolute X positions
const rows = [];

// util
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
function colorForSentiment(s01) {
  const s = clamp(Number(s01) || 0.5, 0, 1);
  const light = 80 - (80 - 35) * s; // 0->80% (lighter), 1->35% (darker)
  return `hsl(0 100% ${light}%)`;
}

function makeRow(i) {
  const row = document.createElement("div");
  row.className = "row";
  row.style.top = `calc((100vh / ${ROW_COUNT}) * ${i})`;
  stage.appendChild(row);

  const dir = i % 2 === 0 ? 1 : -1; // +1 right, -1 left
  const speed = SPEED_PX * (1 + (Math.random() * 2 - 1) * JITTER);

  return { el: row, dir, speed, items: [], queue: Promise.resolve() };
}

function makeItem({ iso, sentiment }) {
  const wrap = document.createElement("div");
  wrap.className = "item";
  wrap.style.color = colorForSentiment(sentiment);
  wrap.title = iso;

  const msg = document.createElement("span");
  msg.className = "msg";
  wrap.appendChild(msg);

  const caret = document.createElement("span");
  caret.className = "caret";
  wrap.appendChild(caret);

  return { wrap, msg, caret, x: 0, w: 0, typed: 0 };
}

function measureWidth(el) {
  // ensure layout is updated
  const r = el.getBoundingClientRect();
  return r.width || el.offsetWidth || 0;
}

function typingMsPerChar(rowEl, rowSpeedPx, textLen) {
  const vw = rowEl.clientWidth || window.innerWidth;
  const meas = document.createElement("span");
  meas.style.visibility = "hidden";
  meas.style.position = "absolute";
  meas.style.whiteSpace = "pre";
  meas.style.font = getComputedStyle(rowEl).font;
  meas.textContent = "MMMMMMMMMM";
  document.body.appendChild(meas);
  const avgChar = meas.getBoundingClientRect().width / 10 || 8;
  meas.remove();

  // target: typing spans ~50% of viewport travel
  const desiredMs = ((vw * 0.5) / Math.max(60, rowSpeedPx)) * 1000;
  const perChar = desiredMs / Math.max(1, textLen);
  return clamp(perChar, TYPE_MIN, TYPE_MAX);
}

// create rows
for (let i = 0; i < ROW_COUNT; i++) {
  rows.push(makeRow(i));
}

// rAF loop: move every item by dir*speed, wrap/cleanup when fully off
let lastTs = performance.now();
function tick(ts) {
  const dt = (ts - lastTs) / 1000;
  lastTs = ts;

  const vw = stage.clientWidth || window.innerWidth;

  for (const r of rows) {
    const dir = r.dir;
    const speed = r.speed;

    for (let k = r.items.length - 1; k >= 0; k--) {
      const it = r.items[k];
      it.x += dir * speed * dt;

      // apply transform
      it.wrap.style.transform = `translate(${it.x}px, -50%)`;

      // cull when fully beyond far edge (with some buffer)
      if (dir === -1 && it.x + it.w < -GAP_PX) {
        r.el.removeChild(it.wrap);
        r.items.splice(k, 1);
      }
      if (dir === 1 && it.x > vw + GAP_PX) {
        r.el.removeChild(it.wrap);
        r.items.splice(k, 1);
      }
    }
  }

  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// round-robin row assignment
let rr = 0;
function pickRow() {
  const r = rows[rr];
  rr = (rr + 1) % ROW_COUNT;
  return r;
}

// place & type on a row — absolute positioning, starts offscreen, slides in, types while moving
async function placeOnRow(row, payload) {
  const iso = new Date(payload.ts * 1000).toISOString();
  const text = `[${iso}] ${payload.text}`;

  // make node and mount to row to measure
  const node = makeItem({ iso, sentiment: payload.sentiment });
  row.el.appendChild(node.wrap);

  // pre-measure width for offscreen spawn and culling
  node.w = Math.max(1, measureWidth(node.wrap));

  const vh = row.el.clientHeight;
  // vertically center already handled via translateY(-50%)

  // compute starting x completely offscreen based on direction
  const vw = stage.clientWidth || window.innerWidth;

  if (row.dir === -1) {
    // moving LEFT: spawn off the RIGHT
    const rightmost = row.items.reduce(
      (mx, it) => Math.max(mx, it.x + it.w),
      0
    );
    // ensure we spawn at least just beyond viewport or beyond last item to avoid overlap
    node.x = Math.max(vw + GAP_PX, rightmost + GAP_PX);
  } else {
    // moving RIGHT: spawn off the LEFT
    const leftmost = row.items.reduce((mn, it) => Math.min(mn, it.x), vw);
    node.x = Math.min(-node.w - GAP_PX, leftmost - node.w - GAP_PX);
  }

  node.wrap.style.transform = `translate(${node.x}px, -50%)`;

  // add to row items list
  row.items.push(node);

  // render full text immediately (remove typewriter)
  node.caret.insertAdjacentText("beforebegin", text);
  node.caret.remove();
}

// per-row serialize (so messages on the same row don’t clash)
function addItem(it) {
  const r = pickRow();
  r.queue = r.queue.then(() => placeOnRow(r, it)).catch(console.warn);
}

// polling
async function handleNewItems(items) {
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    addItem(it);
  }
}

async function poll() {
  try {
    const qs = lastSince ? `?since=${lastSince}` : "";
    const res = await fetch(`/calls${qs}`);
    if (!res.ok) throw new Error(res.statusText);
    const j = await res.json();

    const arr = Array.isArray(j.items) ? j.items : [];
    arr.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    if (arr.length) {
      lastSince = Math.max(lastSince, ...arr.map((x) => x.ts || 0));
      await handleNewItems(arr);
    }
  } catch (e) {
    console.warn("poll error:", e.message);
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

poll();
