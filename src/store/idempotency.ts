import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type IdemRecord = {
  key: string;
  tip: string;
  body: unknown;
  at: string;
};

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
  ): void {
    if (!key) return;
    const file = this.fileFor(actor, key);
    const record: IdemRecord = {
      key,
      tip,
      body,
      at: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(record), "utf8");
  }
}
