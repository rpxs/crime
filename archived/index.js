// index.js
// npm i dotenv
import "dotenv/config";
import crypto from "node:crypto";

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
}))
  if (!v) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }

const SUB = Number(BCFY_SUB);
if (!Number.isFinite(SUB)) {
  console.error("BCFY_SUB must be a NUMBER");
  process.exit(1);
}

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

(async () => {
  try {
    // 1) Prove user auth (MUST be POST per docs)
    let jwt = makeJWT({
      iss: BCFY_APP_ID,
      kid: BCFY_KEY_ID,
      secret: BCFY_KEY_SECRET,
      sub: SUB,
      utk: BCFY_UTK,
      ttl: 120,
    });
    const me = await postJSON("/common/v1/user", jwt, {}); // POST, empty JSON body
    console.log("✅ /common/v1/user OK:", me);

    // 2) Poll Live Calls (use playlist_uuid + pos OR init=1)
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
        pos: String(pos), // or use init=1 on first call to get last 25 calls
      });

      const data = await request(`/calls/v1/live/?${qs.toString()}`, jwt);
      const calls = Array.isArray(data?.calls) ? data.calls : [];
      if (calls.length) {
        calls.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        for (const c of calls) {
          const when = new Date((c.ts || 0) * 1000).toISOString();
          console.log(
            `[CALL] ${when} tg=${c.groupId ?? "?"} dur=${c.duration ?? "?"}s ${
              c.tags || c.label || ""
            }${c.audio ? ` | audio=${c.audio}` : ""}`
          );
          if (typeof c.ts === "number") pos = Math.max(pos, c.ts);
        }
      } else {
        console.log("…no new calls");
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } catch (e) {
    console.error("❌", e.message);
    console.error(
      "Check: POST to /common/v1/user, JWT has iss/kid/iat/exp + numeric sub + string utk, and use playlist_uuid + pos."
    );
    process.exit(1);
  }
})();
