import express, { type Request, type Response, type NextFunction } from "express";
import { authenticate, type AuthConfig } from "../auth/users.js";
import { AtelierService, publicDoc } from "../service.js";
import { GateError } from "../types.js";

export function createApp(service: AtelierService, auth: AuthConfig) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "atelier", tip: service.tip() });
  });

  app.use((req, res, next) => {
    if (req.path === "/health") return next();
    try {
      const { actor, breakglass } = authenticate(auth, req.header("authorization"));
      (req as Request & { actor: string; breakglass: boolean }).actor = actor;
      (req as Request & { actor: string; breakglass: boolean }).breakglass =
        breakglass;
      next();
    } catch (e) {
      next(e);
    }
  });

  const actorOf = (req: Request) =>
    (req as Request & { actor: string }).actor;
  const bg = (req: Request) =>
    (req as Request & { breakglass: boolean }).breakglass;

  app.get("/v1/tip", (_req, res) => {
    res.json({ sha: service.tip() });
  });

  app.get("/v1/docs", (_req, res) => {
    res.json({
      tip: service.tip(),
      docs: service.listAll().map(publicDoc),
    });
  });

  app.get("/v1/docs/:id", (req, res, next) => {
    try {
      const doc = service.get(req.params.id);
      res.json({
        tip: service.tip(),
        doc: publicDoc(doc),
        warnings: [],
      });
    } catch (e) {
      next(e);
    }
  });

  app.get("/v1/views/:name", (req, res, next) => {
    try {
      const name = req.params.name as
        | "active"
        | "backlog"
        | "planned-backlog"
        | "unplanned-backlog"
        | "overdue"
        | "by-owner"
        | "by-team";
      const result = service.view(name, req.query.team as string | undefined);
      if (Array.isArray(result)) {
        res.json({ tip: service.tip(), docs: result.map(publicDoc) });
      } else {
        const grouped: Record<string, unknown[]> = {};
        for (const [k, v] of Object.entries(result)) {
          grouped[k] = v.map(publicDoc);
        }
        res.json({ tip: service.tip(), groups: grouped });
      }
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/teams", (req, res, next) => {
    try {
      const out = service.createTeam(actorOf(req), {
        name: req.body.name,
        owner: req.body.owner,
        user: req.body.user,
        summary: req.body.summary,
        successCriteria: req.body.success_criteria ?? req.body.successCriteria,
        base_sha: req.body.base_sha ?? "",
      });
      res.status(201).json({ tip: out.sha, doc: publicDoc(out.doc) });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/work", (req, res, next) => {
    try {
      const out = service.createWork(actorOf(req), {
        user: req.body.user,
        team: req.body.team,
        owner: req.body.owner,
        due_date: req.body.due_date ?? null,
        inspired_by: req.body.inspired_by ?? null,
        summary: req.body.summary,
        successCriteria: req.body.success_criteria ?? req.body.successCriteria,
        notes: req.body.notes,
        links: req.body.links,
        base_sha: req.body.base_sha ?? "",
      });
      res.status(201).json({
        tip: out.sha,
        doc: publicDoc(out.doc),
        warnings: out.warnings,
      });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/work/:id/claim", (req, res, next) => {
    try {
      const out = service.claim(
        actorOf(req),
        req.params.id,
        req.body.due_date,
        req.body.base_sha ?? "",
      );
      res.json({ tip: out.sha, doc: publicDoc(out.doc), warnings: out.warnings });
    } catch (e) {
      next(e);
    }
  });

  app.patch("/v1/work/:id", (req, res, next) => {
    try {
      const out = service.patch(
        actorOf(req),
        {
          id: req.params.id,
          base_sha: req.body.base_sha ?? "",
          owner: req.body.owner,
          user: req.body.user,
          team: req.body.team,
          due_date: req.body.due_date,
          inspired_by: req.body.inspired_by,
          summary: req.body.summary,
          successCriteria: req.body.success_criteria ?? req.body.successCriteria,
          notes: req.body.notes,
          links: req.body.links,
        },
        bg(req),
      );
      res.json({ tip: out.sha, doc: publicDoc(out.doc), warnings: out.warnings });
    } catch (e) {
      next(e);
    }
  });

  app.post("/v1/work/:id/events/:type", (req, res, next) => {
    try {
      const type = req.params.type as
        | "complete"
        | "abandon"
        | "duplicate"
        | "unsatisfactory";
      const out = service.event(
        actorOf(req),
        req.params.id,
        type,
        req.body.base_sha ?? "",
        req.body.duplicate_of,
        bg(req),
      );
      res.json({ tip: out.sha, doc: publicDoc(out.doc), warnings: out.warnings });
    } catch (e) {
      next(e);
    }
  });

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof GateError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      console.error(err);
      res.status(500).json({ error: "internal", message: "internal error" });
    },
  );

  return app;
}
