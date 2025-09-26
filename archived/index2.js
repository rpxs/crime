// index.js
// npm i dotenv
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const API_BASE = "https://api.bcfy.io";
const {
  BCFY_KEY_ID,
  BCFY_KEY_SECRET,
  BCFY_APP_ID,
  BCFY_SUB,
  BCFY_UTK,
  BCFY_PLAYLIST_UUID,
} = process.env;
const POLL_MS = Number(process.env.BCFY_POLL_MS || 5000);

for (const [k, v] of Object.entries({
  BCFY_KEY_ID,
  BCFY_KEY_SECRET,
  BCFY_APP_ID,
  BCFY_SUB,
  BCFY_UTK,
  BCFY_PLAYLIST_UUID,
})) {
  if (!v) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }
}

const SUB = Number(BCFY_SUB);
if (!Number.isFinite(SUB)) {
  console.error("BCFY_SUB must be a NUMBER");
  process.exit(1);
}

// --- paths / whisper ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_ROOT = path.resolve(__dirname, "calls");
const IN_DIR = path.join(OUT_ROOT, "in");
const OUT_DIR = path.join(OUT_ROOT, "out");
fs.mkdirSync(IN_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const WHISPER_EXE = path.resolve(
  __dirname,
  "tools/whisper/build/bin/Release/whisper-cli.exe"
);
const MODEL_PATH = path.resolve(
  __dirname,
  "tools/whisper/models/ggml-medium.en.bin"
);
const THREADS = Math.max(1, os.cpus().length - 2);

if (!fs.existsSync(WHISPER_EXE)) {
  console.error("❌ whisper-cli.exe not found:", WHISPER_EXE);
  process.exit(1);
}
if (!fs.existsSync(MODEL_PATH)) {
  console.error("❌ whisper model not found:", MODEL_PATH);
  process.exit(1);
}

// --- utils ---
const b64url = (buf) =>
  Buffer.from(buf)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

function makeJWT({ iss, kid, secret, sub, utk, ttl = 300 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", kid: kid };
  const payload = { iss, iat: now, exp: now + ttl, sub, utk };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = b64url(
    crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest()
  );
  return `${h}.${p}.${sig}`;
}

async function request(path, jwt, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/json",
      ...headers,
    },
    body,
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(`HTTP ${res.status} ${res.statusText} ${path}\n${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function postJSON(path, jwt, obj) {
  return request(path, jwt, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj || {}),
  });
}

function getHttpModule(urlStr) {
  const u = new URL(urlStr);
  return u.protocol === "http:" ? http : https;
}

function downloadFile(fileUrl, dest) {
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
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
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

function ffmpegNormalizeToWav(inPath, outPath) {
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

function whisperTranscribe(wavPath, outBase) {
  return new Promise((resolve, reject) => {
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
      "-osrt",
      "-ovtt",
      "-oj",
      "-of",
      outBase,
    ];
    const p = spawn(WHISPER_EXE, args);
    let err = "";
    p.stderr?.on("data", (d) => (err += d.toString()));
    p.on("error", (e) => reject(e));
    p.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`whisper exit ${code}\nstderr:\n${err}`))
    );
  });
}

function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k] != null) return obj[k];
  return undefined;
}

const processed = new Set();

(async () => {
  try {
    // 1) Prove user auth (MUST be POST per docs) — using your same JWT w/ UTK
    let jwt = makeJWT({
      iss: BCFY_APP_ID,
      kid: BCFY_KEY_ID,
      secret: BCFY_KEY_SECRET,
      sub: SUB,
      utk: BCFY_UTK,
      ttl: 120,
    });
    const me = await postJSON("/common/v1/user", jwt, {}); // POST, empty JSON body
    console.log("✅ /common/v1/user OK:", me?.user ? "user ok" : "ok");

    // 2) Poll Live Calls and transcribe
    let pos = Math.floor(Date.now() / 1000) - 5; // start a few seconds back
    console.log(
      `Polling /calls/v1/live for playlist_uuid=${BCFY_PLAYLIST_UUID} every ${POLL_MS}ms…`
    );

    for (;;) {
      jwt = makeJWT({
        iss: BCFY_APP_ID,
        kid: BCFY_KEY_ID,
        secret: BCFY_KEY_SECRET,
        sub: SUB,
        utk: BCFY_UTK,
        ttl: 120,
      });

      const qs = new URLSearchParams({
        playlist_uuid: BCFY_PLAYLIST_UUID,
        pos: String(pos), // (or init=1 if you want their “last 25” on first pass)
      });

      let data;
      try {
        data = await request(`/calls/v1/live/?${qs.toString()}`, jwt);
      } catch (e) {
        console.error("[poll error]", e.message.split("\n")[0]);
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }

      const calls = Array.isArray(data?.calls) ? data.calls : [];
      if (!calls.length) {
        console.log("…no new calls");
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }

      // oldest -> newest
      calls.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      for (const c of calls) {
        const id = String(
          pick(c, ["id", "callId", "call_id", "uuid", "gid", "rid", "cid"]) ??
            c.ts ??
            crypto.createHash("md5").update(JSON.stringify(c)).digest("hex")
        );

        const ts = Number(c.ts || c.start_time || c.timestamp || 0);
        const audioUrl =
          pick(c, ["audio_url", "download_url", "media_url", "url", "audio"]) ||
          (Array.isArray(c.audio) && (c.audio[0]?.url || c.audio[0]));

        const when = ts ? new Date(ts * 1000).toISOString() : "unknown";

        console.log(
          `[CALL] ${when} tg=${c.groupId ?? "?"} dur=${c.duration ?? "?"}s ${
            c.tags || c.label || ""
          }${audioUrl ? ` | audio=${audioUrl}` : ""}`
        );

        if (typeof c.ts === "number") pos = Math.max(pos, c.ts);
        if (!audioUrl) continue;
        if (processed.has(id)) continue;

        // download -> wav -> whisper
        const rawPath = path.join(IN_DIR, `${id}.raw`);
        const wavPath = path.join(IN_DIR, `${id}.wav`);
        const outBase = path.join(OUT_DIR, id);

        try {
          await downloadFile(audioUrl, rawPath);
          await ffmpegNormalizeToWav(rawPath, wavPath);
          await whisperTranscribe(wavPath, outBase);
          fs.unlink(rawPath, () => {});
          // fs.unlink(wavPath, () => {}); // uncomment to delete wavs

          processed.add(id);
          console.log(`✓ transcribed ${id} -> ${outBase}.{txt,srt,vtt,json}`);
        } catch (e) {
          console.warn(`call failed ${id}: ${e.message.split("\n")[0]}`);
        }
      }

      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } catch (e) {
    console.error("❌", e.message);
    console.error(
      "Check: POST /common/v1/user (JWT has iss/kid/iat/exp + numeric sub + string utk), and playlist_uuid + pos."
    );
    process.exit(1);
  }
})();
