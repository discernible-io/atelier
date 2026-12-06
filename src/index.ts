import path from "node:path";
import { loadAuthFromEnv } from "./auth/users.js";
import { GitStore } from "./git/store.js";
import { createApp } from "./http/app.js";
import { AtelierService } from "./service.js";

const dataRoot = process.env.ATELIER_DATA_DIR || path.resolve("data");
const bareDir = process.env.ATELIER_GIT_BARE || path.join(dataRoot, "canonical.git");
const workTree =
  process.env.ATELIER_GIT_WORKTREE || path.join(dataRoot, "worktree");
const port = Number(process.env.ATELIER_PORT || 8787);

const store = new GitStore({ bareDir, workTree });
store.initIfNeeded();

const service = new AtelierService(store);
const auth = loadAuthFromEnv();

if (auth.users.length === 0) {
  console.warn(
    "[atelier] ATELIER_USERS is empty — no API keys will authenticate until configured",
  );
}

// seed workflow mirror on boot if missing
try {
  service.ensureWorkflowMirror("atelier", service.tip());
} catch (e) {
  console.warn("[atelier] workflow seed:", e);
}

const app = createApp(service, auth);
app.listen(port, () => {
  console.log(`atelier listening on :${port}`);
  console.log(`git bare: ${bareDir}`);
  console.log(`users: ${auth.users.join(", ") || "(none)"}`);
});
