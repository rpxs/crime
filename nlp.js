// nlp.js
import { pipeline, env } from "@xenova/transformers";

// Optional: persist models to disk (faster cold starts)
// env.localModelPath = "./models";
// env.allowRemoteModels = true;

/**
 * We use a 3-class sentiment model so "neutral" isn’t forced
 * into positive/negative. Then we map to 0..1 "negativity".
 */
const MODEL = "Xenova/twitter-roberta-base-sentiment-latest"; // labels: negative/neutral/positive

let _pipe;
/** Lazy init once */
async function getPipe() {
  if (!_pipe) {
    _pipe = await pipeline("sentiment-analysis", MODEL);
  }
  return _pipe;
}

/** Quick domain heuristics for radio chatter (apply before/after model) */
function quickHeuristicOrNull(text) {
  if (!text?.trim()) return 0.5;

  const s = text.toLowerCase();
  const tokens = s.split(/\s+/).filter(Boolean);

  const veryNeg = [
    "shots fired",
    "officer down",
    "man with a gun",
    "stabbing",
    "pursuit",
    "active shooter",
    "fatal",
    "hostage",
    "mayday",
    "suicidal",
    "armed",
  ];
  for (const k of veryNeg) if (s.includes(k)) return 0.9; // strong floor

  const mildPos = [
    "copy",
    "received",
    "receive",
    "roger",
    "10-4",
    "thanks",
    "thank you",
    "appreciate",
    "clear",
    "all clear",
    "en route",
    "arrived",
  ];
  for (const k of mildPos) if (s.includes(k)) return 0.1;

  // Numbers / terse codes like "23.59", "10-23"
  const mostlyNumeric =
    tokens.length <= 3 &&
    tokens.every((t) => /^(?:\d+|\d+\.\d+|10-\d+|[.,:-])$/.test(t));
  if (mostlyNumeric) return 0.2;

  // No strong hint → let the model decide
  return null;
}

function applyDomainBoost(score, text) {
  const s = text.toLowerCase();

  // If urgent keywords appear, gently push up (without obliterating model)
  const urgents = [
    "gun",
    "weapon",
    "shots",
    "stabbing",
    "pursuit",
    "mayday",
    "overdose",
    "fire",
    "rescue",
    "assault",
    "robbery",
  ];
  if (urgents.some((k) => s.includes(k)))
    score = Math.max(score, Math.min(1, score + 0.15));

  // Routine closers pull down slightly
  const routine = [
    "thank",
    "thanks",
    "appreciate",
    "copy",
    "received",
    "receive",
    "roger",
    "all clear",
    "clear",
  ];
  if (routine.some((k) => s.includes(k))) score = Math.max(0, score - 0.1);

  return Math.max(0, Math.min(1, score));
}

/**
 * sentiment01(text) -> number in [0,1]
 * 0 = positive/benign, 1 = negative/urgent.
 * Returns null for blank text (so caller can default to 0.5 or skip).
 */
export async function sentiment01(text) {
  if (!text || !text.trim()) return null;

  // Fast path: domain heuristic for very obvious/terse lines
  const h = quickHeuristicOrNull(text);
  if (h !== null) return h;

  const clf = await getPipe();
  // Ask for all classes so we can mix neutral explicitly
  const result = await clf(text, { topk: 3 }); // [{label, score}, ...]
  const scores = Object.fromEntries(
    result.map((r) => [String(r.label).toLowerCase(), Number(r.score)])
  );
  const neg = scores.negative ?? 0;
  const neu = scores.neutral ?? 0;
  const pos = scores.positive ?? 0;

  // Map to 0..1 "negativity". Neutral contributes mildly.
  let negativity = neg + 0.35 * neu;
  // If the model oddly says 100% positive but we had no heuristic, keep it low but not hard-zero
  if (pos > 0.9 && negativity < 0.05) negativity = 0.05;

  negativity = applyDomainBoost(Math.max(0, Math.min(1, negativity)), text);
  return negativity;
}
