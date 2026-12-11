#!/usr/bin/env node
/**
 * Break-glass ops CLI — maintenance using ATELIER_BREAKGLASS_KEY.
 *
 *   npx tsx src/cli/breakglass.ts clear-owner --id <id> [--base-sha sha]
 *   npx tsx src/cli/breakglass.ts transfer --id <id> --owner <actor> --due-date YYYY-MM-DD
 *   npx tsx src/cli/breakglass.ts hash-key <plaintext>
 */
import { hashApiKey, loadAuthFromConfig } from "../auth/users.js";
import { loadConfig } from "../config.js";
import { createRepoStore } from "../git/forge.js";
import { logger } from "../logging/logger.js";
import { AtelierService, publicPiece } from "../service.js";

function usage(): never {
  process.stderr.write(`atelier break-glass CLI

  clear-owner --id <id> [--base-sha sha] [--due-date YYYY-MM-DD|empty]
  transfer    --id <id> --owner <actor> --due-date YYYY-MM-DD [--base-sha sha]
  hash-key    <plaintext>

Env via configuration module (ATELIER_BREAKGLASS_KEY, ATELIER_DATA_DIR, ATELIER_USERS)
`);
  process.exit(2);
}

function arg(flag: string, argv: string[]): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  return argv[i + 1];
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd) usage();

  if (cmd === "hash-key") {
    const key = argv[1];
    if (!key) usage();
    process.stdout.write(`${hashApiKey(key)}\n`);
    return;
  }

  const cfg = loadConfig();
  if (!cfg.breakglassKey) {
    logger.error("ATELIER_BREAKGLASS_KEY is required", {
      component: "cli",
      operation: "breakglass.auth",
      sourceId: "cli/breakglass",
      result: "failure",
      resultText: "missing breakglass key",
    });
    process.exit(1);
  }

  const store = createRepoStore(cfg);
  store.initIfNeeded();
  const auth = loadAuthFromConfig(cfg);
  const service = new AtelierService(store, {
    requireBaseSha: false,
    auth,
    idempotencyDir: cfg.idempotencyDir,
  });

  const id = arg("--id", argv);
  if (!id) usage();
  const base_sha = arg("--base-sha", argv) ?? service.tip() ?? "";

  if (cmd === "clear-owner") {
    const due = arg("--due-date", argv);
    const out = service.breakglassPatch({
      id,
      clear_owner: true,
      due_date:
        due === undefined ? null : due === "" || due === "empty" ? null : due,
      base_sha,
    });
    process.stdout.write(
      `${JSON.stringify({ tip: out.sha, piece: publicPiece(out.doc), warnings: out.warnings }, null, 2)}\n`,
    );
    return;
  }

  if (cmd === "transfer") {
    const owner = arg("--owner", argv);
    const due_date = arg("--due-date", argv);
    if (!owner || !due_date) usage();
    const out = service.breakglassPatch({
      id,
      owner,
      due_date,
      base_sha,
    });
    process.stdout.write(
      `${JSON.stringify({ tip: out.sha, piece: publicPiece(out.doc), warnings: out.warnings }, null, 2)}\n`,
    );
    return;
  }

  usage();
}

main().catch((e) => {
  logger.error(
    "breakglass failed",
    {
      component: "cli",
      operation: "breakglass",
      sourceId: "cli/breakglass",
      result: "error",
      resultText: e instanceof Error ? e.message : String(e),
    },
    e,
  );
  process.exit(1);
});
