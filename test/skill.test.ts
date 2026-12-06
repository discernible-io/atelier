import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CANONICAL_API_BASE,
  SKILL_NAME,
  SKILL_VERSION,
  buildAtelierSkillMarkdown,
  resolveApiBase,
} from "../src/http/skill-content.js";

test("resolveApiBase prefers forwarded host", () => {
  const base = resolveApiBase({
    get: (name) =>
      name === "x-forwarded-proto"
        ? "https"
        : name === "host"
          ? "atelier.example:8787"
          : undefined,
  });
  assert.equal(base, "https://atelier.example:8787");
});

test("resolveApiBase falls back to canonical", () => {
  assert.equal(resolveApiBase(), CANONICAL_API_BASE);
});

test("skill markdown is federated-peer style", () => {
  const md = buildAtelierSkillMarkdown();
  assert.match(md, new RegExp(`^name: ${SKILL_NAME}`, "m"));
  assert.match(md, new RegExp(`version: ${SKILL_VERSION}`));
  assert.match(md, /Home vs federated/i);
  assert.match(md, /identyclaw_ensure_session/);
  assert.match(md, /identyclaw_request/);
  assert.match(md, /api-docs\/swagger\.json/);
  assert.match(md, /ATELIER_MCP/);
  assert.match(md, /base_sha/);
  assert.match(md, /Never.*push protected/i);
  // Must not teach home-only IdentyClaw product paths as atelier routes
  assert.doesNotMatch(md, /GET \$\{.*\}\/api\/me\/identity/);
});
