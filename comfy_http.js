// comfy_http.js
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const COMFY_HOST = process.env.COMFY_HOST || "127.0.0.1";
const COMFY_PORT = Number(process.env.COMFY_PORT || 8188);
const COMFY_BASE = `http://${COMFY_HOST}:${COMFY_PORT}`;

// MODE:
//  - "sd15" (fast) -> SD 1.5 pipeline (recommended on DirectML / low VRAM)
//  - "sdxl"       -> SDXL pipeline (slower)
const MODE = (process.env.COMFY_MODE || "sd15").toLowerCase();

// Must match a file under ComfyUI/models/checkpoints/
// Examples:
//  - SD15 turbo or LCM base: "sd_turbo_1.0_fp16.safetensors" or "v1-5-pruned-emaonly.safetensors"
//  - SDXL turbo/lightning:   "sd_xl_turbo_1.0_fp16.safetensors"
const CKPT =
  process.env.COMFY_CHECKPOINT ||
  (MODE === "sdxl"
    ? "sd_xl_turbo_1.0_fp16.safetensors"
    : "sd_turbo_1.0_fp16.safetensors");

// Where we save fetched images for the frontend
const IMAGE_DIR = path.resolve("./public/images");
fs.mkdirSync(IMAGE_DIR, { recursive: true });

// ---------- Workflows ----------
function buildWorkflowSD15({
  prompt,
  negative = "worst quality, lowres, text, watermark, logo",
  width = 512,
  height = 512,
  batch = 2, // keep small on low VRAM
  seed = Math.floor(Math.random() * 1e9),
  steps = 1,
  cfg = 1.0,
  sampler = "lcm",
  scheduler = "sgm_uniform",
  ckpt = CKPT,
}) {
  return {
    3: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
    5: {
      class_type: "CLIPTextEncode",
      inputs: { text: prompt, clip: ["3", 1] },
    },
    6: {
      class_type: "CLIPTextEncode",
      inputs: { text: negative, clip: ["3", 1] },
    },
    7: {
      class_type: "EmptyLatentImage",
      inputs: { width: width, height: height, batch_size: batch },
    },
    8: {
      class_type: "KSampler",
      inputs: {
        seed: seed,
        steps: steps,
        cfg: cfg,
        sampler_name: sampler,
        scheduler: scheduler,
        denoise: 1.0,
        model: ["3", 0],
        positive: ["5", 0],
        negative: ["6", 0],
        latent_image: ["7", 0],
      },
    },
    9: {
      class_type: "VAEDecode",
      inputs: { samples: ["8", 0], vae: ["3", 2] },
    },
    10: {
      class_type: "SaveImage",
      inputs: { images: ["9", 0], filename_prefix: "rtart" },
    },
  };
}

function buildWorkflowSDXL({
  prompt,
  negative = "worst quality, lowres, text, watermark, logo",
  width = 768,
  height = 512,
  batch = 2,
  seed = Math.floor(Math.random() * 1e9),
  steps = 2,
  cfg = 1.5,
  sampler = "lcm",
  scheduler = "sgm_uniform",
  ckpt = CKPT,
}) {
  return {
    3: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
    5: {
      class_type: "CLIPTextEncodeSDXL",
      inputs: {
        text_g: prompt,
        text_l: "",
        clip: ["3", 1],
        width: width,
        height: height,
        target_width: width,
        target_height: height,
        crop_w: 0,
        crop_h: 0,
      },
    },
    6: {
      class_type: "CLIPTextEncodeSDXL",
      inputs: {
        text_g: negative,
        text_l: "",
        clip: ["3", 1],
        width: width,
        height: height,
        target_width: width,
        target_height: height,
        crop_w: 0,
        crop_h: 0,
      },
    },
    7: {
      class_type: "EmptyLatentImage",
      inputs: { width: width, height: height, batch_size: batch },
    },
    8: {
      class_type: "KSampler",
      inputs: {
        seed: seed,
        steps: steps,
        cfg: cfg,
        sampler_name: sampler,
        scheduler: scheduler,
        denoise: 1.0,
        model: ["3", 0],
        positive: ["5", 0],
        negative: ["6", 0],
        latent_image: ["7", 0],
      },
    },
    9: {
      class_type: "VAEDecode",
      inputs: { samples: ["8", 0], vae: ["3", 2] },
    },
    10: {
      class_type: "SaveImage",
      inputs: { images: ["9", 0], filename_prefix: "rtart" },
    },
  };
}

