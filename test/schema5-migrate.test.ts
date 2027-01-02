import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePiece } from "../src/docs/parse.js";
import {
  legacySchema5Tokens,
  rewritePieceSchema5,
} from "../src/docs/schema5-migrate.js";

const LEGACY = `---
id: acid-drama-legal
kind: work
status: Closed
close_reason: Authoritative
rodit_id: alice
owner: alice
beneficiary: alice
team: atelier
due_date: '2099-12-31'
events:
  - at: '2026-12-17T14:05:18.277Z'
    by: alice
    type: create
  - at: '2026-12-17T14:05:18.280Z'
    by: alice
    type: complete
  - at: '2026-12-17T14:05:18.280Z'
    by: alice
    type: communicate
---
## Summary

Keep Success Criteria wording in the body.

## Success Criteria

done

## Notes

Mentions complete and Authoritative as prose.

## Links

`;

test("rewritePieceSchema5 maps stored vocabulary and leaves body prose", () => {
  const out = rewritePieceSchema5(LEGACY);
  assert.equal(out.changed, true);
  assert.equal(out.closeReason, true);
  assert.equal(out.events, 1);
  assert.match(out.text, /^close_reason: Communicated$/m);
  assert.match(out.text, /^\s+type: success$/m);
  assert.doesNotMatch(out.text, /^\s+type: complete$/m);
  assert.match(out.text, /Mentions complete and Authoritative as prose/);
  const parsed = parsePiece("work/acid-drama-legal.md", out.text);
  assert.equal(parsed.frontmatter.close_reason, "Communicated");
  assert.equal(parsed.frontmatter.events[1]?.type, "success");
  assert.deepEqual(legacySchema5Tokens(out.text), []);
});

test("rewritePieceSchema5 maps Success and Completed to Succeeded", () => {
  for (const reason of ["Success", "Completed"]) {
    const raw = LEGACY.replace(
      "close_reason: Authoritative",
      `close_reason: ${reason}`,
    );
    const out = rewritePieceSchema5(raw);
    assert.match(out.text, /^close_reason: Succeeded$/m);
    assert.equal(
      parsePiece("work/x.md", out.text).frontmatter.close_reason,
      "Succeeded",
    );
  }
});

test("rewritePieceSchema5 is idempotent", () => {
  const once = rewritePieceSchema5(LEGACY);
  const twice = rewritePieceSchema5(once.text);
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once.text);
});

const LEGACY_WORKFLOW = `---
id: WORKFLOW
kind: workflow
status: Closed
close_reason: Authoritative
rodit_id: atelier
owner: atelier
beneficiary: atelier
team: atelier
due_date: '2099-12-31'
events: []
---
## Summary

Normative mirror of the atelier state machine (authority: gate code).

## Success Criteria

CI/gate rejects drift: statuses Open|Closed; close_reason Completed|Authoritative|Abandoned|Duplicated; events create|complete|abandon|duplicate|communicate|unsatisfactory with documented transitions.

## Notes

Statuses: Open, Closed
Close reasons: Success, Authoritative, Abandoned, Duplicated
Events: create|claim|patch|complete|abandon|duplicate|communicate|unsatisfactory

---
### Deployed skill changelog

Pinned gate skill changelog.

### 1.9.8

- Keep this history.

## Links

`;

test("rewritePieceSchema5 rewrites the WORKFLOW mirror and keeps changelog", () => {
  const out = rewritePieceSchema5(LEGACY_WORKFLOW);
  assert.equal(out.changed, true);
  assert.equal(out.workflowMirror, true);
  assert.match(out.text, /^close_reason: Communicated$/m);
  assert.match(
    out.text,
    /Close reasons: Succeeded, Communicated, Abandoned, Duplicated/,
  );
  assert.match(out.text, /```mermaid/);
  assert.match(out.text, /### Deployed skill changelog/);
  assert.match(out.text, /Keep this history/);
  assert.doesNotMatch(out.text, /Close reasons: Success, Authoritative/);
  assert.match(out.text, /^## Links$/m);
  const twice = rewritePieceSchema5(out.text);
  assert.equal(twice.changed, false);
});
