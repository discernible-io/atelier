/**
 * Hard ceilings for cost-bearing NEAR RPC when Rodit auth is on.
 * Counters live on the host data mount so a second instance shares spend.
 */
import fs from "node:fs";
import path from "node:path";
import { logger } from "../logging/logger.js";

export type NearBudgetCeilings = {
  monthly: number;
  userDay: number;
  userSession: number;
};

export type BudgetScope = "monthly" | "user_day" | "user_session";

export class NearRpcBudgetExceededError extends Error {
  readonly scope: BudgetScope;
  readonly code:
    | "BUDGET_MONTHLY_EXCEEDED"
    | "BUDGET_USER_DAY_EXCEEDED"
    | "BUDGET_USER_SESSION_EXCEEDED";

  constructor(scope: BudgetScope) {
    const code =
      scope === "monthly"
        ? "BUDGET_MONTHLY_EXCEEDED"
        : scope === "user_day"
          ? "BUDGET_USER_DAY_EXCEEDED"
          : "BUDGET_USER_SESSION_EXCEEDED";
    super(`NEAR RPC ${scope} budget exhausted`);
    this.name = "NearRpcBudgetExceededError";
    this.scope = scope;
    this.code = code;
  }
}

type PersistedState = {
  monthKey: string;
  monthlyUsed: number;
  dayKey: string;
  dayByUser: Record<string, number>;
};

function monthKey(d = new Date()): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function dayKey(d = new Date()): string {
  return `${monthKey(d)}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export class NearRpcBudgetStore {
  private readonly filePath: string;
  private readonly ceilings: NearBudgetCeilings;
  private readonly sessionUsed = new Map<string, number>();
  private state: PersistedState;

  constructor(dataRoot: string, ceilings: NearBudgetCeilings) {
    this.filePath = path.join(dataRoot, "near-rpc-budgets.json");
    this.ceilings = ceilings;
    this.state = this.load();
  }

  /** Reserve one RPC unit for principal; throws NearRpcBudgetExceededError. */
  charge(principal: string, requestId?: string): void {
    this.rotateWindows();
    const user = principal || "anonymous";

    if (this.state.monthlyUsed >= this.ceilings.monthly) {
      this.logDenial("monthly", user, requestId);
      throw new NearRpcBudgetExceededError("monthly");
    }
    const dayUsed = this.state.dayByUser[user] ?? 0;
    if (dayUsed >= this.ceilings.userDay) {
      this.logDenial("user_day", user, requestId);
      throw new NearRpcBudgetExceededError("user_day");
    }
    const sessionUsed = this.sessionUsed.get(user) ?? 0;
    if (sessionUsed >= this.ceilings.userSession) {
      this.logDenial("user_session", user, requestId);
      throw new NearRpcBudgetExceededError("user_session");
    }

    this.state.monthlyUsed += 1;
    this.state.dayByUser[user] = dayUsed + 1;
    this.sessionUsed.set(user, sessionUsed + 1);
    this.persist();

    logger.info("NEAR RPC budget charged", {
      component: "near-rpc-budget",
      operation: "near.rpc.charge",
      sourceId: "store/near-rpc-budget",
      result: "success",
      resource: "near_rpc",
      principal: user,
      requestId,
      remaining: {
        monthly: this.ceilings.monthly - this.state.monthlyUsed,
        user_day: this.ceilings.userDay - (this.state.dayByUser[user] ?? 0),
        user_session:
          this.ceilings.userSession - (this.sessionUsed.get(user) ?? 0),
      },
    });
  }

  private logDenial(
    scope: BudgetScope,
    user: string,
    requestId?: string,
  ): void {
    logger.warn("NEAR RPC budget exhausted", {
      component: "near-rpc-budget",
      operation: "near.rpc.charge",
      sourceId: "store/near-rpc-budget",
      result: "failure",
      resource: "near_rpc",
      scope,
      principal: user,
      requestId,
      unitsRequested: 1,
    });
  }

  private rotateWindows(): void {
    const mk = monthKey();
    const dk = dayKey();
    if (this.state.monthKey !== mk) {
      this.state = { monthKey: mk, monthlyUsed: 0, dayKey: dk, dayByUser: {} };
      logger.info("NEAR RPC budget counter reset", {
        component: "near-rpc-budget",
        operation: "near.rpc.reset",
        sourceId: "store/near-rpc-budget",
        result: "success",
        resource: "near_rpc",
        scope: "monthly",
      });
      return;
    }
    if (this.state.dayKey !== dk) {
      this.state.dayKey = dk;
      this.state.dayByUser = {};
      logger.info("NEAR RPC budget counter reset", {
        component: "near-rpc-budget",
        operation: "near.rpc.reset",
        sourceId: "store/near-rpc-budget",
        result: "success",
        resource: "near_rpc",
        scope: "user_day",
      });
    }
  }

  private load(): PersistedState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {
          monthKey: monthKey(),
          monthlyUsed: 0,
          dayKey: dayKey(),
          dayByUser: {},
        };
      }
      const raw = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as Partial<PersistedState>;
      return {
        monthKey: raw.monthKey ?? monthKey(),
        monthlyUsed: Number(raw.monthlyUsed) || 0,
        dayKey: raw.dayKey ?? dayKey(),
        dayByUser:
          raw.dayByUser && typeof raw.dayByUser === "object"
            ? raw.dayByUser
            : {},
      };
    } catch {
      return {
        monthKey: monthKey(),
        monthlyUsed: 0,
        dayKey: dayKey(),
        dayByUser: {},
      };
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }
}
