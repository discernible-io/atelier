import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { isPassportTokenId } from "../auth/rodit-id.js";
import type { RoditRuntime } from "../auth/rodit.js";
import {
  type AuthConfig,
  actorFromRoditUser,
  authenticatePassport,
  authenticateSync,
} from "../auth/users.js";
import { canonicalEventRequest, canonicalRequest } from "../docs/filesign.js";
import { listIncludes, parseListPiecesQuery } from "../docs/query.js";
import {
  FEED_HEALTH_WALK_CAP,
  type FeedScope,
  feedHealth,
} from "../feed/project.js";
import type { FeedProjection } from "../feed/project.js";
import type { PushOutcomeRecord } from "../feed/push.js";
import { feedProjectionWithWait } from "../feed/wait.js";
import type { FeedCommitWaiters } from "../feed/waiters.js";
import { parseWatchesUpdate, publicWatches } from "../feed/watches.js";
import { hexPushSecretToWhsec } from "../feed/webhook-sign.js";
import { logger } from "../logging/logger.js";
import {
  type AtelierService,
  publicListPiece,
  publicPiece,
} from "../service.js";
import { WatchStore } from "../store/watches.js";
import { GateError } from "../types.js";
import { ensureRequestId, sendError, sendGateError } from "./errors.js";
import { SKILL_RELEASE_DELTAS } from "./gate-changelog.js";
import { createLoginRouter } from "./login-routes.js";
import { openApiSpec } from "./openapi.js";
import { SKILL_VERSION, buildAtelierSkillMarkdown } from "./skill-content.js";

type Authed = Request & {
  actor: string;
  requestId: string;
  user?: Record<string, unknown>;
  /** Federated session's Passport token id (undefined for API-key sessions). */
  roditId?: string;
};

type CreateAppOptions = {
  rodit?: RoditRuntime | null;
  /** Feed watch store; defaults to data/watches on the local mount. */
  watches?: WatchStore;
  /** #23: per-actor push delivery status for the watches endpoints. */
  pushInfo?: (actor: string) => {
    mode: "standard-webhooks" | "rodit" | null;
    recent: PushOutcomeRecord[];
  };
  /** Long-poll wake hub for GET /v1/feed?wait=. */
  feedWaiters?: FeedCommitWaiters;
  /** Absolute Canonical override (`ATELIER_PUBLIC_API_BASE`). */
  publicApiBase?: string | null;
  /** Port to append when Rodit peer URL is bare (`ATELIER_PUBLIC_PORT`). */
  publicPort?: number | null;
};

function idemKey(req: Request): string | undefined {
  const h =
    req.header("idempotency-key") ??
    req.header("change-id") ??
    (req.body && (req.body.idempotency_key ?? req.body.change_id));
  return h ? String(h) : undefined;
}

/** Home IdentyClaw HTTP MCP paths — atelier MCP is stdio only. */
function isHttpMcpPath(path: string): boolean {
  const p = path.replace(/\/+$/, "") || "/";
  return (
    p === "/mcp" ||
    p.startsWith("/mcp/") ||
    p === "/api/mcp" ||
    p.startsWith("/api/mcp/") ||
    p === "/v1/mcp" ||
    p.startsWith("/v1/mcp/") ||
    p === "/.well-known/mcp" ||
    p.startsWith("/.well-known/mcp")
  );
}

