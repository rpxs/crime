// organizer.js — one-shot local organizer
// Scans public/audio for .wav files, transcribes each with Whisper,
// computes sentiment, and writes/updates a JSON index.
// Skips files already present in the JSON.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { whisperToText, isFilteredTranscript } from "./util.js";
import { sentiment01 } from "./nlp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUDIO_DIR = path.resolve(__dirname, "public/audio");
const OUT_JSON = path.resolve(__dirname, "public/audio/transcripts.json");

const WHISPER_EXE = path.resolve(
  __dirname,
  "tools/whisper/build/bin/Release/whisper-cli.exe"
);
const MODEL_PATH = path.resolve(
  __dirname,
  "tools/whisper/models/ggml-medium.en.bin"
);
const THREADS = Math.max(1, os.cpus().length - 2);

function ensurePrereqs() {
  if (!fs.existsSync(AUDIO_DIR)) {
    throw new Error(`Audio directory not found: ${AUDIO_DIR}`);
  }
  if (!fs.existsSync(WHISPER_EXE)) {
    throw new Error(`whisper-cli.exe not found: ${WHISPER_EXE}`);
  }
  if (!fs.existsSync(MODEL_PATH)) {
    throw new Error(`Whisper model not found: ${MODEL_PATH}`);
  }
}

function readJsonSafe(p) {
  try {
    const t = fs.readFileSync(p, "utf8");
    return JSON.parse(t);
  } catch {
    return [];
  }
}

function writeJsonPretty(p, obj) {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

function listWavs(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".wav"))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function toIsoAndTs(filePath) {
  try {
    const st = fs.statSync(filePath);
    const tsSec = Math.floor((st.mtimeMs || Date.now()) / 1000);
    return { iso: new Date(tsSec * 1000).toISOString(), ts: tsSec };
  } catch {
    const tsSec = Math.floor(Date.now() / 1000);
    return { iso: new Date(tsSec * 1000).toISOString(), ts: tsSec };
  }
}

// Main
(async () => {
  try {
    ensurePrereqs();

    const existing = readJsonSafe(OUT_JSON);
    const byId = new Set(
      existing.map((e) => String(e.id ?? path.basename(String(e.file||e.path||''), path.extname(String(e.file||e.path||'')))))
    );

    const wavs = listWavs(AUDIO_DIR);
    if (!wavs.length) {
      console.log("No .wav files found in", AUDIO_DIR);
      return;
    }

    const out = [...existing];
    let added = 0;

    for (const wavPath of wavs) {
      const id = path.basename(wavPath, path.extname(wavPath));
      if (byId.has(id)) {
        continue; // already done
      }
      const rel = path.relative(__dirname, wavPath).split(path.sep).join("/");
      const webPath = `/audio/${path.basename(wavPath)}`;
      const { iso, ts } = toIsoAndTs(wavPath);

      try {
        console.log(`[TRANSCRIBE] ${id} …`);
        const txtRaw = await whisperToText(wavPath, id, {
          WHISPER_EXE,
          MODEL_PATH,
          THREADS,
        });
        const transcript = (txtRaw || "").replace(/\s+/g, " ").trim();
        if (isFilteredTranscript(transcript)) {
          console.log(`  → filtered/empty transcript; skipping save`);
          continue;
        }
        const sentiment = (await sentiment01(transcript)) ?? 0.5;

        out.push({
          id,
          file: webPath,
          iso,
          ts,
          transcript,
          sentiment,
        });
        byId.add(id);
        added++;
        if (added % 5 === 0) writeJsonPretty(OUT_JSON, out);
        console.log(`  → ok sentiment=${sentiment.toFixed(2)} file=${webPath}`);
      } catch (e) {
        console.warn(`  → failed: ${e.message.split("\n")[0]}`);
      }
    }

    writeJsonPretty(OUT_JSON, out);
    console.log(`Done. Added ${added} new item(s). Total ${out.length}.`);
  } catch (e) {
    console.error("organizer error:", e.message);
    process.exit(1);
  }
})();
