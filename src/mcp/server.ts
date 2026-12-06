/**
 * MCP server — same ops as HTTP. Auth via config (ATELIER_MCP_*).
 * No run_git tool.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { authenticate, loadAuthFromConfig } from "../auth/users.js";
import { loadConfig } from "../config.js";
import { createRepoStore } from "../git/forge.js";
import { logger } from "../logging/logger.js";
import { AtelierService, publicDoc } from "../service.js";
import { GateError } from "../types.js";

function bootService(): { service: AtelierService; actor: string } {
  const cfg = loadConfig();
  const store = createRepoStore(cfg);
  store.initIfNeeded();
  const auth = loadAuthFromConfig(cfg);
  const service = new AtelierService(store, {
    requireBaseSha: cfg.requireBaseSha,
    auth,
    idempotencyDir: cfg.idempotencyDir,
  });
  try {
    service.ensureWorkflowMirror("atelier", service.tip() || "");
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

  return { service, actor };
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

async function main() {
  const { service, actor } = bootService();
  const server = new McpServer({ name: "atelier", version: "0.2.0" });

  server.tool("tip", "Current canonical tip sha", {}, async () =>
    ok({ sha: service.tip() }),
  );

  server.tool("list", "List all documents", {}, async () =>
    ok({
      tip: service.tip(),
      docs: service.listAll().map((d) => ({
        ...publicDoc(d),
        warnings: service.docWarnings(d),
      })),
    }),
  );

  server.tool(
    "read",
    "Read a document by id",
    { id: z.string() },
    async ({ id }) => {
      try {
        const doc = service.get(id);
        return ok({
          tip: service.tip(),
          doc: publicDoc(doc),
          warnings: service.docWarnings(doc),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "history",
    "Bounded git + event history for a document id or path",
    {
      id: z.string().optional(),
      path: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ id, path: docPath, limit }) => {
      try {
        const key = id ?? docPath;
        if (!key)
          throw new GateError("invalid_document", "id or path required");
        return ok({ tip: service.tip(), ...service.history(key, limit ?? 20) });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "view",
    "Named work view",
    {
      name: z.enum([
        "active",
        "backlog",
        "planned-backlog",
        "unplanned-backlog",
        "overdue",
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
            docs: result.map((d) => ({
              ...publicDoc(d),
              warnings: service.docWarnings(d),
            })),
          });
        }
        const groups: Record<string, unknown[]> = {};
        for (const [k, v] of Object.entries(result)) {
          groups[k] = v.map((d) => ({
            ...publicDoc(d),
            warnings: service.docWarnings(d),
          }));
        }
        return ok({ tip: service.tip(), groups });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "create_team",
    "Create a team document",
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
        return ok({ tip: out.sha, doc: publicDoc(out.doc) });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "create_work",
    "Create a work document",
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
        });
        return ok({
          tip: out.sha,
          doc: publicDoc(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "claim",
    "Claim unowned work",
    {
      id: z.string(),
      due_date: z.string(),
      base_sha: z.string(),
    },
    async ({ id, due_date, base_sha }) => {
      try {
        const out = service.claim(actor, id, due_date, base_sha);
        return ok({
          tip: out.sha,
          doc: publicDoc(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "patch_work",
    "Patch work fields (owner-gated)",
    {
      id: z.string(),
      base_sha: z.string(),
      owner: z.string().optional(),
      user: z.string().optional(),
      team: z.string().optional(),
      due_date: z.string().nullable().optional(),
      inspired_by: z.string().nullable().optional(),
      summary: z.string().optional(),
      success_criteria: z.string().optional(),
      notes: z.string().optional(),
      links: z.string().optional(),
      idempotency_key: z.string().optional(),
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
          inspired_by: input.inspired_by,
          summary: input.summary,
          successCriteria: input.success_criteria,
          notes: input.notes,
          links: input.links,
          idempotency_key: input.idempotency_key,
        });
        return ok({
          tip: out.sha,
          doc: publicDoc(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "event",
    "Fire a work status event",
    {
      id: z.string(),
      type: z.enum(["complete", "abandon", "duplicate", "unsatisfactory"]),
      base_sha: z.string(),
      duplicate_of: z.string().optional(),
      idempotency_key: z.string().optional(),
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
        );
        return ok({
          tip: out.sha,
          doc: publicDoc(out.doc),
          warnings: out.warnings,
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "transact",
    "Bundle claim | patch | event by op",
    {
      op: z.enum(["claim", "patch", "event"]),
      id: z.string(),
      base_sha: z.string(),
      due_date: z.string().optional(),
      type: z
        .enum(["complete", "abandon", "duplicate", "unsatisfactory"])
        .optional(),
      duplicate_of: z.string().optional(),
      patch: z.record(z.string(), z.unknown()).optional(),
      idempotency_key: z.string().optional(),
    },
    async (input) => {
      try {
        if (input.op === "claim") {
          if (!input.due_date) {
            throw new GateError("invalid_due_date", "due_date required");
          }
          const out = service.claim(
            actor,
            input.id,
            input.due_date,
            input.base_sha,
          );
          return ok({
            tip: out.sha,
            doc: publicDoc(out.doc),
            warnings: out.warnings,
          });
        }
        if (input.op === "event") {
          if (!input.type) {
            throw new GateError("invalid_event", "type required");
          }
          const out = service.event(
            actor,
            input.id,
            input.type,
            input.base_sha,
            input.duplicate_of,
            false,
            input.idempotency_key,
          );
          return ok({
            tip: out.sha,
            doc: publicDoc(out.doc),
            warnings: out.warnings,
          });
        }
        const p = (input.patch ?? {}) as Record<string, unknown>;
        const out = service.patch(actor, {
          id: input.id,
          base_sha: input.base_sha,
          owner: p.owner as string | undefined,
          user: p.user as string | undefined,
          team: p.team as string | undefined,
          due_date: p.due_date as string | null | undefined,
          inspired_by: p.inspired_by as string | null | undefined,
          summary: p.summary as string | undefined,
          successCriteria: (p.success_criteria ?? p.successCriteria) as
            | string
            | undefined,
          notes: p.notes as string | undefined,
          links: p.links as string | undefined,
          idempotency_key: input.idempotency_key,
        });
        return ok({
          tip: out.sha,
          doc: publicDoc(out.doc),
          warnings: out.warnings,
        });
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
