import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type IdemRecord = {
  key: string;
  tip: string;
  /** Cached successful response body. */
  body: unknown;
  /** sha256 of the canonical request fingerprint; absent on legacy records. */
  request_hash?: string;
  at: string;
};

/** Stable JSON for hashing — sorted object keys, arrays in order. */
export function canonicalizeForHash(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    out[k] = sortKeys((value as Record<string, unknown>)[k]);
  }
  return out;
}

/** Hash a request fingerprint for Idempotency-Key conflict detection. */
export function idempotencyRequestHash(payload: unknown): string {
  return createHash("sha256")
    .update(canonicalizeForHash(payload), "utf8")
    .digest("hex");
}

/** Durable idempotency records on the data mount (visible to every instance). */
export class IdempotencyStore {
  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private fileFor(actor: string, key: string): string {
    const digest = createHash("sha256")
      .update(`${actor}:${key}`, "utf8")
      .digest("hex");
    return path.join(this.dir, `${digest}.json`);
  }

  get(actor: string, key: string | undefined): IdemRecord | undefined {
    if (!key) return undefined;
    const file = this.fileFor(actor, key);
    if (!fs.existsSync(file)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as IdemRecord;
    } catch {
      return undefined;
    }
  }

  set(
    actor: string,
    key: string | undefined,
    tip: string,
    body: unknown,
    request_hash?: string,
  ): void {
    if (!key) return;
    const file = this.fileFor(actor, key);
    const record: IdemRecord = {
      key,
      tip,
      body,
      ...(request_hash ? { request_hash } : {}),
      at: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(record), "utf8");
  }
}
