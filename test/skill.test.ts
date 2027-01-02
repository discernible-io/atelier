import assert from "node:assert/strict";
import { test } from "node:test";
import { peerApiBaseFromOwnRoditConfig } from "../src/auth/rodit.js";
import {
  CANONICAL_API_BASE,
  SKILL_NAME,
  SKILL_VERSION,
  buildAtelierSkillMarkdown,
  resolveApiBase,
  resolveSkillApiBase,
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

test("resolveApiBase restores non-default port from X-Forwarded-Port", () => {
  // nginx sets Host/$host without port and X-Forwarded-Port=$server_port.
  const base = resolveApiBase({
    get: (name) => {
      if (name === "x-forwarded-proto") return "https";
      if (name === "x-forwarded-host") return "domain-not-set.example.com";
      if (name === "x-forwarded-port") return "8787";
      if (name === "host") return "domain-not-set.example.com";
      return undefined;
    },
  });
  assert.equal(base, "https://domain-not-set.example.com:8787");
});

test("resolveApiBase omits default https port", () => {
  const base = resolveApiBase({
    get: (name) => {
      if (name === "x-forwarded-proto") return "https";
      if (name === "x-forwarded-host") return "atelier.example";
      if (name === "x-forwarded-port") return "443";
      return undefined;
    },
  });
  assert.equal(base, "https://atelier.example");
});

test("resolveApiBase falls back to canonical", () => {
  assert.equal(resolveApiBase(), CANONICAL_API_BASE);
});

test("resolveSkillApiBase prefers Rodit peer URL over Host", () => {
  const req = {
    get: (name: string) =>
      name === "x-forwarded-proto"
        ? "https"
        : name === "host"
          ? "proxy.example:8787"
          : undefined,
  };
  assert.equal(
    resolveSkillApiBase(req, {
      peerApiBase: "https://atelier.example.com:8787",
    }),
    "https://atelier.example.com:8787",
  );
});

test("resolveSkillApiBase restores :8787 when Rodit peer is bare and Host has port", () => {
  const req = {
    get: (name: string) =>
      name === "x-forwarded-proto"
        ? "https"
        : name === "host"
          ? "atelier.example.com:8787"
          : name === "x-forwarded-port"
            ? "8787"
            : undefined,
  };
  assert.equal(
    resolveSkillApiBase(req, {
      peerApiBase: "https://atelier.example.com",
    }),
    "https://atelier.example.com:8787",
  );
});

test("resolveSkillApiBase appends ATELIER_PUBLIC_PORT when Rodit peer is bare", () => {
  assert.equal(
    resolveSkillApiBase(undefined, {
      peerApiBase: "https://atelier.example.com",
      publicPort: 8787,
    }),
    "https://atelier.example.com:8787",
  );
});

test("resolveSkillApiBase publicApiBase wins over Rodit", () => {
  assert.equal(
    resolveSkillApiBase(undefined, {
      peerApiBase: "https://atelier.example.com",
      publicApiBase: "https://atelier.example.com:8787",
    }),
    "https://atelier.example.com:8787",
  );
});

test("resolveSkillApiBase uses Host when Rodit peer absent", () => {
  const req = {
    get: (name: string) =>
      name === "x-forwarded-proto"
        ? "https"
        : name === "host"
          ? "atelier.example:8787"
          : undefined,
  };
  assert.equal(resolveSkillApiBase(req), "https://atelier.example:8787");
});

test("peerApiBaseFromOwnRoditConfig reads subjectuniqueidentifier_url", () => {
  assert.equal(
    peerApiBaseFromOwnRoditConfig({
      own_rodit: {
        metadata: {
          subjectuniqueidentifier_url: "https://atelier.example.com:8787",
        },
      },
    }),
    "https://atelier.example.com:8787",
  );
  assert.equal(
    peerApiBaseFromOwnRoditConfig({
      own_rodit: {
        metadata: {
          subjectuniqueidentifier_url: "api-url-not-set.example.com",
        },
      },
    }),
    null,
  );
  assert.equal(
    peerApiBaseFromOwnRoditConfig({
      apiendpoint: "atelier.example:8787",
    }),
    "https://atelier.example:8787",
  );
});

test("skill Canonical equals pin (Rodit or Host); never placeholder when Host set", () => {
  const withPeer = buildAtelierSkillMarkdown(undefined, {
    peerApiBase: "https://atelier.example.com:8787",
  });
  assert.match(
    withPeer,
    /\*\*Canonical:\*\* `https:\/\/atelier\.example\.com:8787`/,
  );
  assert.match(
    withPeer,
    /\*\*API base \(pin this\):\*\* `https:\/\/atelier\.example\.com:8787`/,
  );
  assert.doesNotMatch(withPeer, /Canonical:\*\* `https:\/\/domain-not-set/);

  const withHost = buildAtelierSkillMarkdown({
    get: (name) =>
      name === "x-forwarded-proto"
        ? "https"
        : name === "host"
          ? "gate.example:8787"
          : undefined,
  });
  assert.match(withHost, /\*\*Canonical:\*\* `https:\/\/gate\.example:8787`/);
  assert.doesNotMatch(withHost, /Canonical:\*\* `https:\/\/domain-not-set/);
});

test("skill markdown is federated-peer style", () => {
  const md = buildAtelierSkillMarkdown();
  assert.match(md, new RegExp(`^name: ${SKILL_NAME}`, "m"));
  assert.match(md, new RegExp(`version: ${SKILL_VERSION}`));
  assert.match(md, /Home vs federated/i);
  assert.match(md, /identyclaw_ensure_session/);
  assert.match(md, /identyclaw_request/);
  assert.match(md, /\/v1\/openapi\.json/);
  assert.doesNotMatch(md, /GET .*\/api-docs\/swagger\.json/);
  assert.doesNotMatch(md, /\/api\/skill\.md/);
  assert.match(md, /ATELIER_MCP/);
  assert.match(md, /base_sha/);
  assert.match(
    md,
    /reuse that response `tip`|reuse each response `tip`|previous mutation/,
  );
  assert.match(md, /POST \/v1\/batch/);
  assert.match(md, /Keep the session warm/);
  assert.doesNotMatch(md, /Before every mutation, `GET \/v1\/tip`/);
  assert.match(md, /Never.*push protected/i);
  assert.match(md, /v1\/skill\/changelog/);
  assert.match(md, /wait=1\.\.30/);
  assert.match(md, /replace_peer_card/);
  assert.match(md, /Reciprocal Links/);
  assert.match(md, /List query/);
  assert.match(md, /\/v1\/pieces\?kind=work/);
  assert.match(md, /subjectuniqueidentifier_url/);
  assert.match(md, /prune_closed/);
  // Must not teach home-only IdentyClaw product paths as atelier routes
  assert.doesNotMatch(md, /GET \$\{.*\}\/api\/me\/identity/);
  // actors/mutes removed from watches teaching (1.6.0)
  assert.doesNotMatch(md, /Watches still accept `actors\[]`\/`mutes\[]`/);
});
