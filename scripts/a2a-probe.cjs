#!/usr/bin/env node
/**
 * a2a-probe.js — A2A federated-login probe across IdentyClaw/atelier peers.
 *
 * Usage:   node a2a-probe.js [peer-url ...]
 *          (default: Mateo :8443, home registry, Cornelius :7443 + :88)
 * Creds:   NEAR_CREDENTIALS_JSON_B64 or NEAR_CREDENTIALS_FILE_PATH
 *          (the host agent's RODiT credential: implicit_account_id + private_key)
 * Check:   per peer: GET /api/login/timestamp -> Ed25519-sign
 *          identifier + timestamp_iso (+ nonce when present) -> POST /api/login
 *          PASS = jwt_token minted. Failing peers are named individually;
 *          exit 1 when any peer fails (cron-friendly). No curl needed.
 * Deps:    tweetnacl + bs58 (ship with @rodit/rodit-auth-be / the gate image).
 * Mail leg: separate (himalaya round-trip); not covered here.
 */
const fs = require("node:fs");
const nacl = require("tweetnacl");
const bs58mod = require("bs58");
const bs58 = bs58mod.default || bs58mod;

const DEFAULT_PEERS = [
  "https://mateovidal.dihola.io:8443",
  "https://api.identyclaw.com",
  "https://cornelius.dihola.io:7443",
  "https://cornelius.dihola.io:88",
];

function loadCredentials() {
  if (process.env.NEAR_CREDENTIALS_JSON_B64) {
    return JSON.parse(
      Buffer.from(process.env.NEAR_CREDENTIALS_JSON_B64, "base64").toString(
        "utf8",
      ),
    );
  }
  if (
    process.env.NEAR_CREDENTIALS_FILE_PATH &&
    fs.existsSync(process.env.NEAR_CREDENTIALS_FILE_PATH)
  ) {
    return JSON.parse(
      fs.readFileSync(process.env.NEAR_CREDENTIALS_FILE_PATH, "utf8"),
    );
  }
  console.error(
    "FATAL: no NEAR credentials (set NEAR_CREDENTIALS_JSON_B64 / NEAR_CREDENTIALS_FILE_PATH)",
  );
  process.exit(2);
}

async function probePeer(peer, cred) {
  // 1. challenge
  const chal = await fetch(`${peer}/api/login/timestamp`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!chal.ok) return `FAIL  ${peer} — challenge http ${chal.status}`;
  const challenge = await chal.json();

  // 2. sign identifier + timestamp_iso (+ nonce when present)
  const identifier = cred.implicit_account_id;
  const timestampIso = challenge.timestamp_iso;
  const nonce = challenge.nonce || "";
  let sk = String(cred.private_key || "");
  sk = sk.startsWith("ed25519:") ? sk.slice("ed25519:".length) : sk;
  const secret = bs58.decode(sk);
  const message = new TextEncoder().encode(identifier + timestampIso + nonce);
  const sig = nacl.sign.detached(message, secret);

  // 3. login
  const body = {
    accountid: identifier,
    timestamp_iso: timestampIso,
    base64url_signature: Buffer.from(sig).toString("base64"),
  };
  if (nonce) body.nonce = nonce;
  const login = await fetch(`${peer}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const out = await login.json().catch(() => ({}));
  const jwtLen = (out.jwt_token || "").length;
  if (login.ok && jwtLen > 0) {
    return `PASS  ${peer} — jwt minted (${jwtLen} chars)`;
  }
  return `FAIL  ${peer} — login http ${login.status} jwt_len ${jwtLen} ${
    out.error ? JSON.stringify(out.error) : ""
  }`;
}

async function main() {
  const peers = process.argv.slice(2).length
    ? process.argv.slice(2)
    : DEFAULT_PEERS;
  const cred = loadCredentials();
  console.log(
    `# a2a-probe ${new Date().toISOString()} — ${peers.length} peer(s)`,
  );
  let failures = 0;
  for (const peer of peers) {
    try {
      const line = await probePeer(peer, cred);
      if (line.startsWith("FAIL")) failures++;
      console.log(line);
    } catch (e) {
      failures++;
      console.log(
        `FAIL  ${peer} — connection: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  console.log(`# done: ${peers.length - failures}/${peers.length} passed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL:", e instanceof Error ? e.message : e);
  process.exit(2);
});
