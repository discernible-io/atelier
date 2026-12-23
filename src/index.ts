import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initRoditAuth } from "./auth/rodit.js";
import { loadAuthFromConfig } from "./auth/users.js";
import { loadConfig, logResolvedStartupSnapshot } from "./config.js";
import { createPassportWebhookLookup } from "./feed/passport-webhook.js";
import { MAX_WALK_COMMITS, feedHealth } from "./feed/project.js";
import { FeedPusher } from "./feed/push.js";
import { createRoditFeedPushDeliver } from "./feed/rodit-push.js";
import { FeedCommitWaiters } from "./feed/waiters.js";
import { createRepoStore } from "./git/forge.js";
import { createApp } from "./http/app.js";
import { logger } from "./logging/logger.js";
import { AtelierService } from "./service.js";
import { NearRpcBudgetStore } from "./store/near-rpc-budget.js";
import { WatchStore } from "./store/watches.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  fs.mkdirSync(cfg.idempotencyDir, { recursive: true });

  const store = createRepoStore(cfg);
  store.initIfNeeded();
  // Defense in depth: initIfNeeded already clears; clear again before hook install.
  store.clearStaleGateAllow();

  const here = path.dirname(fileURLToPath(import.meta.url));
  const distCli = path.join(here, "git/pre-receive-cli.js");
  const srcCli = path.resolve(here, "../src/git/pre-receive-cli.ts");
  const useDist = fs.existsSync(distCli);
  const cliPath = useDist ? distCli : srcCli;
  const runner = useDist
    ? "node"
    : path.resolve(here, "../node_modules/.bin/tsx");
  try {
    store.installPreReceiveHook(cliPath, runner);
  } catch (e) {
    logger.warn("pre-receive install failed", {
      component: "git",
      operation: "startup.installHook",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  // Boot-time reconciliation: out-of-band deletions become tombstones, other
  // drift resets — the store is a pure projection of origin/main from boot on.
  try {
    const reconciled = store.reconcile();
    if (reconciled.tombstoned.length || reconciled.reset) {
      logger.info("boot reconciliation", {
        component: "git",
        operation: "startup.reconcile",
        sourceId: "index",
        result: "success",
        resultText: `tombstoned=${reconciled.tombstoned.length} reset=${reconciled.reset}`,
      });
    }
  } catch (e) {
    logger.warn("boot reconcile failed", {
      component: "git",
      operation: "startup.reconcile",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  const auth = loadAuthFromConfig(cfg);
  try {
    store.writeUsersAllowlist(auth.users);
  } catch (e) {
    logger.warn("atelier-users allowlist write failed", {
      component: "git",
      operation: "startup.writeUsersAllowlist",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }
  const watches = new WatchStore(path.join(cfg.dataRoot, "watches"));
  const repairActors = cfg.repairActors
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const service = new AtelierService(store, {
    requireBaseSha: cfg.requireBaseSha,
    auth,
    allowMissingTeamBootstrap: false,
    idempotencyDir: cfg.idempotencyDir,
    watches,
    ...(repairActors.length ? { repairActors } : {}),
  });

  if (auth.users.length === 0) {
    logger.warn("ATELIER_USERS is empty", {
      component: "auth",
      operation: "startup.validateConfig",
      sourceId: "index",
      result: "failure",
      resultText: "no API keys will authenticate until configured",
    });
  }

  try {
    service.ensureWorkflowMirror("atelier", service.tip() || "");
  } catch (e) {
    logger.warn("workflow seed failed", {
      component: "workflow",
      operation: "startup.seedWorkflow",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  try {
    service.ensureGateChangelog("atelier", service.tip() || "");
  } catch (e) {
    logger.warn("gate changelog sync failed", {
      component: "gate",
      operation: "startup.gateChangelog",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  try {
    const closed = new Set(
      service
        .listAll()
        .filter((p) => p.frontmatter.status === "Closed")
        .map((p) => p.frontmatter.id),
    );
    // Also drop watches pointing at missing pieces (404 rot).
    const known = new Set(service.listAll().map((p) => p.frontmatter.id));
    const pruned = watches.pruneClosedPiecesSync(
      (id) => closed.has(id) || !known.has(id),
    );
    if (pruned.idsRemoved > 0) {
      logger.info("Boot pruned Closed/missing ids from watches", {
        component: "feed",
        operation: "startup.pruneClosedWatches",
        result: "success",
        actorsTouched: pruned.actorsTouched,
        idsRemoved: pruned.idsRemoved,
      });
    }
  } catch (e) {
    logger.warn("boot watch prune failed", {
      component: "feed",
      operation: "startup.pruneClosedWatches",
      sourceId: "index",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  const drift = service.checkWorkflowDrift();
  if (drift.some((d) => d.severity === "error")) {
    logger.warn("workflow drift detected", {
      component: "workflow",
      operation: "startup.driftCheck",
      sourceId: "index",
      result: "failure",
      resultText: drift.map((d) => d.message).join("; "),
    });
  }

  logger.info("Configuration validation passed", {
    component: "config",
    operation: "startup.validateConfig",
    result: "success",
  });

  const rodit = await initRoditAuth(cfg);

  // Best-effort signed push tail; consumes the same feed projection as the
  // pull route. No cron semantics for derived events, no write-path coupling.
  const deliverRodit = rodit
    ? createRoditFeedPushDeliver({ client: rodit.client, auth })
    : undefined;
  const nearBudget =
    cfg.roditAuthEnabled &&
    cfg.near.budgetMonthly &&
    cfg.near.budgetUserDay &&
    cfg.near.budgetUserSession
      ? new NearRpcBudgetStore(cfg.dataRoot, {
          monthly: cfg.near.budgetMonthly,
          userDay: cfg.near.budgetUserDay,
          userSession: cfg.near.budgetUserSession,
        })
      : undefined;
  const lookupPassportWebhook = createPassportWebhookLookup({
    auth,
    rpcTimeoutMs: cfg.near.rpcTimeoutMs,
    budget: nearBudget,
  });
  const feedPusher = new FeedPusher({
    store,
    watches,
    listPieces: () => service.listAll(),
    stateDir: path.join(cfg.dataRoot, "feed-push"),
    intervalMs: cfg.feed.pushIntervalMs,
    timeoutMs: cfg.feed.pushTimeoutMs,
    deliverRodit,
    lookupPassportWebhook,
  });

  const feedWaiters = new FeedCommitWaiters();

  const app = createApp(service, auth, {
    rodit,
    watches,
    pushInfo: (actor: string) => feedPusher.pushInfo(actor),
    feedWaiters,
    publicApiBase: cfg.publicApiBase ?? null,
    publicPort: cfg.publicPort ?? null,
  });

  if (cfg.feed.pushIntervalMs > 0) {
    feedPusher.start();
  }
  // Real-time dispatch: a landing commit triggers an immediate push tick
  // (the interval remains the safety net; consumers dedupe on seq).
  store.onCommit = () => {
    feedPusher.notifyCommit();
    feedWaiters.notify();
  };
  let shuttingDown = false;

  // Boot-time deep feed health (3.0.0): the 2.9.0 per-call `?deep=1` walk
  // blocked the event loop (the 2.8.2 502 class again). The periodic
  // full-history guarantee now lives at boot — the one moment blocking is
  // free — and the per-call param is removed. Opt out for slow hosts via
  // ATELIER_BOOT_DEEP_HEALTH=false.
  if (cfg.bootDeepHealth) {
    try {
      const deep = feedHealth(
        store,
        service.listAll(),
        "atelier",
        MAX_WALK_COMMITS,
      );
      const log = {
        component: "feed",
        operation: "boot.deepHealth",
        sourceId: "index",
        walkCommits: deep.walk_commits,
        walkCap: deep.walk_cap,
        docChanges: deep.doc_changes,
        eventsProjected: deep.events_projected,
      };
      if (deep.healthy) {
        logger.info("deep feed health at boot: projection complete", log);
      } else {
        logger.warn("deep feed health UNHEALTHY at boot", {
          ...log,
          result: "failure",
          resultText: deep.detail ?? "projection incomplete",
        });
      }
    } catch (e) {
      logger.warn("boot deep feed health failed", {
        component: "feed",
        operation: "boot.deepHealth",
        sourceId: "index",
        result: "failure",
        resultText: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const server: Server = app.listen(cfg.port, () => {
    logger.info("Server started", {
      component: "API",
      operation: "startup.listen",
      result: "success",
      port: cfg.port,
      tier: cfg.tier,
      gitBackend: cfg.gitBackend,
      bareDir: cfg.bareDir,
      requireBaseSha: cfg.requireBaseSha,
      passportEnabled: Boolean(auth.passport?.enabled),
      roditAuthEnabled: Boolean(rodit),
      users: auth.users,
    });
    setTimeout(() => {
      try {
        logResolvedStartupSnapshot();
      } catch (e) {
        logger.error(
          "startup snapshot failed",
          {
            component: "config",
            operation: "startup.snapshot",
            sourceId: "index",
            result: "error",
            resultText: e instanceof Error ? e.message : String(e),
          },
          e,
        );
      }
    }, 15_000);
  });

  function shutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", {
      component: "API",
      operation: "shutdown",
      result: "success",
      signal,
    });
    feedPusher.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((e) => {
  logger.error(
    "Fatal startup error",
    {
      component: "API",
      operation: "startup",
      sourceId: "index",
      result: "error",
      resultText: e instanceof Error ? e.message : String(e),
    },
    e,
  );
  process.exit(1);
});
