// main.js
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import express from "express";
import { fileURLToPath } from "node:url";
import {
  downloadFile,
  ffmpegNormalizeToWav,
  preferWavUrl,
  isFilteredTranscript,
  pick,
  whisperToText,
} from "./util.js";
import { sentiment01 } from "./nlp.js";

const API_BASE = "https://api.bcfy.io";
const {
  BCFY_KEY_ID,
  BCFY_KEY_SECRET,
  BCFY_APP_ID,
  BCFY_SUB,
  BCFY_UTK,
  BCFY_PLAYLIST_UUID,
  PORT,
} = process.env;
const POLL_MS = Number(process.env.BCFY_POLL_MS || 5000);
const SERVER_PORT = Number(PORT || 3000);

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

// --- paths / whisper / storage ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUDIO_DIR = path.resolve(__dirname, "public/audio"); // served
const TMP_DIR = path.join(os.tmpdir(), "bcfy_tmp");
fs.mkdirSync(AUDIO_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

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

// --- tiny helpers ---
const b64url = (buf) =>
  Buffer.from(buf)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
function makeJWT({ iss, kid, secret, sub, utk, ttl = 300 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", kid };
  const payload = { iss, iat: now, exp: now + ttl, sub, utk };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = b64url(
    crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest()
  );
  return `${h}.${p}.${sig}`;
}
async function request(
  pathname,
  jwt,
  { method = "GET", headers = {}, body } = {}
) {
  const res = await fetch(`${API_BASE}${pathname}`, {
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
    throw new Error(
      `HTTP ${res.status} ${res.statusText} ${pathname}\n${text}`
    );
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
async function postJSON(pathname, jwt, obj) {
  return request(pathname, jwt, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj || {}),
  });
}

// --- in-memory queue (last 500 items) ---
const MAX_ITEMS = 500;
const items = []; // {id, ts, iso, text, sentiment, groupId, nodeId, audioUrl}
const seen = new Set();
function pushItem(it) {
  if (seen.has(it.id)) return;
  items.push(it);
  seen.add(it.id);
  while (items.length > MAX_ITEMS) {
    const rm = items.shift();
    seen.delete(rm.id);
  }
}

// --- poll + process loop ---
(async () => {
  // auth (unchanged)
  let jwt = makeJWT({
    iss: BCFY_APP_ID,
    kid: BCFY_KEY_ID,
    secret: BCFY_KEY_SECRET,
    sub: SUB,
    utk: BCFY_UTK,
    ttl: 120,
  });
  await postJSON("/common/v1/user", jwt, {});

  let pos = Math.floor(Date.now() / 1000) - 5;
  console.log(
    `Polling /calls/v1/live for playlist_uuid=${BCFY_PLAYLIST_UUID} every ${POLL_MS}ms…`
  );

  for (;;) {
    try {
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
        pos: String(pos),
      });
      const data = await request(`/calls/v1/live/?${qs.toString()}`, jwt);
      const calls = Array.isArray(data?.calls) ? data.calls : [];
      if (!calls.length) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }

      calls.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      for (const c of calls) {
        const id = String(
          ["id", "callId", "call_id", "uuid", "gid", "rid", "cid"]
            .map((k) => c?.[k])
            .find((v) => v != null) ??
            c.ts ??
            crypto.createHash("md5").update(JSON.stringify(c)).digest("hex")
        );

        const ts = Number(c.ts || c.start_time || c.timestamp || 0);
        if (typeof c.ts === "number") pos = Math.max(pos, c.ts);
        if (seen.has(id)) continue;

        const groupId =
          ["groupId", "group_id", "tgid", "tgId", "talkgroup"]
            .map((k) => c?.[k])
            .find((v) => v != null) ?? null;
        const nodeId =
          ["nodeId", "siteId", "site_id", "systemId", "system_id"]
            .map((k) => c?.[k])
            .find((v) => v != null) ?? null;

        const audioUrlSrc = preferWavUrl(c);
        if (!audioUrlSrc) continue;

        // download to temp, normalize to public/audio/<id>.wav
        let dlPath = path.join(TMP_DIR, `bcfy_${id}`);
        try {
          const ext = (() => {
            try {
              return path.extname(new URL(audioUrlSrc).pathname) || ".bin";
            } catch {
              return ".bin";
            }
          })();
          dlPath += ext.toLowerCase();
        } catch {
          dlPath += ".bin";
        }
        const wavPath = path.join(AUDIO_DIR, `${id}.wav`);
        const publicUrl = `/audio/${id}.wav`;

        try {
          await downloadFile(audioUrlSrc, dlPath);
          await ffmpegNormalizeToWav(dlPath, wavPath);

          const txt = await whisperToText(wavPath, id, {
            WHISPER_EXE,
            MODEL_PATH,
            THREADS,
          });
          const oneLine = (txt || "").replace(/\s+/g, " ").trim();

          if (isFilteredTranscript(oneLine)) {
            try {
              fs.unlinkSync(wavPath);
            } catch {}
          } else {
            const sentiment = (await sentiment01(oneLine)) ?? 0.5;
            const iso = ts
              ? new Date(ts * 1000).toISOString()
              : new Date().toISOString();

            pushItem({
              id,
              ts,
              iso,
              text: oneLine,
              sentiment,
              groupId,
              nodeId,
              audioUrl: publicUrl,
            });

            console.log(`[CALL] ${iso} ${oneLine}`);
            console.log(
              `[META] id=${id} node=${nodeId ?? "-"} group=${
                groupId ?? "-"
              } sentiment=${sentiment.toFixed(2)}`
            );
          }
        } catch (e) {
          console.warn(`call failed ${id}: ${e.message.split("\n")[0]}`);
        } finally {
          try {
            fs.unlinkSync(dlPath);
          } catch {}
        }
      }
    } catch (e) {
      console.error("[poll error]", e.message.split("\n")[0]);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
})();

// --- Express server (serve audio + API) ---
const app = express();
app.use(express.json());

app.use(
  "/audio",
  express.static(path.resolve(__dirname, "public/audio"), {
    setHeaders: (res) =>
      res.setHeader("Cache-Control", "public, max-age=604800, immutable"),
  })
);

// Serve your frontend (if any)
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (_req, res) =>
  res.sendFile(path.join(__dirname, "public", "index.html"))
);

let loggedExample = false;
app.get("/calls", (req, res) => {
  const since = Number(req.query.since || 0);
  const out = since
    ? items.filter((it) => (it.ts || 0) >= since)
    : items.slice(-50);
  if (!loggedExample && out.length) {
    console.log(
      "Example /calls response item:",
      JSON.stringify(out[0], null, 2)
    );
    loggedExample = true;
  }
  res.json({ items: out });
});

app.get("/health", (_req, res) => res.json({ ok: true, items: items.length }));

app.listen(SERVER_PORT, () => {
  console.log(`HTTP server listening on http://localhost:${SERVER_PORT}`);
});
