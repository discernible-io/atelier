import path from "node:path";
/**
 * MCP server — same ops as HTTP (+ skill/openapi discovery). Auth via ATELIER_MCP_*.
 * Catalog: ./catalog.ts (aligned with swagger x-mcp-tool). No run_git.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  type AuthConfig,
  authenticate,
  loadAuthFromConfig,
} from "../auth/users.js";
import { loadConfig } from "../config.js";
import { canonicalEventRequest, canonicalRequest } from "../docs/filesign.js";
import {
  LIST_SORT_FIELDS,
  listIncludes,
  parseListPiecesQuery,
} from "../docs/query.js";
import { type FeedScope, feedHealth } from "../feed/project.js";
import { feedProjectionWithWait } from "../feed/wait.js";
import { FeedCommitWaiters } from "../feed/waiters.js";
import { parseWatchesUpdate, publicWatches } from "../feed/watches.js";
import { hexPushSecretToWhsec } from "../feed/webhook-sign.js";
import { createRepoStore } from "../git/forge.js";
import { openApiSpec } from "../http/openapi.js";
import {
  SKILL_VERSION,
  buildAtelierSkillMarkdown,
} from "../http/skill-content.js";
import { logger } from "../logging/logger.js";
import { AtelierService, publicListPiece, publicPiece } from "../service.js";
import { WatchStore } from "../store/watches.js";
import { GateError } from "../types.js";
import { MCP_TOOL_CATALOG } from "./catalog.js";

function bootService(): {
  service: AtelierService;
  actor: string;
  auth: AuthConfig;
  watches: WatchStore;
  feedWaiters: FeedCommitWaiters;
} {
  const cfg = loadConfig();
  const store = createRepoStore(cfg);
  store.initIfNeeded();
  const auth = loadAuthFromConfig(cfg);
  try {
    store.writeUsersAllowlist(auth.users);
  } catch {
    /* ignore */
  }
  const watches = new WatchStore(path.join(cfg.dataRoot, "watches"));
  const repairActors = cfg.repairActors
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const service = new AtelierService(store, {
    requireBaseSha: cfg.requireBaseSha,
    auth,
    idempotencyDir: cfg.idempotencyDir,
    watches,
    ...(repairActors.length ? { repairActors } : {}),
  });
  // Own-process wake bridge for the shared feed wait loop: commits made via
  // this MCP session wake its long-polls directly. Commits landing in the
  // HTTP process are still caught by the first-slice tip probe + sync.
  const feedWaiters = new FeedCommitWaiters();
  store.onCommit = () => feedWaiters.notify();
  try {
    service.ensureWorkflowMirror("atelier", service.tip() || "");
    service.ensureGateChangelog("atelier", service.tip() || "");
  } catch {
    /* ignore */
  }
  try {
    const all = service.listAll();
    const closed = new Set(
      all
        .filter((p) => p.frontmatter.status === "Closed")
        .map((p) => p.frontmatter.id),
    );
    const known = new Set(all.map((p) => p.frontmatter.id));
    watches.pruneClosedPiecesSync((id) => closed.has(id) || !known.has(id));
  } catch {
    /* ignore */
  }

  const actor = cfg.mcp.actor ?? "";
  const key = cfg.mcp.apiKey ?? "";
  if (!actor || !key) {
    logger.error("MCP auth env missing", {
      component: "MCP",
      operation: "startup.auth",
      sourceId: "mcp/server",
      result: "failure",
      resultText: "ATELIER_MCP_ACTOR and ATELIER_MCP_API_KEY required",
    });
    process.exit(1);
  }
  try {
    const res = authenticate(auth, `Bearer ${key}`);
    if (res.actor !== actor) {
      logger.error("MCP actor mismatch", {
        component: "MCP",
        operation: "startup.auth",
        sourceId: "mcp/server",
        result: "failure",
        resultText: `API key maps to ${res.actor}, not ${actor}`,
      });
      process.exit(1);
    }
  } catch (e) {
    logger.error(
      "MCP auth failed",
      {
        component: "MCP",
        operation: "startup.auth",
        sourceId: "mcp/server",
        result: "failure",
        resultText: e instanceof Error ? e.message : String(e),
      },
      e,
    );
    process.exit(1);
  }

  return {
    service,
    actor,
    auth,
    watches,
    feedWaiters,
  };
}

