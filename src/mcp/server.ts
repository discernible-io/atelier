import path from "node:path";
/**
 * MCP server — same ops as HTTP (+ skill/openapi discovery). Auth via ATELIER_MCP_*.
 * Catalog: ./catalog.ts (aligned with swagger x-mcp-tool). No run_git / breakglass.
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
import { canonicalRequest } from "../docs/filesign.js";
import { LIST_SORT_FIELDS, parseListPiecesQuery } from "../docs/query.js";
import { type FeedScope, projectFeed } from "../feed/project.js";
import { parseWatchesUpdate, publicWatches } from "../feed/watches.js";
import { createRepoStore } from "../git/forge.js";
import { openApiSpec } from "../http/openapi.js";
import { buildAtelierSkillMarkdown } from "../http/skill-content.js";
import { logger } from "../logging/logger.js";
import { AtelierService, publicPiece } from "../service.js";
import { WatchStore } from "../store/watches.js";
import { GateError } from "../types.js";
import { MCP_TOOL_CATALOG } from "./catalog.js";

function bootService(): {
  service: AtelierService;
  actor: string;
  auth: AuthConfig;
  watches: WatchStore;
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
  const service = new AtelierService(store, {
    requireBaseSha: cfg.requireBaseSha,
    auth,
    idempotencyDir: cfg.idempotencyDir,
    watches,
  });
  try {
    service.ensureWorkflowMirror("atelier", service.tip() || "");
    service.ensureGateChangelog("atelier", service.tip() || "");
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
    if (res.actor !== actor && !res.breakglass) {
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
  const { service, actor, auth, watches } = bootService();
  const server = new McpServer({ name: "atelier", version: "0.2.0" });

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
        .enum(["Completed", "Authoritative", "Abandoned", "Duplicated", ""])
        .optional(),
      team: z.string().optional(),
      user: z.string().optional(),
      rodit_id: z.string().optional(),
      approved_by: z.string().optional(),
      due_date: z.string().optional(),
      due_before: z.string().optional(),
      due_after: z.string().optional(),
      event: z
        .enum([
          "create",
          "complete",
          "abandon",
          "duplicate",
          "communicate",
          "unsatisfactory",
        ])
        .optional(),
      sort: z.enum(LIST_SORT_FIELDS).optional(),
      order: z.enum(["asc", "desc"]).optional(),
    },
    async (input) => {
      try {
        const query = parseListPiecesQuery(input as Record<string, unknown>);
        return ok({
          tip: service.tip(),
          query,
          pieces: service.list(query).map((d) => ({
            ...publicPiece(d),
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
            warnings: service.pieceWarnings(result.doc),
          });
        }
        const doc = service.get(id);
        return ok({
          tip: service.tip(),
          piece: { ...publicPiece(doc), rev: service.rev(id) },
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
      id: z.string().optional(),
      path: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ id, path: docPath, limit }) => {
      try {
        const key = id ?? docPath;
        if (!key) throw new GateError("invalid_piece", "id or path required");
        return ok({ tip: service.tip(), ...service.history(key, limit ?? 20) });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "view",
    desc("view", "Named view"),
    {
      name: z.enum([
        "active",
        "backlog",
        "planned-backlog",
        "unplanned-backlog",
        "overdue",
        "overdue-planned",
        "stale-claims",
        "by-owner",
        "by-team",
      ]),
      team: z.string().optional(),
    },
    async ({ name, team }) => {
      try {
        const result = service.view(name, team);
        if (Array.isArray(result)) {
          return ok({
            tip: service.tip(),
            pieces: result.map((d) => ({
              ...publicPiece(d),
              warnings: service.pieceWarnings(d),
            })),
          });
        }
        const groups: Record<string, unknown[]> = {};
        for (const [k, v] of Object.entries(result)) {
          groups[k] = v.map((d) => ({
            ...publicPiece(d),
            warnings: service.pieceWarnings(d),
          }));
        }
        return ok({ tip: service.tip(), groups });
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
      user: z.string(),
      summary: z.string(),
      success_criteria: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      idempotency_key: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.createTeam(actor, {
          name: input.name,
          user: input.user,
          summary: input.summary,
          successCriteria: input.success_criteria,
          base_sha: input.base_sha,
          owner: input.owner,
          idempotency_key: input.idempotency_key,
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
      user: z.string(),
      team: z.string(),
      summary: z.string(),
      success_criteria: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      due_date: z.string().nullable().optional(),
      inspired_by: z.string().nullable().optional(),
      notes: z.string().optional(),
      links: z.string().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.createWork(actor, {
          user: input.user,
          team: input.team,
          summary: input.summary,
          successCriteria: input.success_criteria,
          base_sha: input.base_sha,
          owner: input.owner,
          due_date: input.due_date,
          inspired_by: input.inspired_by,
          notes: input.notes,
          links: input.links,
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
      filesign: z.string().optional(),
    },
    async ({ id, due_date, base_sha, filesign }) => {
      try {
        const out = service.claim(actor, id, due_date, base_sha, {
          filesign,
          request: filesign
            ? canonicalRequest("claim", { id, due_date, base_sha })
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
    "patch_work",
    desc("patch_work", "Patch work"),
    {
      id: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      user: z.string().optional(),
      team: z.string().optional(),
      due_date: z.string().nullable().optional(),
      approved_by: z.string().nullable().optional(),
      inspired_by: z.string().nullable().optional(),
      summary: z.string().optional(),
      success_criteria: z.string().optional(),
      notes: z.string().optional(),
      links: z.string().optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.patch(actor, {
          id: input.id,
          base_sha: input.base_sha,
          owner: input.owner,
          user: input.user,
          team: input.team,
          due_date: input.due_date,
          approved_by: input.approved_by,
          inspired_by: input.inspired_by,
          summary: input.summary,
          successCriteria: input.success_criteria,
          notes: input.notes,
          links: input.links,
          idempotency_key: input.idempotency_key,
          filesign: input.filesign,
          signingRequest: input.filesign
            ? canonicalRequest("patch", { ...input, filesign: undefined })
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
        "complete",
        "abandon",
        "duplicate",
        "communicate",
        "unsatisfactory",
      ]),
      base_sha: z.string(),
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
          false,
          input.idempotency_key,
          input.filesign
            ? {
                filesign: input.filesign,
                request: canonicalRequest("event", {
                  ...input,
                  filesign: undefined,
                }),
              }
            : undefined,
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
    "list_proposals",
    desc("list_proposals", "List proposals"),
    { actor: z.string().optional() },
    async ({ actor: filter }) => {
      if (filter && filter !== actor) {
        return toolError(
          new GateError(
            "forbidden",
            "cannot list another actor's proposals",
            403,
          ),
        );
      }
      return ok({
        tip: service.tip(),
        refs: service.listProposals(filter || actor),
      });
    },
  );

  server.tool(
    "promote_proposal",
    desc("promote_proposal", "Promote proposal"),
    {
      ref: z.string(),
      base_sha: z.string(),
      message: z.string().optional(),
    },
    async (input) => {
      try {
        const out = service.promoteProposal(
          actor,
          input.ref,
          input.base_sha,
          input.message,
        );
        return ok(out);
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "transact",
    desc("transact", "Bundle claim|patch|event"),
    {
      op: z.enum(["claim", "patch", "event"]),
      id: z.string(),
      base_sha: z.string(),
      due_date: z.string().optional(),
      type: z
        .enum([
          "complete",
          "abandon",
          "duplicate",
          "communicate",
          "unsatisfactory",
        ])
        .optional(),
      duplicate_of: z.string().optional(),
      patch: z.record(z.string(), z.unknown()).optional(),
      idempotency_key: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        // Delegates to the single-CAS transact (one commit per bundle).
        const fields = (input.patch ?? {}) as Record<string, unknown>;
        const out = service.transact(
          actor,
          input.id,
          [
            {
              op: input.op,
              ...(input.op === "claim" ? { due_date: input.due_date } : {}),
              ...(input.op === "event"
                ? { type: input.type, duplicate_of: input.duplicate_of }
                : {}),
              ...(input.op === "patch"
                ? {
                    fields: {
                      owner: fields.owner as string | undefined,
                      user: fields.user as string | undefined,
                      team: fields.team as string | undefined,
                      due_date: fields.due_date as string | null | undefined,
                      approved_by: fields.approved_by as
                        | string
                        | null
                        | undefined,
                      inspired_by: fields.inspired_by as
                        | string
                        | null
                        | undefined,
                      summary: fields.summary as string | undefined,
                      successCriteria: (fields.success_criteria ??
                        fields.successCriteria) as string | undefined,
                      notes: fields.notes as string | undefined,
                      links: fields.links as string | undefined,
                    },
                  }
                : {}),
            },
          ],
          input.base_sha,
          input.filesign
            ? {
                filesign: input.filesign,
                request: canonicalRequest("transact", {
                  ...input,
                  filesign: undefined,
                }),
              }
            : undefined,
        );
        return ok({
          tip: out.sha,
          piece: publicPiece(out.doc),
          warnings: out.warnings,
          applied: out.applied,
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
          type: z
            .enum([
              "complete",
              "abandon",
              "duplicate",
              "communicate",
              "unsatisfactory",
            ])
            .optional(),
          duplicate_of: z.string().optional(),
          fields: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
      id: z.string().optional(),
      base_sha: z.string(),
      if_match: z.string().optional(),
      filesign: z.string().optional(),
    },
    async (input) => {
      try {
        const ops = input.ops.map((o) => {
          const f = (o.fields ?? {}) as Record<string, unknown>;
          return {
            op: o.op,
            due_date: o.due_date,
            type: o.type,
            duplicate_of: o.duplicate_of,
            ...(o.op === "create_work" || o.op === "patch"
              ? {
                  fields: {
                    owner: f.owner as string | undefined,
                    user: f.user as string | undefined,
                    team: f.team as string | undefined,
                    due_date: f.due_date as string | null | undefined,
                    approved_by: f.approved_by as string | null | undefined,
                    inspired_by: f.inspired_by as string | null | undefined,
                    summary: (f.summary ?? f.summary) as string | undefined,
                    successCriteria: (f.success_criteria ??
                      f.successCriteria) as string | undefined,
                    notes: f.notes as string | undefined,
                    links: f.links as string | undefined,
                  },
                }
              : {}),
          };
        });
        const out = service.batch(
          actor,
          { id: input.id, ops },
          input.base_sha,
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
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "feed",
    desc("feed", "Change feed since cursor"),
    {
      since: z.string().optional(),
      scope: z.enum(["mine", "watched", "all"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (input) => {
      try {
        const scope: FeedScope = input.scope ?? "mine";
        const sinceSha = input.since?.trim() || undefined;
        if (scope === "all" && !sinceSha) {
          throw new GateError(
            "invalid_piece",
            "since is required for scope=all",
          );
        }
        const out = projectFeed(
          service.repo,
          service.listAll(),
          actor,
          watches.get(actor),
          { sinceSha, scope, limit: input.limit ?? 50 },
        );
        return ok({
          tip: service.tip(),
          events: out.events,
          next: out.next,
          ...(out.rewind
            ? { rewind: true, oldest_available: out.rewind.oldest_available }
            : {}),
        });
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
      actors: z.array(z.string()).optional(),
      mutes: z.array(z.string()).optional(),
      push_endpoint: z.string().optional(),
      rotate_push_secret: z.boolean().optional(),
    },
    async (input) => {
      try {
        const parsed = parseWatchesUpdate(
          service,
          {
            pieces: input.pieces,
            teams: input.teams,
            prefixes: input.prefixes,
            actors: input.actors,
            mutes: input.mutes,
            push: input.push_endpoint
              ? { endpoint: input.push_endpoint }
              : undefined,
            rotate_push_secret: input.rotate_push_secret,
          },
          { knownActors: new Set(auth.users) },
        );
        const saved = await watches.set(actor, parsed.watches);
        const pushSecret = parsed.rotatePushSecret
          ? await watches.rotateSecret(actor)
          : undefined;
        return ok({
          actor,
          watches: publicWatches(saved, watches.hasSecret(actor)),
          ...(pushSecret ? { push_secret: pushSecret } : {}),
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
    },
    async ({ id, limit }) => {
      try {
        return ok({
          tip: service.tip(),
          ...service.attestations(id, limit ?? 50),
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
      op: z.enum(["create_work", "create_team", "claim", "patch", "event"]),
      body: z.record(z.string(), z.unknown()),
      filesign: z.string(),
    },
    async (input) => {
      try {
        return ok(
          service.verifyFilesign(actor, {
            ...input.body,
            op: input.op,
            filesign: input.filesign,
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
