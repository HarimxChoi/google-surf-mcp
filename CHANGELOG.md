# Changelog

## [1.2.0]

### Added
- `search` and `search_parallel` return Google's AI answer as `ai_answer` when Google shows one, with the pages it names as numbered sources. It is shortened to fit the reply. `search_parallel` reads it for the first query, or for up to three chosen with `ai_answer_for`. A search waits up to 4.5 seconds for it, and not at all when Google prepares none. `SURF_AI_ANSWER=false` turns it off.
- `SURF_RESEARCH_FAST_SEARCH` (on by default): search one or several projects from indexes in memory with a copy on disk, find code by the words of its functions, files and settings, and compare all document vectors exactly.
- Local search over several projects ranks matches of the same kind together by score, and adds what the other projects know about the same paper, address or named entity.
- `memory compact` cleans and rebuilds the local database in one run without touching the old copy: it drops unused rows, merges repeated facts, deletes failed and outdated jobs, indexes everything that is not indexed yet and builds graphs and search files again.
- `query_variants` in `search` and `search_parallel`: other wordings of a question for the stored knowledge that `project_id` adds. Google gets only the query.
- Automatic compaction of a large database from an earlier version when it is not in use, with desktop and tool notices. A request interrupts it, the old copy is kept, and `SURF_RESEARCH_AUTO_COMPACT=false` turns it off.
- `job requeue`, and job and build state in `doctor`.
- A Korean question also finds English text and code: its words are looked up in a built-in list of about 900 technical terms when no English wording is given.
- `meta.search_hint` asks for an English wording when a question in another script comes without one.