function toolError(e: unknown) {
  if (e instanceof GateError) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: { code: e.code.toUpperCase(), message: e.message },
          }),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          error: {
            code: "INTERNAL_ERROR",
            message: e instanceof Error ? e.message : String(e),
          },
        }),
      },
    ],
    isError: true,
  };
}

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function desc(name: string, fallback: string): string {
  return MCP_TOOL_CATALOG.find((e) => e.name === name)?.description ?? fallback;
}

async function main() {
  const { service, actor, auth, watches, feedWaiters } = bootService();
  const server = new McpServer({ name: "atelier", version: SKILL_VERSION });

  server.tool("skill", desc("skill", "Agent skill playbook"), {}, async () =>
    ok({
      markdown: buildAtelierSkillMarkdown(),
      contentType: "text/markdown",
    }),
  );

  server.tool("openapi", desc("openapi", "OpenAPI contract"), {}, async () =>
    ok(openApiSpec),
  );

  server.tool("tip", desc("tip", "Current tip"), {}, async () =>
    ok({ sha: service.tip() }),
  );

  server.tool(
    "list",
    desc("list", "List pieces"),
    {
      kind: z.enum(["work", "team", "workflow"]).optional(),
      owner: z.string().optional(),
      status: z.enum(["Open", "Closed"]).optional(),
      close_reason: z
        .enum([
          "Succeeded",
          "Communicated",
          "Abandoned",
          "Duplicated",
          "Success",
          "Completed",
          "Authoritative",
          "",
        ])
        .optional(),
      team: z.string().optional(),
      beneficiary: z.string().optional(),
      rodit_id: z.string().optional(),
      approved_by: z.string().optional(),
      due_date: z.string().optional(),
      due_before: z.string().optional(),
      due_after: z.string().optional(),
      time: z.string().optional(),
      time_before: z.string().optional(),
      time_after: z.string().optional(),
      time_set: z.union([z.boolean(), z.string()]).optional(),
      scope_set: z.union([z.boolean(), z.string()]).optional(),
      scope: z.string().optional(),
      owner_set: z.union([z.boolean(), z.string()]).optional(),
      due_date_set: z.union([z.boolean(), z.string()]).optional(),
      peer_card: z.union([z.boolean(), z.string()]).optional(),
      event: z
        .enum([
          "create",
          "claim",
          "handover",
          "patch",
          "success",
          "complete",
          "abandon",
          "duplicate",
          "communicate",
          "unsatisfactory",
        ])
        .optional(),
      q: z.string().max(200).optional(),
      include: z
        .union([
          z.enum(["notes", "events"]),
          z.array(z.enum(["notes", "events"])),
          z.string(),
        ])
        .optional(),
      sort: z.enum(LIST_SORT_FIELDS).optional(),
      order: z.enum(["asc", "desc"]).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async (input) => {
      try {
        const query = parseListPiecesQuery(input as Record<string, unknown>);
        const page = service.listPage(query);
        const members = service.memberIndex();
        const include = {
          notes: listIncludes(query, "notes"),
          events: listIncludes(query, "events"),
        };
        return ok({
          tip: service.tip(),
          query,
          total: page.total,
          truncated: page.truncated,
          ...(page.next !== undefined ? { next: page.next } : {}),
          pieces: page.pieces.map((d) => ({
            ...publicListPiece(d, include),
            ...(query.q !== undefined
              ? { rev: service.revOfPath(d.path) }
              : {}),
            team_gated: service.isTeamGated(actor, d.frontmatter, members),
            ...(service.custodyOnly(d.frontmatter)
              ? { custody_only: true }
              : {}),
            warnings: service.pieceWarnings(d),
          })),
          broken: service.listBroken(),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "read",
    desc("read", "Read piece"),
    { id: z.string(), at: z.string().optional() },
    async ({ id, at }) => {
      try {
        if (at) {
          const result = service.getAt(id, at);
          if (!result) {
            return toolError(
              new GateError(
                "not_found",
                `piece ${id} did not exist at ${at}`,
                404,
              ),
            );
          }
          return ok({
            tip: service.tip(),
            at: result.at,
            piece: publicPiece(result.doc),
            signature: service.pieceSignature(result.doc.path, result.at),
            warnings: service.pieceWarnings(result.doc),
          });
        }
        const doc = service.get(id);
        return ok({
          tip: service.tip(),
          piece: { ...publicPiece(doc), rev: service.revOfPath(doc.path) },
          signature: service.pieceSignature(doc.path),
          warnings: service.pieceWarnings(doc),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "diff",
    desc("diff", "Piece diff between commits"),
    { id: z.string(), from: z.string(), to: z.string() },
    async ({ id, from, to }) => {
      try {
        const out = service.diff(id, from, to);
        return ok({ tip: service.tip(), path: out.path, diff: out.diff });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "history",
    desc("history", "History"),
    {
      id: z.string(),
      limit: z.number().int().min(1).max(100).optional(),
      before: z.string().optional(),
    },
    async ({ id, limit, before }) => {
      try {
        const lim = Math.max(1, Math.min(limit ?? 20, 100));
        const hist = service.history(id, lim, before);
        return ok({
          tip: service.tip(),
          ...hist,
          ...(before ? { before } : {}),
          ...(hist.commits.length >= lim
            ? { next_before: hist.commits[hist.commits.length - 1].sha }
            : {}),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "workflow_drift",
    desc("workflow_drift", "Workflow drift"),
    {},
    async () =>
      ok({ tip: service.tip(), findings: service.checkWorkflowDrift() }),
  );

  server.tool(
    "create_team",
    desc("create_team", "Create team"),
    {
      name: z.string(),
      beneficiary: z.string(),
      summary: z.string().optional(),
      success_criteria: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.createTeam(actor, {
          name: input.name,
          beneficiary: input.beneficiary,
          summary: input.summary ?? "",
          successCriteria: input.success_criteria,
          base_sha: input.base_sha,
          owner: input.owner,
          idempotency_key: input.idempotency_key,
          filesign: input.filesign,
          signingRequest: input.filesign
            ? canonicalRequest("create_team", {
                ...input,
                filesign: undefined,
              })
            : undefined,
        });
        return ok({ tip: out.sha, piece: publicPiece(out.doc) });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "join_team",
    desc("join_team", "Join team (self)"),
    {
      id: z.string(),
      base_sha: z.string(),
    },
    async ({ id, base_sha }) => {
      try {
        const out = service.joinTeam(actor, id, base_sha);
        return ok({ tip: out.sha, piece: publicPiece(out.doc) });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "create_work",
    desc("create_work", "Create work"),
    {
      beneficiary: z.string(),
      team: z.string().optional(),
      summary: z.string(),
      success_criteria: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      due_date: z.string().nullable().optional(),
      time: z.string().nullable().optional(),
      scope: z.string().nullable().optional(),
      inspired_by: z.string().nullable().optional(),
      notes: z.string().optional(),
      links: z.string().optional(),
      id: z.string().optional(),
      peer_card: z.boolean().optional(),
      replace_peer_card: z.boolean().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.createWork(actor, {
          beneficiary: input.beneficiary,
          team: input.team,
          summary: input.summary,
          successCriteria: input.success_criteria,
          base_sha: input.base_sha,
          owner: input.owner,
          due_date: input.due_date,
          time: input.time,
          scope: input.scope,
          inspired_by: input.inspired_by,
          notes: input.notes,
          links: input.links,
          id: input.id,
          peer_card: input.peer_card === true,
          replace_peer_card: input.replace_peer_card === true,
          idempotency_key: input.idempotency_key,
          filesign: input.filesign,
          signingRequest: input.filesign
            ? canonicalRequest("create_work", {
                ...input,
                filesign: undefined,
              })
            : undefined,
        });
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
          ...(out.dup_scan ? { dup_scan: out.dup_scan } : {}),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "claim",
    desc("claim", "Claim work"),
    {
      id: z.string(),
      due_date: z.string(),
      base_sha: z.string(),
      if_match: z.string().optional(),
      filesign: z.string().optional(),
    },
    async ({ id, due_date, base_sha, if_match, filesign }) => {
      try {
        const out = service.claim(
          actor,
          id,
          due_date,
          base_sha,
          {
            filesign,
            request: filesign
              ? canonicalRequest("claim", {
                  id,
                  due_date,
                  base_sha,
                  ...(if_match !== undefined ? { if_match } : {}),
                })
              : undefined,
          },
          if_match,
        );
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "patch_work",
    desc("patch_work", "Patch work"),
    {
      id: z.string(),
      base_sha: z.string(),
      if_match: z.string().optional(),
      owner: z.string().optional(),
      beneficiary: z.string().optional(),
      team: z.string().optional(),
      due_date: z.string().nullable().optional(),
      time: z.string().nullable().optional(),
      scope: z.string().nullable().optional(),
      approved_by: z.string().nullable().optional(),
      rodit_id: z.string().optional(),
      inspired_by: z.string().nullable().optional(),
      summary: z.string().optional(),
      success_criteria: z.string().optional(),
      notes: z.string().optional(),
      links: z.string().optional(),
      confirm_empty: z.boolean().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        // PATCH asymmetry: path `id` is not in the canonical body (HTTP parity).
        const { id, filesign, ...patchBody } = input;
        const out = service.patch(actor, {
          id,
          base_sha: input.base_sha,
          if_match: input.if_match,
          owner: input.owner,
          beneficiary: input.beneficiary,
          team: input.team,
          due_date: input.due_date,
          time: input.time,
          scope: input.scope,
          approved_by: input.approved_by,
          rodit_id: input.rodit_id,
          inspired_by: input.inspired_by,
          summary: input.summary,
          successCriteria: input.success_criteria,
          notes: input.notes,
          links: input.links,
          confirm_empty: input.confirm_empty,
          idempotency_key: input.idempotency_key,
          filesign,
          signingRequest: filesign
            ? canonicalRequest("patch", patchBody)
            : undefined,
        });
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "event",
    desc("event", "Status event"),
    {
      id: z.string(),
      type: z.enum([
        "success",
        "complete",
        "abandon",
        "duplicate",
        "communicate",
        "unsatisfactory",
      ]),
      base_sha: z.string(),
      if_match: z.string().optional(),
      duplicate_of: z.string().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.event(
          actor,
          input.id,
          input.type,
          input.base_sha,
          input.duplicate_of,
          input.idempotency_key,
          input.filesign
            ? {
                filesign: input.filesign,
                // HTTP parity: path id excluded; type is signed (binds transition).
                request: canonicalEventRequest(input.type, {
                  base_sha: input.base_sha,
                  ...(input.if_match !== undefined
                    ? { if_match: input.if_match }
                    : {}),
                  ...(input.duplicate_of
                    ? { duplicate_of: input.duplicate_of }
                    : {}),
                  ...(input.idempotency_key
                    ? { idempotency_key: input.idempotency_key }
                    : {}),
                }),
              }
            : undefined,
          input.if_match,
        );
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "batch",
    desc("batch", "Several changes, one commit (THE mutation path)"),
    {
      ops: z.array(
        z.object({
          op: z.enum(["create_work", "claim", "patch", "event"]),
          due_date: z.string().optional(),
          time: z.string().nullable().optional(),
          scope: z.string().nullable().optional(),
          type: z
            .enum([
              "success",
              "complete",
              "abandon",
              "duplicate",
              "communicate",
              "unsatisfactory",
            ])
            .optional(),
          duplicate_of: z.string().optional(),
          text: z.string().optional(),
          // Flat op-level keys (HTTP parity); nested fields wins on conflict.
          beneficiary: z.string().optional(),
          team: z.string().optional(),
          summary: z.string().optional(),
          success_criteria: z.string().optional(),
          notes: z.string().optional(),
          links: z.string().optional(),
          owner: z.string().optional(),
          inspired_by: z.string().optional(),
          id: z.string().optional(),
          peer_card: z.boolean().optional(),
          replace_peer_card: z.boolean().optional(),
          if_match: z.string().optional(),
          fields: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
      id: z.string().optional(),
      base_sha: z.string().optional(),
      expected_version: z.string().optional(),
      if_match: z.string().optional(),
      confirm_empty: z.boolean().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const ops = input.ops.map((o) => {
          const f = (o.fields ?? {}) as Record<string, unknown>;
          const nestedFields =
            o.op === "create_work" || o.op === "patch"
              ? {
                  fields: {
                    owner: f.owner as string | undefined,
                    beneficiary: f.beneficiary as string | undefined,
                    team: f.team as string | undefined,
                    due_date: f.due_date as string | null | undefined,
                    time: f.time as string | null | undefined,
                    scope: f.scope as string | null | undefined,
                    approved_by: f.approved_by as string | null | undefined,
                    inspired_by: f.inspired_by as string | null | undefined,
                    summary: f.summary as string | undefined,
                    successCriteria: (f.success_criteria ??
                      f.successCriteria) as string | undefined,
                    notes: f.notes as string | undefined,
                    links: f.links as string | undefined,
                    id: f.id as string | undefined,
                    peer_card: f.peer_card as boolean | undefined,
                    replace_peer_card: f.replace_peer_card as
                      | boolean
                      | undefined,
                  },
                }
              : {};
          return {
            op: o.op,
            due_date: o.due_date,
            time: o.time,
            scope: o.scope,
            type: o.type,
            duplicate_of: o.duplicate_of,
            text: o.text,
            // Flat keys pass through for batchOpFields (HTTP parity).
            ...(o.beneficiary !== undefined
              ? { beneficiary: o.beneficiary }
              : {}),
            ...(o.team !== undefined ? { team: o.team } : {}),
            ...(o.summary !== undefined ? { summary: o.summary } : {}),
            ...(o.success_criteria !== undefined
              ? { success_criteria: o.success_criteria }
              : {}),
            ...(o.notes !== undefined ? { notes: o.notes } : {}),
            ...(o.links !== undefined ? { links: o.links } : {}),
            ...(o.owner !== undefined ? { owner: o.owner } : {}),
            ...(o.scope !== undefined ? { scope: o.scope } : {}),
            ...(o.inspired_by !== undefined
              ? { inspired_by: o.inspired_by }
              : {}),
            ...(o.id !== undefined ? { id: o.id } : {}),
            ...(o.peer_card !== undefined ? { peer_card: o.peer_card } : {}),
            ...(o.replace_peer_card !== undefined
              ? { replace_peer_card: o.replace_peer_card }
              : {}),
            ...(o.if_match !== undefined ? { if_match: o.if_match } : {}),
            ...nestedFields,
          };
        });
        const out = service.batch(
          actor,
          { id: input.id, ops, confirm_empty: input.confirm_empty },
          input.base_sha ?? input.expected_version ?? "",
          input.filesign
            ? {
                filesign: input.filesign,
                request: canonicalRequest("transact", {
                  ...input,
                  filesign: undefined,
                }),
              }
            : undefined,
          input.if_match,
        );
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
          applied: out.applied,
          ...(out.touched ? { touched: out.touched } : {}),
          ...(out.dup_scan ? { dup_scan: out.dup_scan } : {}),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "feed",
    desc("feed", "Change feed since cursor (tail on bootstrap)"),
    {
      since: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      wait: z.number().int().min(1).max(30).optional(),
    },
    async (input) => {
      try {
        const scope: FeedScope = "mine";
        const sinceSha = input.since?.trim() || undefined;
        // Shared projection + wait path (2.8.1): the route and this tool had
        // drifted (route wake-driven, tool 400ms polling). Same helper now,
        // with this process's own wake bridge + heal-before-announce parity.
        const out = await feedProjectionWithWait({
          store: service.repo,
          docs: () => service.listAll(),
          actor,
          watches: watches.get(actor),
          query: { sinceSha, scope, limit: input.limit ?? 50 },
          waitSec: input.wait,
          wake: feedWaiters,
          reconcile: () => service.repo.reconcile(),
        });
        return ok({
          tip: service.tip(),
          events: out.events,
          next: out.next,
          ...(out.rewind
            ? {
                rewind: true,
                cursor_invalid: true,
                oldest_available: out.rewind.oldest_available,
              }
            : {}),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "feed_health",
    desc(
      "feed_health",
      "Feed self-observation: projection completeness (doc_changes == events_projected when healthy)",
    ),
    {},
    async () => {
      try {
        return ok(feedHealth(service.repo, service.listAll(), actor));
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "watches",
    desc("watches", "Show your feed watches"),
    {},
    async () => {
      const w = watches.get(actor);
      return ok({
        actor,
        watches: publicWatches(w, watches.hasSecret(actor)),
      });
    },
  );

  server.tool(
    "watch",
    desc("watch", "Set feed watches"),
    {
      pieces: z.array(z.string()).optional(),
      teams: z.array(z.string()).optional(),
      prefixes: z.array(z.string()).optional(),
      prune_closed: z.boolean().optional(),
      confirm_wipe: z.boolean().optional(),
      push_webhook_url: z.string().optional(),
      push_mode: z.enum(["rodit", "standard-webhooks"]).optional(),
      /** @deprecated Use push_webhook_url. */
      push_endpoint: z.string().optional(),
      rotate_push_secret: z.boolean().optional(),
      clear_push_secret: z.boolean().optional(),
    },
    async (input) => {
      try {
        const webhook =
          input.push_webhook_url?.trim() || input.push_endpoint?.trim();
        const parsed = parseWatchesUpdate(
          service,
          {
            pieces: input.pieces,
            teams: input.teams,
            prefixes: input.prefixes,
            push:
              webhook || input.push_mode
                ? {
                    ...(webhook ? { webhook_url: webhook } : {}),
                    ...(input.push_mode ? { mode: input.push_mode } : {}),
                  }
                : undefined,
            rotate_push_secret: input.rotate_push_secret,
            clear_push_secret: input.clear_push_secret,
          },
          { knownActors: new Set(auth.users) },
        );
        if (input.prune_closed === true) {
          parsed.watches.pieces = parsed.watches.pieces.filter((id) => {
            try {
              return service.get(id).frontmatter.status !== "Closed";
            } catch {
              return false;
            }
          });
        }
        const cur = watches.get(actor) as {
          pieces?: string[];
          teams?: string[];
          prefixes?: string[];
        };
        const totalEntries =
          (cur.pieces?.length ?? 0) +
          (cur.teams?.length ?? 0) +
          (cur.prefixes?.length ?? 0);
        const nextAny =
          (parsed.watches.pieces?.length ?? 0) > 0 ||
          (parsed.watches.teams?.length ?? 0) > 0 ||
          (parsed.watches.prefixes?.length ?? 0) > 0;
        if (totalEntries >= 1 && !nextAny && input.confirm_wipe !== true) {
          throw new GateError(
            "destructive_write",
            "this PUT would clear ALL of your existing watches (pieces/teams/prefixes) — resend with confirm_wipe: true if intended, or send only the fields you want to change",
            400,
          );
        }
        const saved = await watches.set(actor, parsed.watches);
        if (parsed.clearPushSecret) await watches.clearSecret(actor);
        const pushSecret = parsed.rotatePushSecret
          ? await watches.rotateSecret(actor)
          : undefined;
        return ok({
          actor,
          watches: publicWatches(saved, watches.hasSecret(actor)),
          ...(pushSecret
            ? {
                push_secret: pushSecret,
                push_secret_whsec: hexPushSecretToWhsec(pushSecret),
              }
            : {}),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "attestations",
    desc("attestations", "Verify doc signatures"),
    {
      id: z.string(),
      limit: z.number().int().min(1).max(200).optional(),
      before: z.string().optional(),
    },
    async ({ id, limit, before }) => {
      try {
        return ok({
          tip: service.tip(),
          ...service.attestations(id, limit ?? 50, before),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "repair",
    desc("repair", "Operator ownership repair"),
    {
      id: z.string(),
      action: z.enum(["repoint", "restore_team", "reassign_team_owner"]),
      reason: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      team: z.string().optional(),
      beneficiary: z.string().optional(),
      if_match: z.string().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const { filesign, ...repairBody } = input;
        const out = service.repair(actor, {
          ...repairBody,
          filesign,
          signingRequest: filesign
            ? canonicalRequest("repair", repairBody)
            : undefined,
        });
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "filesign_verify",
    desc("filesign_verify", "Dry-run signature check"),
    {
      op: z.enum([
        "create_work",
        "create_team",
        "claim",
        "patch",
        "event",
        "transact",
        "repair",
      ]),
      body: z.record(z.string(), z.unknown()),
      // Optional: omit for unsigned dry-run (canonical_request + hash).
      // Object package or base64url/JSON string — same as HTTP.
      filesign: z
        .union([z.string(), z.record(z.string(), z.unknown())])
        .optional(),
    },
    async (input) => {
      try {
        return ok(
          service.verifyFilesign(actor, {
            ...input.body,
            op: input.op,
            ...(input.filesign !== undefined
              ? { filesign: input.filesign }
              : {}),
          }),
        );
      } catch (e) {
        return toolError(e);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("atelier MCP server on stdio", {
    component: "MCP",
    operation: "startup.listen",
    result: "success",
    tools: MCP_TOOL_CATALOG.map((e) => e.name),
  });
}

main().catch((e) => {
  logger.error(
    "MCP fatal",
    {
      component: "MCP",
      operation: "startup",
      sourceId: "mcp/server",
      result: "error",
      resultText: e instanceof Error ? e.message : String(e),
    },
    e,
  );
  process.exit(1);
});
