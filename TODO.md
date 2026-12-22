# TODO

Authority: atelier piece **`wreck-curvy-sadly`** (this file is a pointer only).

**Open (gate):** one minor row — unfiltered list truncation (polish `next_cursor` or document filter-first).

**Open (federation — nonce rollout, rodit-auth-be ^11):** deploy + live-verify the three code-done peers — `signportal-idc` 8418236, `signsanctum-idc` 4e77b5a (app dirs on dedalo43 host), `api-scaffold-federated-idc` be38a32 (init needed). slcbackend-slc DONE (both instances live-verified 2026-12-16); timeherenow archived. Deps follow-up: breaking audit bumps sqlite3@6 + nodemon@3.1.11 (12 low/moderate remain).

**Open (ops / not this repo):** RODiT URL `:8787` on-chain (one NEAR metadata tx, operator-held key); GAP 1 confirm — pushes already delivering to identyclaw-concierge `:8443` (likely shipped); relay to bfsvbhsrshcm operator — drop stale webhook.site push override. All other former rows shipped or re-classed — see piece git history.

**Shipped through 4.0.14:** post-commit inventory patch + yielded feed tick; skill/MCP teach tip reuse, batch lifecycle, and a warm session. **4.0.13:** read-only Filesign package export (`signature.filesign` / history / attestations return the stored trailer beside the verification report). **4.0.12:** signature read polish (`attested` always boolean; history/attestations carry verify fields + `claimStatement`; piece GET `signature` + `last_signed`; attestations `before` paging). **4.0.11:** README/swagger/MCP/skill contract alignment; **4.0.10:** empty-read wipe guard trim-tests Notes/Summary (whitespace-only writes need `confirm_empty`; batch patch uses the same guard); rodit-auth-be 13.0.0 (npm; leftover client methods removed; log redaction; `logout_server` posts `/api/logout`); HTTP `/mcp` 401 with Bearer (stdio MCP only); rodit-auth-be 12.1.2 (live owner from `rodit_token.owner_id`; 401 re-login restored; RPC failures → 503; New-Token always; live owner cache 5s); login nonce; List `q=` / slim rows / `next` cursor; Canonical port normalize; feed `wait=`; `replace_peer_card`; auto/boot prune watches; skill changelog + ETag; reciprocal docs. Full deltas: `GET /v1/skill/changelog`.
