// util.js
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import { spawn } from "node:child_process";

// ---------- HTTP / download ----------
export function getHttpModule(urlStr) {
  const u = new URL(urlStr);
  return u.protocol === "http:" ? http : https;
}

export function downloadFile(fileUrl, dest) {
  return new Promise((resolve, reject) => {
    const go = (url) => {
      const mod = getHttpModule(url);
      const req = mod.get(url, (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          return go(res.headers.location);
        }
        if (res.statusCode !== 200)
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on("finish", () => out.close(resolve));
        out.on("error", reject);
      });
      req.on("error", reject);
      req.setTimeout(60000, () => req.destroy(new Error("Timeout")));
    };
    go(fileUrl);
  });
}

// ---------- Audio ----------
export function ffmpegNormalizeToWav(inPath, outPath) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      inPath,
      "-ar",
      "16000",
      "-ac",
      "1",
      outPath,
    ]);
    let err = "";
    p.stderr?.on("data", (d) => (err += d.toString()));
    p.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`ffmpeg exit ${code}: ${err.trim()}`))
    );
  });
}

export function whisperToText(
  wavPath,
  id,
  { WHISPER_EXE, MODEL_PATH, THREADS }
) {
  return new Promise((resolve, reject) => {
    const outBase = path.join(os.tmpdir(), `wh_${id}_${Date.now()}`);
    const txtPath = `${outBase}.txt`;
    const args = [
      "-m",
      MODEL_PATH,
      "-f",
      wavPath,
      "-l",
      "en",
      "-t",
      String(THREADS),
      "-otxt",
      "-of",
      outBase,
    ];
    const p = spawn(WHISPER_EXE, args);
    let err = "";
    p.stderr?.on("data", (d) => (err += d.toString()));
    p.on("error", (e) => reject(e));
    p.on("close", (code) => {
      if (code !== 0)
        return reject(new Error(`whisper exit ${code}\nstderr:\n${err}`));
      let txt = "";
      try {
        txt = fs.readFileSync(txtPath, "utf8");
      } catch {}
      try {
        fs.unlinkSync(txtPath);
      } catch {}
      resolve(txt);
    });
  });
}

// ---------- Helpers ----------
export function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k] != null) return obj[k];
  return undefined;
}

export function preferWavUrl(call) {
  const raw = [];
  const props = ["audio_url", "download_url", "media_url", "url", "audio"];
  for (const p of props) {
    const val = call?.[p];
    if (!val) continue;
    if (Array.isArray(val)) {
      for (const v of val) raw.push(typeof v === "string" ? v : v?.url);
    } else {
      raw.push(typeof val === "string" ? val : val?.url);
    }
  }
  const cleaned = raw.filter(Boolean);
  if (!cleaned.length) return undefined;
  const wav = cleaned.find((u) => {
    try {
      return path.extname(new URL(u).pathname).toLowerCase() === ".wav";
    } catch {
      return false;
    }
  });
  return wav || cleaned[0];
}

// Filter bracket/paren-only “non-speech” markers
export function isFilteredTranscript(txt) {
  if (!txt) return true;
  const s = txt.trim();
  if (!s) return true;
  const m = s.match(/^\s*[\(\[]\s*([A-Za-z _-]+)\s*[\)\]]\s*$/);
  if (!m) return false;
  const token = m[1]
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  const blocked = new Set([
    "inaudible",
    "blank audio",
    "radio",
    "beep",
    "tone",
    "ringing",
    "music",
    "gentle music",
    "silence",
    "static",
    "open mic",
    "unintelligible",
    "unknown",
    "(fart)",
  ]);
  if (blocked.has(token)) return true;
  if (
    /(music|beep|tone|radio|silence|static|inaudible|unintelligible)/.test(
      token
    )
  )
    return true;
  return false;
}