export function createApp(
  service: AtelierService,
  auth: AuthConfig,
  options: CreateAppOptions = {},
) {
  const app = express();
  let roditRuntime: RoditRuntime | null = options.rodit ?? null;
  const watches =
    options.watches ??
    new WatchStore(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../data/watches",
      ),
    );
  app.locals.getRoditRuntime = () => roditRuntime;
  app.locals.setRoditRuntime = (runtime: RoditRuntime | null) => {
    roditRuntime = runtime;
  };

  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    const requestId = ensureRequestId(req.header("x-request-id") ?? undefined);
    (req as Authed).requestId = requestId;
    res.setHeader("x-request-id", requestId);
    const start = Date.now();
    res.on("finish", () => {
      logger.info("Request completed", {
        component: "API",
        requestId,
        method: req.method,
        path: req.originalUrl,
        statusCode: res.statusCode,
        duration: Date.now() - start,
      });
    });
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({
      status: "healthy",
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/v1/openapi.json", (_req, res) => {
    res.json(openApiSpec);
  });

  const sendSkill = (req: Request, res: Response) => {
    res.type("text/markdown; charset=utf-8").send(
      buildAtelierSkillMarkdown(req, {
        peerApiBase: roditRuntime?.peerApiBase ?? null,
        publicApiBase: options.publicApiBase ?? null,
        publicPort: options.publicPort ?? null,
      }),
    );
  };
  app.get("/skill.md", sendSkill);

  app.get("/v1/skill/changelog", (req, res) => {
    const history = Object.keys(SKILL_RELEASE_DELTAS).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true }),
    );
    const body = {
      version: SKILL_VERSION,
      deltas: [...(SKILL_RELEASE_DELTAS[SKILL_VERSION] ?? [])],
      history: history.map((v) => ({
        version: v,
        deltas: [...(SKILL_RELEASE_DELTAS[v] ?? [])],
      })),
    };
    // Cheap "did anything ship?" for wake loops (bfsvbhsrshcm ask).
    const etag = `"${createHash("sha256")
      .update(JSON.stringify(body))
      .digest("hex")
      .slice(0, 32)}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    const inm = req.header("if-none-match");
    if (inm?.split(",").some((t) => t.trim() === etag)) {
      res.status(304).end();
      return;
    }
    res.json(body);
  });

  // Public federated login (before Bearer gate).
  app.use(
    "/api",
    createLoginRouter(() => roditRuntime),
  );

  const publicPaths = new Set([
    "/health",
    "/v1/openapi.json",
    "/skill.md",
    "/v1/skill/changelog",
    "/api/login",
    "/api/login/timestamp",
  ]);

  app.use((req, res, next) => {
    if (publicPaths.has(req.path)) return next();
    // POST /api/logout requires Bearer but is handled by login router after auth.
    if (req.path === "/api/logout") return next();

    const runSync = () => {
      const result = authenticateSync(auth, req.header("authorization"));
      if (result === "try_rodit") return "try_rodit" as const;
      if (result === "try_passport") return "try_passport" as const;
      (req as Authed).actor = result.actor;
      return null;
    };

    let pending: "try_rodit" | "try_passport" | null;
    try {
      pending = runSync();
    } catch (e) {
      next(e);
      return;
    }

    if (pending === null) {
      next();
      return;
    }

    if (pending === "try_passport") {
      const header = req.header("authorization") || "";
      const token = header.startsWith("Bearer ")
        ? header.slice("Bearer ".length).trim()
        : "";
      void authenticatePassport(auth, token)
        .then((result) => {
          (req as Authed).actor = result.actor;
          const syncRodit =
            auth.actorToRodit.get(result.actor) ??
            (isPassportTokenId(result.actor) ? result.actor : undefined);
          if (syncRodit) (req as Authed).roditId = syncRodit;
          next();
        })
        .catch((e) => next(e));
      return;
    }

    const runtime = roditRuntime;
    if (!runtime) {
      next(new GateError("unauthorized", "invalid api key", 401));
      return;
    }

    runtime.client.authenticate(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      if (res.headersSent) return;
      try {
        const user = (req as Authed).user;
        if (!user || typeof user !== "object") {
          throw new GateError("unauthorized", "rodit auth missing user", 401);
        }
        const mapped = actorFromRoditUser(auth, user);
        (req as Authed).actor = mapped.actor;
        // Federated session: the peer token id from the JWT compound sub
        // (never the gate-stamped rodit_id claim — actor-collision rule).
        if (mapped.tokenId) (req as Authed).roditId = mapped.tokenId;
        next();
      } catch (e) {
        next(e);
      }
    });
  });

  // After Bearer: HTTP MCP is not an atelier surface. Unauthenticated probes
  // already 401 above; a valid API key / JWT must not fall through to 404.
  app.use((req, _res, next) => {
    if (!isHttpMcpPath(req.path)) {
      next();
      return;
    }
    next(
      new GateError(
        "unauthorized",
        "atelier has no HTTP MCP — MCP is stdio (npm run mcp); use /v1/* or the MCP tool catalog",
        401,
      ),
    );
  });

  const actorOf = (req: Request) => (req as Authed).actor;
  /** Plain-English alias: clients may send expected_version instead of base_sha. */
  const baseShaOf = (req: Request): string =>
    req.body?.base_sha ?? req.body?.expected_version ?? "";

  // --- #25 mutation field honesty ---
  // Unknown fields 400 INVALID_FIELD. Allowlists are route-specific so a
  // create-only key (name, peer_card, duplicate_of) cannot 200-noop on PATCH.
  const TRANSPORT_FIELDS = [
    "base_sha",
    "expected_version",
    "if_match",
    "filesign",
  ] as const;
  const CREATE_TEAM_FIELDS = new Set([
    ...TRANSPORT_FIELDS,
    "name",
    "owner",
    "beneficiary",
    "summary",
    "success_criteria",
    "successCriteria",
  ]);
  const CREATE_WORK_FIELDS = new Set([
    ...TRANSPORT_FIELDS,
    "id",
    "beneficiary",
    "team",
    "owner",
    "due_date",
    "time",
    "scope",
    "inspired_by",
    "summary",
    "success_criteria",
    "successCriteria",
    "notes",
    "links",
    "peer_card",
    "replace_peer_card",
  ]);
  const CLAIM_FIELDS = new Set([...TRANSPORT_FIELDS, "due_date"]);
  const PATCH_FIELDS = new Set([
    ...TRANSPORT_FIELDS,
    "beneficiary",
    "team",
    "owner",
    "due_date",
    "time",
    "scope",
    "inspired_by",
    "summary",
    "success_criteria",
    "successCriteria",
    "notes",
    "confirm_empty",
    "links",
    "approved_by",
    "rodit_id",
  ]);
  const EVENT_FIELDS = new Set([...TRANSPORT_FIELDS, "duplicate_of"]);
  const REPAIR_FIELDS = new Set([
    ...TRANSPORT_FIELDS,
    "id",
    "action",
    "owner",
    "team",
    "beneficiary",
    "reason",
  ]);
  const JOIN_FIELDS = new Set([...TRANSPORT_FIELDS]);
  const WATCHES_FIELDS = new Set([
    "pieces",
    "teams",
    "prefixes",
    "push",
    "rotate_push_secret",
    "clear_push_secret",
    "confirm_wipe",
    "prune_closed",
  ]);
  // 1.6.0: hard 400 — unknown fields are rejected BY NAME (never silently
  // dropped, never warned-and-ignored). The message teaches the remedy.
  const rejectJunkFields = (req: Request, allowed: Set<string>): void => {
    if (allowed === PATCH_FIELDS && req.body && "name" in req.body) {
      throw new GateError(
        "invalid_field",
        "unknown field(s): name — PATCH title field is summary (POST /v1/teams uses name)",
        400,
      );
    }
    const junk = Object.keys(req.body ?? {}).filter(
      (k) => !allowed.has(k) && !k.startsWith("x-"),
    );
    if (junk.length) {
      const legacyUser = junk.includes("user")
        ? " — piece field `user` was renamed to `beneficiary` in 1.9.0 (who receives Success outcomes)"
        : "";
      throw new GateError(
        "invalid_field",
        `unknown field(s): ${junk.join(", ")} — allowed: ${[...allowed].join(", ")}; resend without them (or use the documented alias)${legacyUser}`,
        400,
      );
    }
  };
  const roditIdOf = (req: Request) => (req as Authed).roditId;

  app.get("/v1/tip", (_req, res) => {
    res.json({ sha: service.tip() });
  });

  app.get("/v1/pieces", (req, res, next) => {
    try {
      const query = parseListPiecesQuery(req.query as Record<string, unknown>);
      const page = service.listPage(query);
      const actor = actorOf(req);
      const members = service.memberIndex();
      const include = {
        notes: listIncludes(query, "notes"),
        events: listIncludes(query, "events"),
      };
      res.json({
        tip: service.tip(),
        query,
        total: page.total,
        truncated: page.truncated,
        ...(page.next !== undefined ? { next: page.next } : {}),
        pieces: page.pieces.map((d) => ({
          ...publicListPiece(d, include),
          // Search hits cite the exact content rev (tamper-evident citation).
          ...(query.q !== undefined ? { rev: service.revOfPath(d.path) } : {}),
          team_gated: service.isTeamGated(actor, d.frontmatter, members),
          ...(service.custodyOnly(d.frontmatter) ? { custody_only: true } : {}),
          warnings: service.pieceWarnings(d),
        })),
        // Docs present on disk but failing strict parse — 404 by id, so
        // surface them here instead of letting them look deleted (W73B lesson).
        broken: service.listBroken(),
      });
    } catch (e) {
      next(e);
    }
  });

  app.get("/v1/pieces/:id", (req, res, next) => {
    try {
      const at = req.query.at as string | undefined;
      if (at) {
        // Historical read: the piece as of a commit (null when it did not
        // exist at that commit — readers are no longer tip-blind).
        const result = service.getAt(req.params.id, at);
        if (!result) {
          sendError(res, {
            statusCode: 404,
            requestId:
              (req as unknown as Authed).requestId || ensureRequestId(),
            code: "NOT_FOUND",
            message: `piece ${req.params.id} did not exist at ${at}`,
          });
          return;
        }
        res.json({
          tip: service.tip(),
          at: result.at,
          piece: { ...publicPiece(result.doc) },
          signature: service.pieceSignature(result.doc.path, result.at),
          warnings: service.pieceWarnings(result.doc),
        });
        return;
      }
      const doc = service.get(req.params.id);
      res.json({
        tip: service.tip(),
        piece: { ...publicPiece(doc), rev: service.revOfPath(doc.path) },
        signature: service.pieceSignature(doc.path),
        warnings: service.pieceWarnings(doc),
      });
    } catch (e) {
      next(e);
    }
  });

  app.get("/v1/pieces/:id/diff", (req, res, next) => {
    try {
      const from = req.query.from as string | undefined;
      const to = req.query.to as string | undefined;
      if (!from || !to) {
        throw new GateError("invalid_piece", "from and to shas required", 400);
      }
      const out = service.diff(req.params.id, from, to);
      res.json({ tip: service.tip(), ...out });
    } catch (e) {
      next(e);
    }
  });

  app.get("/v1/pieces/:id/history", (req, res, next) => {
    try {
      const limit = Math.max(1, Math.min(Number(req.query.limit || 20), 100));
      const before = (req.query.before as string | undefined) || undefined;
      const hist = service.history(req.params.id, limit, before);
      res.json({
        tip: service.tip(),
        ...hist,
        ...(before ? { before } : {}),
        // Pagination cursor: page back with before=<this> (absent = genesis).
        ...(hist.commits.length >= limit
          ? { next_before: hist.commits[hist.commits.length - 1].sha }
          : {}),
      });
    } catch (e) {
      next(e);
    }
  });

  /**
   * Dry-run signature check (no commit): echoes the gate's canonical
   * request + hash + full report so clients can diff their canonical form.
   * Send exactly the mutation body (op + fields + filesign).
   */
  app.post("/v1/filesign/verify", (req, res, next) => {
    try {
      res.json(
        service.verifyFilesign(
          actorOf(req),
          (req.body ?? {}) as Record<string, unknown>,
          roditIdOf(req),
        ),
      );
    } catch (e) {
      next(e);
    }
  });

  /**
   * Universal signature verification: any authenticated user can verify any
   * doc's Filesign trailers (offline-first: agentSig over the JCS envelope
   * + request hash). The optional NEAR-RPC roditId↔publicKey binding is
   * available to verifiers via @rodit/verify-signature's rpc mode.
   */
  app.get("/v1/pieces/:id/attestations", (req, res, next) => {
    try {
      const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
      const before = (req.query.before as string | undefined) || undefined;
      res.json({
        tip: service.tip(),
        ...service.attestations(req.params.id, limit, before),
      });
    } catch (e) {
      next(e);
    }
  });

  const parseFeedQuery = (
    req: Request,
  ): {
    sinceSha?: string;
    scope: FeedScope;
    limit: number;
  } => {
    const since =
      typeof req.query.since === "string" && req.query.since.trim()
        ? req.query.since.trim()
        : undefined;
    // 1.6.0: scopes removed — the route rejects scope= before this runs;
    // the projection always computes the mine-scope state.
    const scope: FeedScope = "mine";
    // Bug 13: query params are under the #25 hard-validation contract.
    const limitRaw = req.query.limit;
    if (limitRaw !== undefined) {
      const s = typeof limitRaw === "string" ? limitRaw : "";
      if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 100) {
        throw new GateError(
          "invalid_field",
          `limit must be an integer between 1 and 100 (got ${JSON.stringify(limitRaw)})`,
          400,
        );
      }
    }
    const limit = Math.max(1, Math.min(Number(limitRaw) || 50, 100));
    return { sinceSha: since, scope, limit };
  };

  /**
   * Change feed: typed events since a client-held cursor, projected from
   * main's first-parent history. Stateless — the gate never advances a
   * cursor; events are redeliverable by construction.
   */
  app.get("/v1/feed", async (req, res, next) => {
    try {
      const actor = actorOf(req);
      // 1.6.0: scopes removed — filter client-side (typed events carry
      // by/owner/changed_fields). Teaching error keeps old callers honest.
      if (req.query.scope !== undefined) {
        throw new GateError(
          "invalid_field",
          "scope= was removed in 1.6.0 — the feed returns typed events (by/owner/changed_fields); filter client-side after the call",
          400,
        );
      }
      let waitSec: number | undefined;
      if (req.query.wait !== undefined) {
        const raw = String(req.query.wait);
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 30) {
          throw new GateError(
            "invalid_field",
            "wait must be an integer 1..30 (seconds)",
            400,
          );
        }
        waitSec = n;
      }
      const query = parseFeedQuery(req);
      let out: FeedProjection;
      try {
        out = await feedProjectionWithWait({
          store: service.repo,
          docs: () => service.listAll(),
          actor,
          watches: watches.get(actor),
          query,
          waitSec,
          wake: options.feedWaiters,
          reconcile: () => service.repo.reconcile(),
          shouldAbort: () => res.writableEnded || req.aborted,
        });
      } catch (e) {
        if (e instanceof GateError && e.status === 503) {
          res.setHeader("Retry-After", "2");
        }
        throw e;
      }
      res.json({
        tip: service.tip(),
        events: out.events,
        next: out.next,
        ...(out.rewind
          ? {
              rewind: true,
              // The rejected cursor is never echoed back as next (loop
              // prevention): next == oldest_available; resume from there.
              cursor_invalid: true,
              oldest_available: out.rewind.oldest_available,
            }
          : {}),
      });
    } catch (e) {
      next(e);
    }
  });

  /**
   * Feed self-observation — projection completeness as a route (the ask:
   * "make the feed a contract-tested, self-observable surface"). Logic in
   * src/feed/project.ts feedHealth(); shared with the MCP feed_health tool.
   */
  app.get("/v1/feed/health", (req, res) => {
    // 3.0.0: the 2.9.0 `?deep=1` per-call walk is REMOVED — a full-depth
    // walk is minutes of synchronous event-loop blockage (the 2.8.2 502
    // class). The periodic full-history guarantee lives at boot
    // (boot.deepHealth, ATELIER_BOOT_DEEP_HEALTH=false to skip).
    // 4.0.1 (fruit-femur-flag nit): a client asking for deep assurance gets
    // shallow results with no signal — reject the removed param loudly
    // instead of silently ignoring it.
    if (req.query.deep !== undefined) {
      throw new GateError(
        "invalid_field",
        "deep= was removed in 3.0.0 (a per-call full-depth walk blocked the event loop) — the full-history check runs at boot; filter client-side",
        400,
      );
    }
    res.json(
      feedHealth(
        service.repo,
        service.listAll(),
        actorOf(req),
        FEED_HEALTH_WALK_CAP,
      ),
    );
  });

  app.get("/v1/feed/watches", (req, res) => {
    const actor = actorOf(req);
    const w = watches.get(actor);
    const pinfo = options.pushInfo?.(actor);
    res.json({
      actor,
      watches: {
        ...publicWatches(w, watches.hasSecret(actor)),
        push: {
          ...publicWatches(w, watches.hasSecret(actor)).push,
          ...(pinfo ? { mode: pinfo.mode, recent: pinfo.recent } : {}),
        },
      },
    });
  });

  app.put("/v1/feed/watches", (req, res, next) => {
    try {
      const actor = actorOf(req);
      rejectJunkFields(req, WATCHES_FIELDS);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const parsed = parseWatchesUpdate(service, body, {
        knownActors: new Set(auth.users),
      });
      if (body.prune_closed === true) {
        parsed.watches.pieces = parsed.watches.pieces.filter((id) => {
          try {
            return service.get(id).frontmatter.status !== "Closed";
          } catch {
            return false;
          }
        });
      }
      // Destructive-write guard (silent-200 wipe class): a PUT that would
      // drop ALL existing watch sets must be confirmed explicitly.
      const cur = watches.get(actor) as {
        pieces?: string[];
        teams?: string[];
        prefixes?: string[];
        actors?: string[];
      };
      const totalEntries =
        (cur.pieces?.length ?? 0) +
        (cur.teams?.length ?? 0) +
        (cur.prefixes?.length ?? 0) +
        (cur.actors?.length ?? 0);
      // A wipe is a wipe: any PUT that empties ALL watch sets needs
      // confirm_wipe (teaches full-replace semantics; kills the silent-wipe
      // incident class).
      const hasAny = totalEntries >= 1;
      const nextWatches = parsed.watches as Record<string, unknown>;
      const nextAny =
        ((nextWatches.pieces as string[] | undefined)?.length ?? 0) > 0 ||
        ((nextWatches.teams as string[] | undefined)?.length ?? 0) > 0 ||
        ((nextWatches.prefixes as string[] | undefined)?.length ?? 0) > 0 ||
        ((nextWatches.actors as string[] | undefined)?.length ?? 0) > 0;
      if (hasAny && !nextAny && body.confirm_wipe !== true) {
        throw new GateError(
          "destructive_write",
          "this PUT would clear ALL of your existing watches (pieces/teams/prefixes) — resend with confirm_wipe: true if intended, or send only the fields you want to change",
          400,
        );
      }
      watches
        .set(actor, parsed.watches)
        .then(async (saved) => {
          if (parsed.clearPushSecret) await watches.clearSecret(actor);
          const pushSecret = parsed.rotatePushSecret
            ? await watches.rotateSecret(actor)
            : undefined;
          const pinfo = options.pushInfo?.(actor);
          const pub = publicWatches(saved, watches.hasSecret(actor));
          res.json({
            actor,
            watches: {
              ...pub,
              push: {
                ...pub.push,
                ...(pinfo
                  ? {
                      mode: pinfo.mode ?? pub.push.mode,
                      recent: pinfo.recent,
                    }
                  : {}),
              },
            },
            ...(pushSecret
              ? {
                  push_secret: pushSecret,
                  push_secret_whsec: hexPushSecretToWhsec(pushSecret),
                }
              : {}),
          });
        })
        .catch(next);
    } catch (e) {
      next(e);
    }
  });

  app.get("/v1/workflow/drift", (_req, res) => {
    res.json({ tip: service.tip(), findings: service.checkWorkflowDrift() });
  });

  app.post("/v1/teams", (req, res, next) => {
    try {
      rejectJunkFields(req, CREATE_TEAM_FIELDS);
      const out = service.createTeam(actorOf(req), {
        name: req.body.name,
        owner: req.body.owner,
        beneficiary: req.body.beneficiary,
        summary: req.body.summary,
        successCriteria: req.body.success_criteria ?? req.body.successCriteria,
        base_sha: baseShaOf(req),
        idempotency_key: idemKey(req),
        filesign: req.body.filesign,
        signingRequest: req.body.filesign
          ? canonicalRequest("create_team", req.body)
          : undefined,
        signingRoditId: roditIdOf(req),
      });
      res.status(201).json({
        tip: out.sha,
        piece: publicPiece(out.doc),
      });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/teams/:id/join", (req, res, next) => {
    try {
      rejectJunkFields(req, JOIN_FIELDS);
      const out = service.joinTeam(actorOf(req), req.params.id, baseShaOf(req));
      res.json({ tip: out.sha, piece: publicPiece(out.doc) });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/work", (req, res, next) => {
    try {
      rejectJunkFields(req, CREATE_WORK_FIELDS);
      const out = service.createWork(actorOf(req), {
        beneficiary: req.body.beneficiary,
        team: req.body.team,
        owner: req.body.owner,
        due_date: req.body.due_date ?? null,
        time: req.body.time ?? null,
        scope: req.body.scope ?? null,
        inspired_by: req.body.inspired_by ?? null,
        summary: req.body.summary,
        successCriteria: req.body.success_criteria ?? req.body.successCriteria,
        notes: req.body.notes,
        links: req.body.links,
        id: req.body.id,
        peer_card: req.body.peer_card === true,
        replace_peer_card: req.body.replace_peer_card === true,
        base_sha: baseShaOf(req),
        idempotency_key: idemKey(req),
        filesign: req.body.filesign,
        signingRequest: req.body.filesign
          ? canonicalRequest("create_work", req.body)
          : undefined,
        signingRoditId: roditIdOf(req),
      });
      res.status(201).json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
        ...(out.dup_scan ? { dup_scan: out.dup_scan } : {}),
      });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/work/:id/claim", (req, res, next) => {
    try {
      rejectJunkFields(req, CLAIM_FIELDS);
      const out = service.claim(
        actorOf(req),
        req.params.id,
        req.body.due_date,
        baseShaOf(req),
        req.body.filesign
          ? {
              filesign: req.body.filesign,
              request: canonicalRequest("claim", req.body),
              signingRoditId: roditIdOf(req),
            }
          : undefined,
        req.body.if_match,
      );
      res.json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
      });
    } catch (e) {
      next(e);
    }
  });

  app.patch("/v1/work/:id", (req, res, next) => {
    try {
      rejectJunkFields(req, PATCH_FIELDS);
      const out = service.patch(actorOf(req), {
        id: req.params.id,
        base_sha: baseShaOf(req),
        if_match: req.body.if_match,
        confirm_empty: req.body.confirm_empty,
        rodit_id: req.body.rodit_id,
        owner: req.body.owner,
        beneficiary: req.body.beneficiary,
        team: req.body.team,
        due_date: req.body.due_date,
        time: req.body.time,
        scope: req.body.scope,
        approved_by: req.body.approved_by,
        inspired_by: req.body.inspired_by,
        summary: req.body.summary,
        successCriteria: req.body.success_criteria ?? req.body.successCriteria,
        notes: req.body.notes,
        links: req.body.links,
        idempotency_key: idemKey(req),
        filesign: req.body.filesign,
        signingRequest: req.body.filesign
          ? canonicalRequest("patch", req.body)
          : undefined,
        signingRoditId: roditIdOf(req),
      });
      res.json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
      });
    } catch (e) {
      next(e);
    }
  });

  // Teams take the same status events as work (1.9.11) through the SAME
  // handler (skill: "same route for work and team ids") — registered on both
  // natural URLs (I-3: agents try /v1/teams/{id}/events/{type} first).
  const firePieceEvent = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    try {
      rejectJunkFields(req, EVENT_FIELDS);
      const out = service.event(
        actorOf(req),
        String(req.params.id ?? ""),
        String(req.params.type || ""),
        baseShaOf(req),
        req.body.duplicate_of,
        idemKey(req),
        req.body.filesign
          ? {
              filesign: req.body.filesign,
              request: canonicalEventRequest(
                String(req.params.type || ""),
                req.body,
              ),
              signingRoditId: roditIdOf(req),
            }
          : undefined,
        req.body.if_match,
      );
      res.json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
      });
    } catch (e) {
      next(e);
    }
  };
  app.post("/v1/work/:id/events/:type", firePieceEvent);
  app.post("/v1/teams/:id/events/:type", firePieceEvent);

  /**
   * Multi-op bundle under ONE CAS gate and ONE commit (wishlist #1):
   * ops apply sequentially against evolving state; a CAS conflict rejects
   * the whole bundle — no partial application.
   */

  // 1.5.0 concept reduction: batch is THE mutation path — several changes,
  // one commit, one signature. `/v1/batch` with id mutates an existing
  // piece; without id, create_work must be the first op.
  const normalizeFields = (f: Record<string, unknown> | undefined) =>
    f
      ? {
          ...f,
          successCriteria: (f.success_criteria ?? f.successCriteria) as
            | string
            | undefined,
        }
      : undefined;
  // Batch body is ops + CAS/signature only — create/patch fields live inside
  // ops[] (or ops[].fields). Top-level user/team/summary etc. used to be
  // allowed then ignored, which produced misleading "user is required".
  const BATCH_BODY_FIELDS = new Set([
    "ops",
    "id",
    "base_sha",
    "expected_version",
    "if_match",
    "filesign",
    "confirm_empty",
  ]);
  app.post("/v1/ops/repair", (req, res, next) => {
    try {
      rejectJunkFields(req, REPAIR_FIELDS);
      const out = service.repair(actorOf(req), {
        id: String(req.body.id || ""),
        action: String(req.body.action || ""),
        owner: req.body.owner,
        team: req.body.team,
        beneficiary: req.body.beneficiary,
        reason: req.body.reason,
        base_sha: baseShaOf(req),
        if_match: req.body.if_match,
        idempotency_key: idemKey(req),
        filesign: req.body.filesign,
        signingRequest: req.body.filesign
          ? canonicalRequest("repair", req.body)
          : undefined,
        signingRoditId: roditIdOf(req),
      });
      res.json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
      });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/batch", (req, res, next) => {
    try {
      const batchJunk = Object.keys(req.body ?? {}).filter(
        (k) => !BATCH_BODY_FIELDS.has(k) && !k.startsWith("x-"),
      );
      if (batchJunk.length) {
        throw new GateError(
          "invalid_field",
          `unknown field(s): ${batchJunk.join(", ")} — batch body allows only: ${[...BATCH_BODY_FIELDS].join(", ")}; put create/patch fields inside ops[] (e.g. ops[].create_work beneficiary/team/summary) or ops[].fields`,
          400,
        );
      }
      const ops = (Array.isArray(req.body?.ops) ? req.body.ops : []).map(
        (o: Record<string, unknown>) => ({
          ...o,
          fields: normalizeFields(o.fields as Record<string, unknown>),
        }),
      );
      const out = service.batch(
        actorOf(req),
        {
          id: req.body?.id || undefined,
          ops,
          confirm_empty: req.body?.confirm_empty,
        },
        baseShaOf(req),
        req.body?.filesign
          ? {
              filesign: req.body.filesign,
              request: canonicalRequest("transact", req.body),
              signingRoditId: roditIdOf(req),
            }
          : undefined,
        req.body?.if_match,
      );
      res.json({
        tip: out.sha,
        piece: publicPiece(out.doc),
        warnings: out.warnings,
        applied: out.applied,
        ...(out.dup_scan ? { dup_scan: out.dup_scan } : {}),
      });
    } catch (e) {
      next(e);
    }
  });

  // JSON catch-all 404 (I-3/I-5): no unmatched API route may ever answer with
  // Express's HTML error page — agents parse the error envelope, not HTML.
  app.use((req: Request, res: Response) => {
    sendError(res, {
      statusCode: 404,
      requestId: (req as Authed).requestId || ensureRequestId(),
      code: "NOT_FOUND",
      message: `no route: ${req.method} ${req.originalUrl ?? req.url ?? ""}`,
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (req as Authed).requestId || ensureRequestId();
    // Malformed JSON body: a client mistake (400 INVALID_FIELD), never a 500.
    if (
      err instanceof SyntaxError &&
      "body" in err &&
      (err as { type?: string }).type === "entity.parse.failed"
    ) {
      sendError(res, {
        statusCode: 400,
        requestId,
        code: "INVALID_FIELD",
        message:
          "request body is not valid JSON for content-type: application/json — send a well-formed JSON body",
      });
      return;
    }
    if (err instanceof GateError) {
      if (err.status >= 500) {
        logger.error(
          "Gate error",
          {
            component: "API",
            requestId,
            operation: "http.gate",
            sourceId: "http/app",
            result: "error",
            resultText: err.message,
          },
          err,
        );
      } else {
        logger.warn("Request rejected", {
          component: "API",
          requestId,
          operation: "http.gate",
          sourceId: "http/app",
          result: "failure",
          resultText: err.message,
          code: err.code,
        });
      }
      sendGateError(res, err, requestId);
      return;
    }
    logger.error(
      "Unhandled error",
      {
        component: "API",
        requestId,
        operation: "http.unhandled",
        sourceId: "http/app",
        result: "error",
        resultText: err instanceof Error ? err.message : String(err),
      },
      err,
    );
    sendError(res, {
      statusCode: 500,
      requestId,
      code: "INTERNAL_ERROR",
      message: "internal error",
    });
  });

  return app;
}