// ---------- HTTP helpers ----------
async function postPrompt(graph) {
  const res = await fetch(`${COMFY_BASE}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: crypto.randomUUID(), prompt: graph }),
  });
  if (!res.ok)
    throw new Error(`/prompt HTTP ${res.status}: ${await res.text()}`);
  const j = await res.json();
  if (!j?.prompt_id) throw new Error("No prompt_id from ComfyUI");
  return j.prompt_id;
}

async function getHistory(promptId) {
  const res = await fetch(`${COMFY_BASE}/history/${promptId}`);
  if (!res.ok) return null;
  const j = await res.json();
  return j?.[promptId] || null;
}

async function waitForImages(
  promptId,
  { timeoutMs = 120000, pollMs = 350 } = {}
) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await getHistory(promptId);
    if (h?.outputs) {
      const all = [];
      for (const nodeId of Object.keys(h.outputs)) {
        const arr = h.outputs[nodeId]?.images || [];
        for (const im of arr) all.push(im);
      }
      if (all.length) return all;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error("ComfyUI generation timeout");
}

async function saveOutputImage(im, { prefix = "rtart" } = {}) {
  const q = new URLSearchParams({
    filename: im.filename,
    subfolder: im.subfolder || "",
    type: im.type || "output",
  });
  const url = `${COMFY_BASE}/view?${q.toString()}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`/view HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  const clean = `${prefix}_${Date.now()}_${im.filename.replace(
    /[^\w.-]+/g,
    "_"
  )}`;
  const filePath = path.join(IMAGE_DIR, clean);
  fs.writeFileSync(filePath, buf);
  return `/images/${clean}`;
}

// ---------- Public API ----------
/**
 * Generate N images for a prompt with small batches to fit low VRAM.
 * - Splits `batchTotal` into chunks of size `COMFY_MAX_BATCH` (default 2).
 * - MODE=sd15 uses a smaller, faster graph.
 * Returns an array of public URLs (may be shorter on failure).
 */
export async function generateImagesForPrompt({
  prompt,
  batchTotal = Number(process.env.COMFY_BATCH_TOTAL || 4),
  maxBatch = Number(process.env.COMFY_MAX_BATCH || 2), // per-run
  width = Number(process.env.COMFY_WIDTH || (MODE === "sdxl" ? 768 : 512)),
  height = Number(process.env.COMFY_HEIGHT || (MODE === "sdxl" ? 512 : 512)),
  steps = Number(process.env.COMFY_STEPS || (MODE === "sdxl" ? 2 : 1)),
  cfg = Number(process.env.COMFY_CFG || (MODE === "sdxl" ? 1.5 : 1.0)),
  sampler = process.env.COMFY_SAMPLER || "lcm",
  scheduler = process.env.COMFY_SCHEDULER || "sgm_uniform",
  negative = process.env.COMFY_NEGATIVE ||
    "worst quality, lowres, text, watermark, logo",
  prefix = "rtart",
} = {}) {
  try {
    if (!prompt?.trim()) return [];

    const urls = [];
    const runs = Math.ceil(batchTotal / maxBatch);

    for (let i = 0; i < runs; i++) {
      const batch = Math.min(maxBatch, batchTotal - urls.length);
      const seed = Math.floor(Math.random() * 1e9);

      const graph =
        MODE === "sdxl"
          ? buildWorkflowSDXL({
              prompt,
              negative,
              width,
              height,
              batch,
              steps,
              cfg,
              sampler,
              scheduler,
              seed,
            })
          : buildWorkflowSD15({
              prompt,
              negative,
              width,
              height,
              batch,
              steps,
              cfg,
              sampler,
              scheduler,
              seed,
            });

      const promptId = await postPrompt(graph);
      const outs = await waitForImages(promptId);
      for (const im of outs.slice(0, batch)) {
        urls.push(await saveOutputImage(im, { prefix }));
      }
    }
    return urls;
  } catch (e) {
    console.warn("[images] generation failed:", e.message);
    return [];
  }
}
