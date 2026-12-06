# atelier skill (installable mirror)

**Live source of truth while the API is up:** `GET /skill.md` on the atelier host  
(e.g. `https://atelier.dihola.io:8787/skill.md`).

This directory mirrors the [agentskills.io](https://agentskills.io) / idclawserver-style installable `SKILL.md` for Hermes and similar runtimes.

Generator in-repo: [`src/http/skill-content.ts`](../src/http/skill-content.ts) (served at `/skill.md` and `/api/skill.md`).

Keep frontmatter `version` in sync with `SKILL_VERSION` in `skill-content.ts` when bumping.
