// auth-test.js
// npm i dotenv
// Run: node auth-test.js

import "dotenv/config";
import crypto from "node:crypto";

const API_BASE = "https://api.bcfy.io";

// ---- env (fill .env below) ----
const KEY_ID = process.env.BCFY_KEY_ID; // kid
const KEY_SECRET = process.env.BCFY_KEY_SECRET; // HMAC secret
const APP_ID = process.env.BCFY_APP_ID; // iss (your Application ID)
const USERNAME = process.env.BCFY_USERNAME; // broadcastify login
const PASSWORD = process.env.BCFY_PASSWORD;

for (const [k, v] of Object.entries({
  KEY_ID,
  KEY_SECRET,
  APP_ID,
  USERNAME,
  PASSWORD,
})) {
  if (!v) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }
}

const b64url = (buf) =>
  Buffer.from(buf)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

function makeJWT({ appId, keyId, keySecret, ttlSec = 120 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", kid: keyId };
  const payload = { iss: appId, iat: now, exp: now + ttlSec }; // NO sub/utk for /auth
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = b64url(
    crypto.createHmac("sha256", keySecret).update(`${h}.${p}`).digest()
  );
  return `${h}.${p}.${sig}`;
}

async function postForm(path, jwt, form) {
  const body = new URLSearchParams(form);
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}\n${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

(async () => {
  try {
    // mint a short-lived JWT for the /auth call
    const jwt = makeJWT({
      appId: APP_ID,
      keyId: KEY_ID,
      keySecret: KEY_SECRET,
      ttlSec: 120,
    });

    const auth = await postForm("/common/v1/auth", jwt, {
      username: USERNAME,
      password: PASSWORD,
    });
    // Expected: { username, uid, token, exp }
    console.log("✅ Auth OK");
    console.log(auth);

    console.log("\nNext: add these to your Calls JWT payload when required:");
    console.log(`sub: ${Number(auth.uid)} (number)`);
    console.log(`utk: ${String(auth.token)} (string)`);
  } catch (e) {
    console.error("❌ Auth failed:\n" + e.message);
    process.exit(1);
  }
})();
