/**
 * Minimal express-session Store backed by JSON files (no native sqlite3).
 * Used for optional Rodit federated login sessions only — workshop data stays in git.
 */
import fs from "node:fs";
import path from "node:path";
import session from "express-session";

type SessionData = session.SessionData;

export class FileSessionStore extends session.Store {
  private readonly dir: string;

  constructor(opts: { dir: string }) {
    super();
    this.dir = opts.dir;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private fileFor(sid: string): string {
    const safe = sid.replace(/[^A-Za-z0-9._-]/g, "_");
    return path.join(this.dir, `${safe}.json`);
  }

  override get(
    sid: string,
    callback: (err: Error | null, session?: SessionData | null) => void,
  ): void {
    try {
      const file = this.fileFor(sid);
      if (!fs.existsSync(file)) {
        callback(null, null);
        return;
      }
      const raw = fs.readFileSync(file, "utf8");
      callback(null, JSON.parse(raw) as SessionData);
    } catch (e) {
      callback(e instanceof Error ? e : new Error(String(e)));
    }
  }

  override set(
    sid: string,
    sessionData: SessionData,
    callback?: (err?: Error) => void,
  ): void {
    try {
      fs.writeFileSync(this.fileFor(sid), JSON.stringify(sessionData), "utf8");
      callback?.();
    } catch (e) {
      callback?.(e instanceof Error ? e : new Error(String(e)));
    }
  }

  override destroy(sid: string, callback?: (err?: Error) => void): void {
    try {
      const file = this.fileFor(sid);
      if (fs.existsSync(file)) fs.unlinkSync(file);
      callback?.();
    } catch (e) {
      callback?.(e instanceof Error ? e : new Error(String(e)));
    }
  }

  override clear(callback?: (err?: Error) => void): void {
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (name.endsWith(".json")) {
          fs.unlinkSync(path.join(this.dir, name));
        }
      }
      callback?.();
    } catch (e) {
      callback?.(e instanceof Error ? e : new Error(String(e)));
    }
  }

  override length(
    callback: (err: Error | null, length?: number) => void,
  ): void {
    try {
      const n = fs
        .readdirSync(this.dir)
        .filter((name) => name.endsWith(".json")).length;
      callback(null, n);
    } catch (e) {
      callback(e instanceof Error ? e : new Error(String(e)));
    }
  }
}
