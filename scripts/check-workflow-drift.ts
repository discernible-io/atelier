import { loadAuthFromConfig } from "../src/auth/users.js";
import { loadConfig } from "../src/config.js";
import { createRepoStore } from "../src/git/forge.js";
import { AtelierService } from "../src/service.js";

const cfg = loadConfig();
const store = createRepoStore(cfg);
store.initIfNeeded();
const auth = loadAuthFromConfig(cfg);
const service = new AtelierService(store, {
  requireBaseSha: false,
  auth,
  idempotencyDir: cfg.idempotencyDir,
});
service.ensureWorkflowMirror("atelier", service.tip() || "");
const findings = service.checkWorkflowDrift();
process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
const errors = findings.filter((f) => f.severity === "error");
if (errors.length) process.exit(1);
