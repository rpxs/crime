// util.js — helpers (gap solver, color, math, offscreen checks)
const EDGE_PAD = 1; // px inside the viewport edge for ASAP entry

export const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

export function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0,
    g = 0,
    b = 0;
  if (0 <= h && h < 60) [r, g, b] = [c, x, 0];
  else if (60 <= h && h < 120) [r, g, b] = [x, c, 0];
  else if (120 <= h && h < 180) [r, g, b] = [0, c, x];
  else if (180 <= h && h < 240) [r, g, b] = [0, x, c];
  else if (240 <= h && h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function redForSentiment(s01) {
  const s = clamp(Number(s01) || 0.5, 0, 1);
  const light = 0.8 - (0.8 - 0.35) * s; // 0→light, 1→dark
  return hslToRgb(0, 1, light).map((v) => Math.round(v));
}

export const lerp = (a, b, t) => a + (b - a) * t;

/**
 * Insert a reserved width slot offscreen so it enters ASAP without overlap.
 * dir -1: moving LEFT (spawn on RIGHT). dir +1: moving RIGHT (spawn on LEFT).
 */
export function computeInsertionX(items, dir, slotW, width, GAP) {
  const sorted = [...items].sort((a, b) => a.x - b.x);

  if (dir === -1) {
    // Moving LEFT: spawn fully off the RIGHT edge, then move in.
    const needed = width + EDGE_PAD;
    let best = null;

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i],
        b = sorted[i + 1];
      const start = Math.max(a.x + a.slotW + GAP, needed);
      const end = b.x - GAP - slotW; // last safe x
      if (start <= end) {
        // choose the smallest x that satisfies constraints (closest to the edge)
        best = best === null ? start : Math.min(best, start);
      }
    }

    if (sorted.length) {
      // After the last item’s tail
      const tailStart = Math.max(
        sorted[sorted.length - 1].x + sorted[sorted.length - 1].slotW + GAP,
        needed
      );
      best = best === null ? tailStart : Math.min(best, tailStart);
    } else {
      // Empty lane → right at the edge
      best = needed;
    }
    return best;
  } else {
    // Moving RIGHT: spawn fully off the LEFT edge, then move in.
    const needed = -slotW - EDGE_PAD;
    let best = null;

    if (sorted.length) {
      // Gap before first
      const first = sorted[0];
      const gapEnd = first.x - GAP;
      const x = Math.min(gapEnd - slotW, needed);
      if (x + slotW <= gapEnd) best = x;
    } else {
      best = needed;
    }

    // Gaps between items
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i],
        b = sorted[i + 1];
      const gapStart = a.x + a.slotW + GAP;
      const gapEnd = b.x - GAP;
      // pick the largest x that is close to the edge but still in the gap
      const candidate = Math.min(gapEnd - slotW, needed);
      if (candidate >= gapStart) {
        best = best === null ? candidate : Math.max(best, candidate);
      }
    }
    return best;
  }
}

export function fallbackInsertionX(items, dir, slotW, width, GAP) {
  if (dir === -1) {
    // Prefer fully off the right edge (or behind the tail)
    if (!items.length) return width + EDGE_PAD;
    const rightmost = Math.max(...items.map((e) => e.x + e.slotW));
    return Math.max(width + EDGE_PAD, rightmost + GAP);
  } else {
    // Prefer fully off the left edge, otherwise before the head
    if (!items.length) return -slotW - EDGE_PAD;
    const leftmost = Math.min(...items.map((e) => e.x));
    return Math.min(-slotW - EDGE_PAD, leftmost - slotW - GAP);
  }
}

/** Visible inside viewport? */
export function isVisible(item, width) {
  return !(item.x + item.slotW <= 0 || item.x >= width);
}
