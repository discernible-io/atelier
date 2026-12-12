#!/usr/bin/env node
/**
 * Smoke test against a running atelier (or starts assumptions via env).
 * Usage:
 *   ATELIER_URL=https://atelier.dihola.io:8787 ATELIER_KEY=… node scripts/smoke.mjs
 *   ATELIER_URL=http://127.0.0.1:8080 ATELIER_KEY=alice-dev-key node scripts/smoke.mjs
 */
const base = process.env.ATELIER_URL || "https://atelier.dihola.io:8787";
const key = process.env.ATELIER_KEY || "alice-dev-key";

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `${method} ${path} → ${res.status} ${JSON.stringify(json)}`,
    );
  }
  return json;
}

const tip0 = await api("GET", "/v1/tip");
console.log("tip", tip0.sha);

const team = await api("POST", "/v1/teams", {
  name: "platform",
  beneficiary: "alice",
  summary: "Platform team",
  success_criteria: "Ship reliable atelier instances",
  base_sha: tip0.sha,
});
console.log("team", team.piece.id);

const work = await api("POST", "/v1/work", {
  beneficiary: "alice",
  team: team.piece.id,
  summary: "First work item",
  success_criteria: "Smoke test passes and item can be completed",
  notes: "",
  links: "",
  base_sha: team.tip,
});
console.log(
  "work (backlog)",
  work.piece.id,
  "owner=",
  JSON.stringify(work.piece.owner),
);

const claimed = await api("POST", `/v1/work/${work.piece.id}/claim`, {
  due_date: "2099-01-15",
  base_sha: work.tip,
});
console.log("claimed", claimed.piece.owner, claimed.piece.due_date);

const active = await api(
  "GET",
  "/v1/pieces?kind=work&status=Open&owner_set=true&due_date_set=true",
);
console.log(
  "active count",
  active.pieces.length,
  active.pieces.map((d) => d.id),
);

const done = await api("POST", `/v1/work/${work.piece.id}/events/complete`, {
  base_sha: claimed.tip,
});
console.log("completed", done.piece.status, done.piece.close_reason);

console.log("smoke ok");