### Fixed
- Keep search results whose address Google hides behind a redirect link. They were dropped before. Links are now followed one at a time until Google asks to verify the visitor; the rest keep the Google link and the name of the site. They are not stored as sources, and `extract` answers `ADDRESS_HIDDEN` when Google does not open one.
- The first search of a large project takes about half the time: word indexes are built with a faster splitter that gives the same words, function texts are read in ranges, and the lanes and the model load side by side.
- Search indexes of a changed project are built in the background after indexing instead of during the next question.
- An English word with a Korean ending, as in "GPU에서", matches the English word.
- `extract` reads an HTML page from the response it already has and opens the browser only when the page needs it (thanks to KoscheiiB, #18 and #19). Pages whose scripts add tables or later fragments still use the browser, and `refresh=true` always does.
- Open the database again after a power cut when another program got the process ID of the old worker.
- A request that meets the database worker while it stops goes to the next worker instead of failing.
- Close the embedded database after the queries that are on their way; the engine could stop the whole process otherwise.
- Wait for the data of a page that shows little text before reading it in the browser.
- `search` and `search_parallel` take stored knowledge from the same indexes as `project_memory_search` instead of building the combined graph of all selected projects, and find code from plain questions. Live pages and stored items now share the results equally.
- `rebuild` and `sync` with `wait_for_completion=true` return when the files can be searched. A search before that reports the missing code in `degraded_lanes`.
- Read each long text once in the tokenizer; the time grew with the square of the length before.
- Finish background jobs across restarts and memory drains: publish indexes in small transactions, keep progress, limit repeated interrupted runs, and index records before long code jobs.
- Avoid lookups that silently lost rows (an indexed condition with further conditions and a limit): duplicate metadata facts, source checks, old code rows and filtered vector search were affected.
- Index a document again when its text goes back to an earlier version; the index job stopped with an error before.
- Read source bodies by record id in pages, so that large projects no longer reach the query time limit.
- Keep one forgotten project with unfinished jobs from stopping the recovery of all others.
- Replace oversized Codex tool output without rejecting nested code-mode promises; retain redaction, output budgets and original command exit codes.
- Allow event-driven process waits and literal source searches in the shell guard while retaining executable polling-loop detection.
- Serialize only graph publication across project scopes and reconcile projection status transactionally without rewriting unchanged active rows.
- Share metadata-only source BM25 ranks across project scopes, hydrate only selected code bodies, bound project reads to two, and skip HNSW for empty model scopes.
- Rank all vectors exactly for scopes up to 1,024 vectors to avoid selective global-HNSW walks; larger scopes retain HNSW and the model/index format is unchanged.
- Prioritize foreground retrieval over queued background work and check broker memory pressure periodically even when no client requests arrive.
- Hydrate exact/vector results using indexed document/hash pairs and primary source/body record IDs rather than full-table IN scans; retain active-source and stale-hash checks, with native EXPLAIN and empty/mismatched-reference regressions.
- Match BM25 hits to their own current or legacy chunk set using one project-membership read; remove repeated per-hit project subqueries and exclude staged/obsolete/other-project hits without changing BM25 scoring.
- Use document-and-active-set equality predicates for bounded chunk reads, so the existing composite index is used instead of a full-table scan for each membership batch; verify the native query plan including legacy chunks and 250/251 boundaries.
- Replace repeated whole-project chunk subqueries with bounded membership reads and per-document active-chunk-set matching; do not read chunk bodies twice during retrieval publication.
- Keep legacy unversioned chunks isolated from staged replacements and prevent another document's active chunk-set ID from admitting obsolete chunks.
- Resume a failed catalog-index job through queued/running on idempotent replay without creating a new catalog revision or operation.

### Changed
- `extract` stores the whole text and returns its main points: the passages for `query`, or the beginning and what each section is about. `max_chars` sets the length, and `response_content=full` returns the text from its beginning as before.
- A page that a project read within a day comes from the store instead of the web, also after a restart. `refresh=true` downloads it again.
- `extract_mode=abstract` and `mode=abstract` read the text of the downloaded page instead of only the description it gives of itself.
- Replies leave out the addresses of links and pictures inside a text, and the layout spaces of PDF text. `links=true` keeps the addresses. Offsets and stored quotes still refer to the stored text.
- Every query is searched once a day. `search` and `search_parallel` share the results, a whole page of them is kept for later requests, and only queries without results are sent again.
- Answers of the search tools, `extract` and project reads leave out repeated ids, hashes, offsets, timings and other figures that no next step uses. `meta` appears only when something needs attention. `SURF_RESPONSE_DETAILS=true` returns everything, and `google-surf-collect` sets it for its files.
- `project_memory_search` gives the first three results more text than the rest and shortens texts before it leaves out results, so all requested results arrive in a smaller answer.
- `extract` returns `evidence_ranges` pairs, which `exclude_ranges` accepts, instead of `evidence_spans`.
- Shorter tool descriptions and input schemas; the smoke check limits their size. Repeated forms of `project_memory` are listed once and still checked in full.
- Write receipts leave out what repeats the request.
- The tool descriptions ask for short plain Google queries, with `site:` or quotes only when a plain search is not enough.
- Update MCP, HTTP, validation, PDF, browser and test dependencies; refresh transitive security patches without changing the SurrealDB engine or Tree-sitter ABI.
- Require Node.js 22.12+ and test Node 22/24 on both Linux and Windows with current GitHub Actions runtimes.
- Expose passive embedding residency, cache and inference diagnostics, and record cold/database/index/query/reopen memory stages in the soak probe.

## [0.9.5]

### Added
- Native system Chrome search for Google and Scholar with a dedicated logged-out profile and late read-only CDP parsing.
- Embedded SurrealDB project memory with an Inbox, immutable plan revisions, and explicit experiment history.
- Graph hybrid RAG with independent live web, exact, BM25, HNSW vector, and graph lanes, deterministic RRF, and one shared reranker.
- A fresh-web result floor and one bounded expanded search round when live evidence is sparse or duplicates local evidence.
- GitHub README capture and sparse automatic source indexing for at most one eligible small repository per search call.
- Tree-sitter code linking and a Graphology sidecar for PageRank, query-time PPR, connected components, and Louvain communities.
- Automatic result capture with provenance. Extracted bodies become searchable evidence while unread results remain metadata.
- Compact prior-search context for repeated project research, capped at three related or recent queries with one surface signal each.
- Config-routed project retrieval for `search` and `search_parallel` through `SURF_RETRIEVAL_MODE=live|hybrid`.
- One `project_memory` tool for project setup, session intent, plans, experiments, decisions, and deterministic root rebuilds.
- Explicit `memory_handle` continuity with immutable session intent revisions.
- Read-only retrieval with ontology-aligned schema and identity links across selected projects without changing the active storage project.
- Project deletion preview, confirmation, reversible tombstone, and restore through `project_memory`.
- Versioned ontology, evidence-linked data lineage, bitemporal assertions, evidence-preserving correction, and reversible assertion deletion records.
- Idempotent `knowledge_job` state transitions connected to deterministic project rebuilds.
- One-line project, session, storage, and state receipts.
- Content-addressed source bodies, one active project projection, and immutable file deltas.
- A standalone interactive HTML explorer with project scope selection, PKM, separate data and research lineage tracks, a typed ontology view, deterministic large-graph projection, local focus, filters, provenance inspection, and visible PNG or JSON download.
- Graphviz DOT, D3 node-link JSON, and Neo4j CSV/Cypher export for one project, selected projects, or all named projects.

### Changed
- `extract` metadata now includes bibliographic HTML and PDF properties, and abstract/full PDF reads retain the same metadata in research storage.
- Local browser search defaults to the native engine. `SURF_BROWSER_ENGINE=playwright` retains the compatibility path, while cloud and remote-debug modes select it automatically.
- `search_parallel` serializes native Chrome launches to preserve one profile's browser reputation; SearchApi and Playwright keep their existing parallel behavior.
- Research memory is included in one package and remains off by default.
- `search`, `search_parallel`, and `extract` now handle web pages, papers, and code repositories through the same entry points. `search_extract` is removed.
- GitHub `none` or `metadata` reads the README. `abstract` and `full` use the same repository eligibility gate and differ only in indexed source depth.
- Abstract extraction defaults to 1500 characters and full extraction to 50000.
- SearchApi fallback now tries the current browser tier once and skips human CAPTCHA recovery.
- `SURF_RESEARCH=true` activates storage and project tools. `SURF_RETRIEVAL_MODE` selects live or hybrid retrieval for both search tools.
- Successful extracts become project exact, BM25, and vector evidence. Scholar snippets remain metadata only.
- Multilingual E5 vector retrieval and reranking are enabled by default in research mode and can be disabled with `SURF_RESEARCH_VECTOR_MODEL=off`.
- Image retrieval and visual reranking are excluded. OCR remains text recovery for scanned PDFs.
- The hosted SERP repair workflow is manual-only because blocked probes cannot verify selector drift.

### Fixed
- Chrome launches use the Chromium sandbox by default and omit custom automation and fingerprinting flags.
- Plain HTTP extraction pins the validated address through connection setup to reduce DNS rebinding risk.
- Dense model revisions and native inference dependencies are pinned, and high-confidence secrets are excluded from captured content.

## [0.8.0]

### Added
- `scholar_search` for Google Scholar paper metadata, citations, related versions, and available full text.
- SearchApi primary and browser fallback modes for `search`, `search_parallel`, and `scholar_search`.
- `SEARCH_API`, `SURF_SEARCH_PROVIDER`, and `SURF_SCHOLAR_PROVIDER` configuration.
- SearchApi sponsorship banner and provider documentation.

### Changed
- Browser search remains the default and requires no API key.
- Provider selection and SearchApi key status are visible in `health` without exposing the key.

## [0.6.6]

### Changed
- PDF extraction uses `@llamaindex/liteparse` (PDFium spatial parsing) instead of `unpdf`: ~2x faster, correct multi-column reading order, optional OCR.

### Added
- `SURF_EXTRACT_OCR` (default `false`): Tesseract OCR for scanned/image PDFs.
- `SURF_EXTRACT_MAX_CHARS` (default `8000`): configurable extract truncation (#9).

### Fixed
- EU consent overlay dismissed before the search box, with `focus` instead of `click`. This fixes search failure on fresh EU profiles (#10).
- Block detection broadened beyond `/sorry/` (consent URL + in-page reCAPTCHA via DOM).

## [0.6.5]

### Changed
- CAPTCHA recovery seeds the original query instead of `hello world`.
- Recovery forces humanlike inline mode: random per-char typing, Tab+Enter variability, then 1-3 result visits with dwell, scroll, goBack.
- Removed `SURF_CAPTCHA_GRACE_MS`. `SURF_CAPTCHA_TIMEOUT_MS` default 240s to 180s.

## [0.6.4]

### Fixed
- CAPTCHA recovery now keeps the headed Chrome window open for a grace period (default 120s, `SURF_CAPTCHA_GRACE_MS`) after landing on `/search?`, so a late CAPTCHA on the auto-search is solvable by the user. If a CAPTCHA appears during the grace window, the timer resets. Outer timeout raised to 240s (`SURF_CAPTCHA_TIMEOUT_MS`).
- CAPTCHA recovery launches Chrome with image/media/font requests un-blocked so reCAPTCHA image grids actually render in the visible window.
- Windows: zombie `chrome.exe` from a crashed prior session held the user-data-dir lock, causing `launchPersistentContext` to fail with "Target page, context or browser has been closed". `launch()` now calls `killZombieChromium()` (PowerShell scan by `--user-data-dir` match + `SIGKILL`) before `clearProfileLocks` on retry. `waitForLockReleased` covers the still-flushing case; this covers the fully-crashed case.

## [0.6.3]

### Fixed
- Fixed a `ProcessSingleton`/`SingletonLock` race on rapid Chrome relaunch. `launch()` now waits for the stale profile lock to clear before retrying once (#8).

## [0.6.2]

### Fixed
- Fixed an SSRF gap in `extract`: a server-side redirect landing on a private address (e.g. cloud metadata) is now blocked on the Playwright fallback path.
- Repair pipeline (dev/CI only): fixed a parser-strategy mismatch and removed a misleading no-op draft-PR step.

## [0.6.1]

### Fixed
- Fixed stale SERP parsing by waiting for the search URL to actually change before parsing results.
- Fixed CAPTCHA recovery seed/session inheritance so pool workers can inherit solved session state.
- Improved ProcessSingleton retry by waiting for Chrome profile locks to be released before relaunch.

## [0.6.0]

### Added

#### Runtime self-healing (src/strategyHealing.ts)
Per-strategy outcome tracking with persisted reordering. The healing layer learns which SERP parser strategy wins for the current Google layout and reorders the runtime trial sequence so the most reliable strategy is tried first.

- `StrategyHealing` class: `recordOutcome(id, 'win'|'loss'|'zero')`, `getOrderedStrategyIds(default)`, `getStats()`, `flush()`.
- Score formula: `wins * 10 - zeros`. Losses are ignored (losing to a better strategy is normal SERP drift, not breakage).
- Reorder only kicks in when the leader has at least 3 more wins than the runner-up; prevents single-call flapping.
- Recent-win recency breaks score ties so a strategy that worked yesterday outranks one that worked six months ago at equal score.
- Atomic disk writes via `tmp + rename`. Debounced (5s) so a burst of searches does not hammer the disk.
- Per-strategy stats are surfaced through `healthTool` so operators can see the current preference order without inspecting the file.
- Corrupt or missing state collapses to default order; healing must never break a search call.
- 17 unit tests covering disabled mode, load, ordering thresholds, win/loss/zero accounting, tie-breaks, disk safety.

#### New env vars
- `SURF_SELF_HEALING` (default `true`): master switch for runtime selector reordering (deterministic, no LLM, no network).
- `SURF_SELF_HEALING_FILE` (default `<profileRoot>/.heal/strategy-order.json`): override the persistence path.
- `SURF_LLM_HEAL` (default `false`): opt-in gate for the workflow-only `repairWithLLM` helper. No third-party LLM request fires without explicit opt-in and a user-supplied `ANTHROPIC_API_KEY`. The package never ships a maintainer key.

#### `pool` field in `healthTool` response
`getPoolHealth()` is now wired into the health response. Returns `{ warmFailures, fallback }` so operators can spot a pool that has flipped to single-context mode without digging through stderr.

#### `selfHealing` field in `healthTool` response
Reports `{ enabled, order, stats }` so the current strategy preference order is visible at runtime.

### Fixed

- **remote_debug idle close**: `recoverHuman` now calls `suspendIdleClose()` before throwing in `remote_debug` mode and resumes after. Previously the 30s idle timer scheduled by `trackSeq`/`trackPool` could close the Chromium whose DevTools port was just advertised, breaking the recovery if the user took longer than `SURF_IDLE_CLOSE_MS` to set up the SSH tunnel.
- **remote_debug guidance lost in MCP clients**: `CaptchaError` now carries an optional `userAction` field. The remote-debug branch in `recoverFromCaptcha` embeds the port-forward instructions in `userAction`, which `toErrorInfo` surfaces through `ErrorInfo.user_action`. MCP clients that drop server stderr (most of them) now see the actionable text in the structured error response.
- **seqBackedHandle missing timeout protection**: when the pool warms 3× and `acquirePool` switches to the single-context fallback, `runMany`/`searchOne`/`extractOne` are now wrapped with `withTimeout` matching the `poolBackedHandle` budgets (30s / 60s). Previously a hung sequential op had no upper bound.

### Fixed (cron / build)
- **`serp-repair-pipeline` workflow daily failure**: `scripts/repair/index.ts` lives outside `src/` so `npm run build` (tsconfig `rootDir: ./src`) never compiled it. Workflow then `node build/scripts/repair/index.js` → ENOENT → exit 1. Added `tsconfig.scripts.json` (rootDir=`.`, outDir=`./build-scripts`) and a `build repair scripts` step. Workflow now runs `node build-scripts/scripts/repair/index.js` and sets `SURF_LLM_HEAL=true` so the new opt-in gate does not turn the cron into a deterministic no-op.

### Tests
- 296 passing (was 261). New:
  - `StrategyHealing` unit tests (21): disabled mode, load merge with concurrent recordOutcome race, ordering thresholds, win/loss/zero accounting, tie-breaks, persisted reorder, disk safety, dirty-flag preserved on flush failure.
  - `search.healing` integration tests (4): `pickAndScoreResults` against real SERP fixtures: win/loss/zero on populated SERP, all-zero on empty SERP, 4-call → persisted → fresh-instance reorder, no-healing control.
  - `agent.health` tests (5): `healthTool` surfaces `getPoolHealth()` snapshot (incl. fallback=true case) and `selfHealing` { enabled, order, stats } correctly, order updates after margin-crossing wins.
  - `heal.llm.gate` tests (4): opt-in matrix: unset/false → mock, opted-in + no key → mock, no candidates → fallback selector.
  - CaptchaError userAction surface (1).

## [0.5.5]

### Added

#### Telemetry module (src/telemetry.ts)
Opt-in jsonl event logging designed as the input feed for the self-healing pipeline. Off by default; enabled via `SURF_TELEMETRY=true`.

- `Telemetry` class: `record(type, data)` (never throws), `query({type?, sinceDays?})`, `percentile(type, field, p)`, `movingAverage(type, field)`, `ewma(type, field, {alpha?})`, `size()`.
- Five event types: `search.outcome`, `parse.stale`, `cache.hit`, `cache.miss`, `tool.error`.
- UTC-dated jsonl files: `{telemetryRoot}/YYYY-MM-DD.jsonl`. Rotation derived from event timestamp.
- Rolling-window queries: `sinceDays: 1` means `now - 86_400_000`, not last calendar day.
- 4KB byte-guard per line stays within POSIX atomic-append bounds so the worker pool's concurrent writers don't interleave. Oversized lines are replaced with `{ _truncated: true, _originalType }`.
- Corrupted jsonl lines (partial write, etc.) are skipped during `query()` with a stderr warning; one bad record cannot poison the read.
- Aggregates return `null` when no valid numeric data exists, distinguishing "no data" from "value is zero" for downstream healing decisions.
- EWMA default `alpha=0.3`. Order-independent: events sorted oldest→newest before reduction.
- DI'd `now()` and `maxLineBytes` options for deterministic tests.

#### Telemetry wire-up (src/agent.ts)
- `Deps.tel: Telemetry` added; `initDeps` constructs it via `getTelemetry`.
- `searchTool` records `cache.hit` / `cache.miss` and `search.outcome` (with `resultsLen`, `droppedCount`, `elapsedMs`, `stealthMode`).
- `searchParallelTool` records one `search.outcome` per result.
- `searchExtractTool` records `search.outcome` for the SERP portion.
- `extractTool` records `tool.error` when `EXTRACT_FAILED` is returned without an exception.
- All `catch` paths funnel through a new `recordToolError(deps, tool, e)` helper that records `tool.error` and, when the error's `ErrorCode` resolves to `PARSER_STALE`, additionally records `parse.stale`. h3 count is extracted best-effort from the error message regex; a structured signal can replace it once `search.ts` adopts typed errors.

#### healthTool telemetry stats
`healthTool` response now includes `telemetry: { enabled, files, events }`. When disabled, returns zero counts without touching disk.

#### Env vars
- `SURF_TELEMETRY` (default `false`): master opt-in flag.
- `SURF_TELEMETRY_ROOT` (default `{profileRoot}/telemetry`): jsonl storage directory.

### Changed
- `src/config.ts` `Config` gains `telemetryEnabled` and `telemetryRoot` fields, following the existing `cacheRoot` pattern.

### Tests
- 284 passing (was 261). New: `Telemetry` (23) covering opt-in no-op, UTC rotation, circular-data resilience, byte-guard truncation, sinceDays rolling windows, corrupted-line skip, percentile / movingAverage / ewma on numeric fields (null on empty, ignore non-numeric), and `size()` accounting.

### Notes
- The self-healing trigger logic that consumes telemetry and invokes `heal/synthesis` plus `heal/llm` is intentionally left out of this PR.

## [0.5.2]

### Fixed

- **Windows chrome exit 21 (single-instance forwarding)**: `detectChrome()` now prefers playwright's bundled chromium over the system Chrome install. The system Chrome shares Singleton IPC with the user's daily browser on Windows even with a unique `--user-data-dir`, forwarding launch args and exiting with `RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED` (21) before playwright can attach. Bundled chromium is a separate binary with no such conflict. Fallback order is unchanged for users without `playwright install`: `CHROME_PATH` env → bundled chromium → system Chrome paths.

## [0.5.1]

### Fixed

- **Windows pool worker EBUSY**: `cloneProfile` copied the live `main` profile, which NetworkService keeps SQLite-locked on Windows (`Default/Network/Cookies`, `Default/Safe Browsing Network/...`). Worker clones now read from a static `seed/` snapshot created once via `ensureSeed()` with a filter that skips chromium-locked basenames (SQLite DBs, LevelDB stores, caches, `*Network` subdirs). `bootstrap-auto` snapshots `seed/` right after the warm-up context closes. POSIX behavior unchanged.

## [0.5.0]

### Added

#### CAPTCHA recovery: 4 env-based modes
Single mode picked automatically from environment:
- `notify_spawn` (default): OS notification fires (osascript / powershell / notify-send), then headed Chrome opens. Works on macOS, Windows, Linux without `node-notifier`.
- `always_headed` (`SURF_HEADLESS=false`): headed Chrome opens, no notification (user is already watching).
- `remote_debug` (`SURF_REMOTE_DEBUG=true`): Chromium launches with `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`. CAPTCHA emits the active DevTools port (read from each profile's `DevToolsActivePort` file) and throws so the caller can attach `chrome://inspect` over an SSH tunnel. Loopback-only by default.
- `cloud_fail_fast` (`SURF_CLOUD_MODE=true`): throws `CAPTCHA_REQUIRED` immediately.

#### Pool fallback
`SearchPool.warm()` failure no longer hard-fails the server. After 3 consecutive warm failures (`POOL_FALLBACK_THRESHOLD`), `acquirePool` returns a sequential-context-backed handle that serves `runMany` / `searchOne` / `extractOne` from the single ctx instead of the worker pool. `getPoolHealth()` exposes `warmFailures` and `fallback`.

#### `withBackoff` utility (src/backoff.ts)
Minimal exponential backoff: `delay = initialMs * factor^attempt`. No jitter (full backoff with AWS jitter is planned for a follow-up). Options: `initialMs`, `maxAttempts`, `factor`, `isRetryable`, `onRetry`, `sleep` (test injection). 7 unit tests.

#### Version single-source-of-truth
- **src/version.ts**: exports `VERSION` and `PKG_NAME` from `package.json` via `createRequire`.
- **scripts/sync-versions.mjs**: `prebuild` hook syncs `package.json` version into `server.json` and `manifest.json` (including the `npx -y google-surf-mcp@<version>` arg).
- `src/agent.ts` `healthTool` no longer hardcodes the version string.

### Changed

#### English ad-marker regex
Tightened from `\b(sponsored|ads?)\b` to `\b(sponsored|advertisement)\b|(?:^|\s)ads?(?:\s*[·•‧▾\-\u2014]|\s*$)`. `Sponsored` and `advertisement` match anywhere; standalone `Ad`/`Ads` matches only at start/end-of-field or before a typographic separator. Avoids false-positive sponsored classification for organic titles like "Google Ads API docs" or "Ads Manager", while still catching SERP labels like `Ad · brand.com` or just `Ad`.

#### `SURF_REMOTE_DEBUG` exposed in manifest
`manifest.json` `user_config` adds a `remote_debug` boolean and maps it to `SURF_REMOTE_DEBUG`, so manifest-based installs can enable the headless-server DevTools recovery flow.

#### CAPTCHA recovery context lifecycle
`recoverHuman` only releases pool + sequential ctx for `notify_spawn` and `always_headed` modes. `remote_debug` keeps the existing Chromium alive so the user can attach DevTools and solve in-place.

### Fixed

- **PDF resource leak**: `extractPdfTiered` now wraps text extraction in `try/finally` + `pdf.destroy()` so PDF.js workers and text-layer state are released even on parse error.

### Removed

- `scripts/check-no-korean.sh` + `.githooks/pre-commit` + `package.json` `lint:nokr` script. The hook fired on staged Korean text in `src/*.ts`; English-only source policy now enforced by review only.

### Tests
- 238 passing (was 223). New: `withBackoff` (7), `captchaModeFromConfig` (4), `recoverFromCaptcha` modes (4).

## [0.4.7]

### Added

#### Tiered PDF extraction (`unpdf`)
- **src/extract-pdf.ts**: `extractPdfTiered(buf, mode, maxChars)` returns `full_text`, `abstract` (PDF page 1 text content), or `metadata_only` (page count). Detects PDFs via `%PDF` magic bytes (`isPdfMagic`) or `Content-Type: application/pdf` (`isPdfContentType`).
- **src/extract-meta.ts**: HTML meta-tag helpers: `findCitationPdfUrl`, `findAbstractFromMeta` (citation_abstract → dc.description → description → og:description), `findTitle`, `domainPdfTransform` (openreview, biorxiv/medrxiv, nature), `findPmcUrlFromPubmed`.
- **src/extract.ts**: new `discoverViaFetch` runs before Playwright. PDF magic / Content-Type → tiered PDF extract; `mode='abstract'` HTML → meta description; otherwise tries `findCitationPdfUrl` + `domainPdfTransform` candidates; PubMed → PMC chain. Skips Playwright for academic PDFs entirely.
- Coverage: arxiv, biorxiv, Nature, OpenReview, NeurIPS, JMLR, PMLR, Springer, PubMed (via PMC).

#### Multi-strategy SERP wire-up
The `STRATEGIES` array, geometric verification, and score-based classification from v0.4.5 are now wired into the live search path (previously only used by the self-healing pipeline).
- **src/search.ts**: `pickAndScoreResults` iterates `STRATEGIES`, evaluates each with `parseResultsInBrowser` + `verifyResultsGeometricInBrowser`, computes `aggregateConfidence`, early-exits when ≥5 results & ≥0.7 confidence, picks best-scored otherwise. `DROP_CLASSIFICATIONS` set drops `sponsored | knowledge_panel | related`. Returns `{ results, dropped, dropped_reasons }`.
- **src/parse.ts**: `parseResultsInBrowser` now returns `blockIndices` so filtered results align with their verify entries when ads precede organics.
- Search responses now include `dropped` count + `dropped_reasons` array in meta. `extract` and `search_extract` responses include `is_pdf`, `page_count`, `extraction_quality`.

#### `extract` mode parameter
- `extract(url, max_chars?, mode?)`: `full` (default, whole article), `abstract` (~1500 chars triage), `metadata` (PDF page count).
- `search_extract(query, limit?, max_chars?, mode?)`: `abstract` is the new default (~1500 chars per result, ~80% fewer tokens than full), `full` for whole bodies. Default `max_chars` adjusts to mode (1500 for abstract, 8000 for full).

#### SSRF hardening (extract path)
- **`plainFetch`** (src/extract.ts): manual redirect handling with `MAX_REDIRECTS=5`, `MAX_FETCH_BYTES=25 * 1024 * 1024` cap (bounded reader), `AbortController` timeout. Each hop runs `checkUrlAsync` and throws `SsrfBlockedError` on private addresses or redirect-limit exhaustion.
- Playwright `page.route('**/*', ...)` now blocks navigation requests to private addresses with `route.abort('blockedbyclient')`, so HTML fallback also enforces SSRF.

#### Auto-bootstrap on first call
- **src/bootstrap-auto.ts**: idempotent `autoBootstrap({headless, log})` with single in-flight Promise, profile cleanup on failure, direct-invoke detection. `npm run bootstrap` no longer required for the npx-only install path.
- **src/index.ts**: `ensureProfileReady` triggers `autoBootstrap` on first tool call (cloud mode requires a pre-mounted profile).

### Changed
- `extract()` accepts `ExtractOptions` (`{maxChars, mode, navTimeoutMs, fence}`); legacy `(url, maxChars)` signature kept for back-compat.

### Tests
- 223 passing.

## [0.4.6]

### Fixed
- **CHROME_PATH checked lazily**: existence is validated at browser launch instead of at startup, so the server starts and answers `tools/list` even when `CHROME_PATH` is unset or points to a missing binary.
- **Cross-platform `prepare` script**: was Unix-only (`2>/dev/null || true`), which broke `npm install` on Windows.
- **Cache write retry**: `set()` retries on transient Windows rename errors (`EPERM`/`EBUSY`/`EACCES`) and treats a persistent failure as a cache miss instead of throwing.

### Changed
- README: npm version + downloads badges.

## [0.4.5]

### Added

#### Multi-strategy parsing + result pipeline
- **src/parse.ts**: STRATEGIES array (3 priority-ordered: data-ved-anchor, class-mjjyud, hveid-jscontroller). `parseResultsInBrowser({strategy, max})` returns ParseSignals. Backwards-compat shim `parseResults(max)` preserved. Trailing "Read more" / locale equivalents trimmed from snippets.
- **src/verify.ts**: geometric region rejection. `verifyResultsGeometricInBrowser` returns per-block rect + organic/ad/sidebar signals + confidence.
- **src/score.ts**: 8-locale ad detection, result classification, composite scoring, `filterOrganic`.
- **src/triage.ts**: fault classification (selector_broken / blocked / rate_limited / network_error) with multi-signal voting.
- These power the self-healing pipeline; wiring them into the live search path is planned for 0.5.

#### Self-healing pipeline
- **src/heal/validator.ts**: Triple Gate validator: Gate A (geometric: ≥5 results, organic ratio ≥60%, mean confidence ≥0.5), Gate B (XPath stability: stable attributes preferred over class-only), Gate C (LLM confirmation). All three required before a PR is generated. A 3-query empirical test runs on anchor queries: 3/3 → apply, 2/3 → caution flag, <2 → escalate.
- **src/heal/synthesis.ts**: deterministic selector synthesis from stable attributes (`[data-ved]` → `div[jscontroller]` → `div[data-hveid]` → longest class token).
- **src/heal/llm.ts**: LLM verifier (Anthropic SDK optional peer dep; mock fallback when no API key).
- **scripts/repair/** + **.github/workflows/repair-pipeline.yml**: daily cron: detection → synthesis → Triple Gate → 3-query empirical check → PR draft. Auto-merge never; human review required.

#### Foundation
- **src/config.ts**: centralized env validation; `parseTz` validates IANA tz with fallback (no launch-time throw on invalid `SURF_TZ`).
- **src/types.ts**: full type registry (ParserStrategy, ParseSignals, GeometricVerification, ResultScore, FaultType, ErrorCode, ErrorInfo, BehaviorParams).
- **src/response.ts**: `formatToolResponse` (text + structuredContent), `toErrorInfo` (9 ErrorCodes), `fenceUntrustedContent`.
- **src/navigate.ts**: `navigateHome` consolidates duplicate goto sites with exact-match URL check.

#### Data layer
- **src/cache.ts**: JSON+fs unified cache with namespace, per-entry TTL, atomic write, and LRU eviction by mtime (`SURF_CACHE_MAX_ENTRIES`, default 1000). `search` results cached 24h by default (`SURF_CACHE_TTL_SEARCH_MS`); cache key is `query|locale|limit`.

#### Stealth cascade (src/cascade.ts)
The stealth plugin's evasion patterns are themselves a fingerprint. v0.4.5 makes bare playwright the default and the stealth plugin the fallback:

  Tier 1: stealth off  (bare playwright using the real profile's reputation)
    ↓ 1 CAPTCHA
  Tier 2: stealth on   (playwright-extra + stealth plugin)
    ↓ 2 CAPTCHA
  Tier 3: human (local) or fail-fast (cloud)

State is process-level so the sequential ctx and pool share it. `SURF_CASCADE_DISABLED=true` pins a single mode.

#### Cloud mode (SURF_CLOUD_MODE=true)
Composite flag: auto-enables `insecureTls` (`--ignore-certificate-errors`) + `noSandbox` (`--no-sandbox`) + `--disable-dev-shm-usage`, disables the worker pool (`search_parallel` / `search_extract` return a structured error), and replaces tier-3 human recovery with fail-fast `CAPTCHA_REQUIRED`. Each underlying flag is independently overridable.

#### Internal rate limiter (src/limiter.ts)
Sliding 60s window caps Google-facing requests (`SURF_RATE_LIMIT_PER_MIN`, default 10). Overflow waits briefly in a FIFO queue, then returns `RATE_LIMITED` + `retry_after_ms` rather than blocking past an MCP call timeout.

#### Humanlike behavior (src/humanlike.ts, opt-in)
Multi-action behavior session (7 action types, 4 mouse styles). 2-layer randomization: per-call parameter ranges + per-action jitter. Mouse cadence and overshoot derive from generated params. Modes: off / background / inline.

#### health tool
New 5th tool: reports cascade state (mode, per-mode CAPTCHA counts, transitions), rate-limiter usage, cache size, config. Read-only.

#### Extract hardening
- DNS-resolve SSRF guard: `checkUrlAsync` resolves host then validates IP, blocking DNS rebinding (evil.com → 127.0.0.1).
- Optional untrusted-content fencing on extract bodies.

#### Anti-bot launch flags
`--fingerprinting-canvas-image-data-noise`, `--webrtc-ip-handling-policy=disable_non_proxied_udp`, `--force-webrtc-ip-handling-policy`.

### Changed
- **MCP SDK migration**: `setRequestHandler` → `McpServer` + `registerTool` + Zod schemas. All 5 tools declare `inputSchema` + `outputSchema`; responses include `structuredContent`. Tool descriptions rewritten with usage guidance.
- **First-call reliability**: the sequential context is pre-warmed in the background on server start; a failed launch clears a stale profile lock and retries once.
- Tool annotations (readOnlyHint / idempotentHint / openWorldHint) on all tools.
- All v0.4.x lifecycle code (sequential ctx, pool, idle timer, drain shutdown) preserved.

### Dependencies
- Added: `zod ^4` (tool schemas).

### Internal
- `no-korean` lint hook (`.githooks/pre-commit` + `scripts/check-no-korean.sh`): source comments must be English; localized regex data is tagged `i18n-data`.

### Migration
- Backwards compatible: existing tools (search / search_parallel / extract / search_extract) keep names and input/output shapes.
- New env vars are all opt-in; defaults match v0.4 behavior.

### Tests
- 180 passing.

## [0.4.1]

### Fixed
- **`withTimeout` race (B1)**: when timeout fired, the underlying long-running operation kept executing on the same `BrowserContext`/`Page`, racing the next request that landed during the gap. Added optional `cleanup` callback (typically `closeSequential` / `resetPool`) that fires on timeout so the underlying op cannot leak. Extracted to `src/timeout.ts` with unit tests.
- **CAPTCHA on pool path didn't release `PROFILE_MAIN` (B2)**: `search_parallel` and `search_extract` only called `resetPool` before recovery, while the sequential ctx might still hold `PROFILE_MAIN`. Headed Chrome launch in `recoverFromCaptcha` then collided on `SingletonLock`. Pool paths now also call `closeSequential`.
- **`recoverFromCaptcha` had no mutex (B3)**: two concurrent in-flight requests both hitting CAPTCHA spawned two headed Chrome processes against `PROFILE_MAIN`, colliding on `SingletonLock`. Added module-level Promise singleton so concurrent callers share a single recovery. Also swallows `ctx.close()` errors (user closing the recovery window manually).
- **Pool deadlock when all workers die + rebuilds fail (B4)**: previously, a fully-dead pool with unrebuildable workers would push acquires to the waiter queue forever (no resolve, no reject). Added `MAX_REBUILD_FAILURES=5` counter (resets on successful rebuild) that throws fast, and a 60s waiter timeout that rejects pending acquires instead of hanging indefinitely.
- **`onHome` URL detection false-positives (B5)**: `url.startsWith('https://www.google.com/')` matched `imghp`, `finance/...`, `preferences`, etc., which lack the search textarea. The subsequent `sb.click({timeout:6000})` then waited 6s before throwing. Now exact-matches `https://www.google.com/` (with or without trailing slash).

### Added
- Tests: `withTimeout` cleanup-on-timeout (5 cases), `recoverFromCaptcha` mutex (3 cases), pool deadlock prevention (3 cases). Total: 32 tests pass.

### Internal
- `withTimeout` extracted from `src/index.ts` to `src/timeout.ts` for testability.

## [0.4.0]

### Security
- **SSRF guard in `extract`**: blocks private/loopback/link-local addresses (`127.x`, `10.x`, `192.168.x`, `172.16-31.x`, `169.254.x`, `localhost`, `0.x`, `::1`, `fc/fd/fe80::/*`). Set `SURF_ALLOW_PRIVATE=true` to allow. Env-only by design (per-call arg would let LLM bypass via prompt injection).

### Fixed
- **Sequential ctx idle close race**: in-progress close now blocks new launches via `ctxClosing` tracker. Previously caused profile-lock errors when a new request landed during close.
- **Pool ensure race**: `ensurePool` uses single-flight `poolPromise`. Previously `await closeSequential()` yielded mid-function, letting two callers both build a `SearchPool` (8 chrome processes, profile-lock collision).
- **Failed launch caching**: rejected `ctxPromise` no longer sticks forever. Next call retries instead of returning the cached rejection.
- **Pool waiters orphaned on close**: pending `acquire()` calls now reject with `pool closed` instead of hanging.
- **Pool warm partial failure leak**: if any worker fails to launch, the successfully-launched chrome processes are now closed before throwing (was leaking processes).
- **Dead worker handed to waiter**: `release()` now health-checks the worker and rebuilds before handoff (was handing a dead ctx to the next caller).
- **`acquire` after `close` hung forever**: pool now stays in `closing` state and rejects new acquires.
- **search.ts silent failures**: empty `try{}catch{}` removed. Wait errors with 0 results now throw with the actual reason. Parser-stale (h3 elements found but 0 results extracted) detected and thrown.
- **Redundant goto causing `ERR_ABORTED`**: `search()` skips `goto` when already on a usable google.com page. `launch()` already navigated there, second nav was racing in-flight subresources.
- **Inner timeouts exceeded outer**: 12+12+8=32s vs 30s outer caused outer to fire first with a generic message. Tightened to 5+4+4=13s plus click 6s, well within 30s.
- **`CHROME_PATH` silent fallback**: if env var is set but the file doesn't exist, throws explicit error instead of falling back to candidates.
- **CaptchaRecover false-positive**: also requires `!isBlocked(url)` so `/sorry/?continue=...search?...` doesn't count as a successful recovery.
- **Sponsored ads in results**: parser now filters `#tads`, `#tadsb`, `#bottomads`, `[data-text-ad]`, `[data-pcu]` and `[aria-label*="Sponsored"]`.
- **SIGINT/EOF killed in-flight ops**: shutdown now drains active ops up to 10s before closing ctx.
- **`SURF_IDLE_CLOSE_MS=0` was treated as default**: now correctly disables idle auto-close.

### Added
- `SURF_ALLOW_PRIVATE` env var (default `false`) for SSRF escape hatch on dev workflows.
- Parser returns `h3Count` so `search()` can detect stale selectors.
- Tests: SSRF guard (11 cases), pool close-rejects-waiters, pool acquire-after-close throws, parse h3Count + ad filter.

### Changed
- `VERSION` in `index.ts` is now read from `package.json` (was hardcoded).
- Handler errors log the full stack to stderr (visible in MCP client logs).
- `extract` handler returns `isError: true` when extraction fails with no content.
- `extract` handler no longer wraps in `withCaptchaFallback` (extract never throws `CaptchaError`).

### Removed
- Unused `ROOT` constant in `browser.ts`.
