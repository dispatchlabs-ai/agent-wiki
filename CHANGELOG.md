# Changelog

## [Unreleased]

### Added

- `wiki.traceSearch` and `wiki.traces` accept `project`, `after` and `before` with an external archive, and `wiki.traceSearch` accepts `kind` (`dialogue` or `tool`). `format` now accepts any agent the archive holds, not only Codex, Pi and Claude. The archive applies these filters; one that ignores unknown parameters returns unfiltered results.
- `wiki.trace` asks an external archive for a compact view: text, roles, times, attachments and command status. Use `view=full` for source lines, snapshots and native details. Archives that do not support `view` still return the full record.
- A bundled client profile can present selected tools under its own name, such as past sessions as `traces` with `search`, `read` and `list`. See [Present part of the wiki separately](AGENT_ACCESS.md#present-part-of-the-wiki-separately).

### Fixed

- Prices such as `$5–$10` and `$10 to $20` stay readable alongside inline math like `$2x + 1$`. Single-dollar math now uses [Pandoc's delimiter rules](https://pandoc.org/MANUAL.html#extension-tex_math_dollars). Remove any spaces just inside the delimiters of existing inline formulas. Double-dollar math is unchanged.
- Pi's code mode shows the arguments of every wiki tool again. Its listing had grown past Pi's 6,000-character limit, so agents saw only tool names and guessed `wiki.search({ query })` instead of `q`. Tool descriptions now open with a shorter sentence, and the longer guidance follows it. Wikis that combine imported archives with write access still exceed the limit.

## [0.13.0] - 2026-12-15

### Performance

- Before replacing a managed server, run the candidate’s `prepare-startup --root /data` with the content mount read-only and the private search directory writable. It needs no control database or credentials. Use the same Git build for preparation and serving. If a write races verification, repeat preparation or allow a full check on startup.
- Startup compares the repository bytes against a completed integrity check. Missing or stale receipts trigger full verification. Backups, restoration and maintenance always run their original checks. With `WIKI_DATABASE=/data/search/wiki.sqlite3`, the server can also reuse the prepared link and revision data. Current articles always come from Git.
- The first write reuses the serving snapshot and rechecks the commit and permissions under the writer lock. The AWS service module now defaults to a five-minute health grace period for cold starts.

### Added

- Managers can create accounts, assign roles, transfer agent ownership, and add or revoke machine credentials on the running wiki. Use **Access → Accounts → Manage** or the [manager CLI](AGENT_ACCESS.md). Machines can overlap during rotation.
- The bundled MCP client starts a new independent run when the previous run reaches its scheduled lifetime.

### Upgrade

See [upgrade checks and rollback limits](AGENT_ACCESS.md#upgrade-existing-installations).

- Keep the existing control database, public origin and client profiles. The wiki adds installation metadata for eligible independent keys. It preserves existing keys, grants, scopes, sessions, refresh tokens and runs. No enrollment command is needed.
- Disabling a person still ends their sessions, OAuth connections and delegated work. Independent machines continue under the agent’s own access. To stop those machines, disable the agent or revoke its keys.

### Changed

- Connecting an application by signing in no longer asks the person to choose an agent. They approve once, and the connection acts within their own current wiki role. It is offered every tool that role and its scopes allow, and article history credits its edits to the person and names the application.
- Installations that set `WIKI_OAUTH_DEFAULT_AGENT` keep connecting through that agent and its tool list. All others use a built-in agent that the wiki creates on the first approval. A manager can lower its role to cap every connected application, or disable it to disconnect them all. Existing connections keep working unchanged.
- Omitted scopes keep their previous defaults. `wiki:trace` is not granted where conversations are disabled.

## [0.12.0] - 2026-12-05

### Security

- Intersect remote OAuth scopes and live token authorization with the human principal's current space role so readers cannot escalate via an editor `WIKI_OAUTH_DEFAULT_AGENT` and revoking or downgrading a user's wiki access immediately takes effect on existing OAuth connections and refresh tokens.
- Require at least a `reader` role for `/agents/` and `/api/agents`.
- Block `..` path traversal on `/api/evidence/v1/*` and `EvidenceClient.response`.
- Rate-limit `/auth/login`, evict oldest entries instead of global table-cap DoS in `login_limits`, `logins`, and `remote_clients`, and queue concurrent `scrypt` verifications.
- Update production dependencies (`dompurify` 3.5.1, `cross-spawn` 7.1.2, MCP SDK 2.4.0, `hono` 4.13.18) with zero high/critical audit findings.

### Added

- Employee offboarding (`POST /api/access/principals`), group-based space roles (`POST /api/access/groups`), and manager-wide remote MCP connection revocation (`POST /api/access/connections`) in `/access/`.
- OIDC email storage and display, optional `WIKI_OIDC_ALLOWED_DOMAINS` / `WIKI_OIDC_READER_ENROLLMENT`, human-readable TOTP labels, and configurable branding (`WIKI_TITLE`, `WIKI_SUBTITLE`).
- Search v5 (`porter unicode61` stemming, article-level cross-section `articles_fts`, natural-language `OR` fallback, recency sorting and date filters).
- MCP `wiki.catalog`, `wiki.topics`, `wiki.questions`, and `resources/read` support for oversized (`> 1 MiB`) API payloads.
- Browser editor upgrades: topic autocomplete, `related`/`aliases`/`questions`, article deletion with link repair, historical revision restore, `POST /api/article-media` upload, and human-readable principal names in history.

### Fixed

- Wikilinks with `#section` anchors now render `/wiki/<id>/#section`.
- Incremental first-parent `git log` refresh, resilient per-article Git warnings in `/api/articles/health.json`, cached static assets with ETag/`304`, cached article-media hash verification, non-`127.0.0.1` MCP loopback binding, `500` error logging on authenticated routes, and graceful `SIGTERM`/`SIGINT` shutdown.

## [0.11.1] - 2026-11-15

### Fixed

- New native OAuth connections remain authorized until revoked. Access tokens still expire after five minutes; previously approved connections retain their original expiry.
- Concurrent refreshes and retries within 30 seconds converge on the same rotated credentials, including after a server restart. Older token reuse still revokes the connection. Retry responses are encrypted using the presented token; bearer secrets are never stored in plaintext.

## [0.11.0] - 2026-11-08

### Added

- `wiki.edit` makes targeted article changes by exact text, section or append without resubmitting the article or its metadata.
- `wiki.delete` removes an article and repairs links to it in the same commit, as plain text or to a named replacement. Git history stays readable.

### Security

- Exclude build-only npm and its bundled Undici from the installed Node runtime while retaining npm for asset compilation (package 0.10.4).
