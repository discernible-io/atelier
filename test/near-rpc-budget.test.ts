import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  NearRpcBudgetExceededError,
  NearRpcBudgetStore,
} from "../src/store/near-rpc-budget.js";

test("NEAR RPC budget enforces monthly / day / session ceilings", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-budget-"));
  try {
    const store = new NearRpcBudgetStore(dir, {
      monthly: 3,
      userDay: 10,
      userSession: 2,
    });
    store.charge("alice");
    store.charge("alice");
    assert.throws(
      () => store.charge("alice"),
      (e: unknown) =>
        e instanceof NearRpcBudgetExceededError && e.scope === "user_session",
    );
    // alice used 2 monthly units; bob can take the last monthly unit once.
    store.charge("bob");
    assert.throws(
      () => store.charge("bob"),
      (e: unknown) =>
        e instanceof NearRpcBudgetExceededError && e.scope === "monthly",
    );
    assert.ok(fs.existsSync(path.join(dir, "near-rpc-budgets.json")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
