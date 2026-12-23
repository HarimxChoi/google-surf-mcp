# Changelog

## [1.2.1]

The goal of this version is faster search and fewer tokens without losing accuracy.
1.2.0 was published from an earlier build by mistake. So the AI answer, the main points from `extract`, the saved pages and searches, the smaller answers and the Korean questions are only in 1.2.1.

### Added
- Google's AI answer: `search` and `search_parallel` return it as `ai_answer` with its source links. `search_parallel` gets it only for the first query, and you can choose up to 3 queries with `ai_answer_for`. It can take up to 4.5 seconds. If Google doesn't prepare an answer, there is no wait. `SURF_AI_ANSWER=false` turns it off.
- Fast search (`SURF_RESEARCH_FAST_SEARCH`, on by default): It keeps the indexes in memory and saves a copy on disk. It also finds code by the words of its functions, files and settings.
- Search in several projects: It ranks all matches together by score. It also shows what other projects know about the same paper, address or name.
- `memory compact`: It cleans and rebuilds the local database in one run. It removes unused rows, merges repeated facts and deletes old jobs. The old copy is not touched.
- Automatic compaction: A large database from an older version is compacted when you are not using it. If a request comes in, it stops and answers first. The old copy is kept. `SURF_RESEARCH_AUTO_COMPACT=false` turns it off.
- `query_variants` in `search` and `search_parallel`: You can send other wordings of a question for the saved knowledge of a project. Google gets only the query.
- Korean questions: Many saved texts are English, so Korean questions missed them. So I added a list of about 900 technical terms. It works when there is no English wording.
- `meta.search_hint`: It asks for an English wording if a question in another language comes without one.
- `job requeue`: It runs stopped jobs again. `doctor` also shows the state of jobs and the build.

### Fixed
- Google results: Google hides many addresses behind its redirect link, and those results were dropped. Now they stay with the Google link and the site name. When Google asks for a human check, the server stops opening links. `extract` returns `ADDRESS_HIDDEN` if a link can't be opened.
- First search: It takes about half the time when a large project has no saved index.
- Search indexes are rebuilt in the background after a project changes. So the next question doesn't wait for them.
- English words with a Korean ending like "GPU에서" match the English word.
- `extract` reads HTML from the first response and opens the browser only when the page needs it (thanks to KoscheiiB, #18 and #19). Pages that load tables with scripts still use the browser. `refresh=true` always uses it.
- `extract` waits for the data of a page that shows only a little text.
- `search` and `search_parallel` use the same indexes as `project_memory_search`. So they find code from plain questions. Web pages and saved items share the results equally.
- `rebuild` and `sync` with `wait_for_completion=true` return only when the files can be searched. Before that, `degraded_lanes` shows that code is missing.
- The database opens again after a power cut, even if another program got the old process ID.
- A request that meets a stopping worker goes to the next worker. It failed before.
- The database closes after running queries finish. The engine could stop the whole process before.
- Background jobs continue after a restart. They save progress in small steps, and a job that keeps stopping doesn't run forever.
- Some lookups lost rows without an error (an indexed condition with more conditions and a limit). Metadata facts, source checks, old code rows and filtered vector search had this problem.
- A document is indexed again when its text goes back to an older version. The job stopped with an error before.
- Large projects don't reach the query time limit when they read source files.
- One forgotten project with unfinished jobs doesn't block the recovery of other projects.
- The tokenizer reads each long text only once. Long texts were very slow before.
- Codex hooks: Oversized tool output is replaced without breaking nested calls. Secrets stay hidden and exit codes stay the same.
- Shell guard: It allows waiting for a process and searching source files. It still blocks polling loops.
- Search runs before background work, and memory is checked even when there are no requests.
- Search reads only the rows it needs with an index, not the whole table. The scores are the same.
- Vectors are compared exactly for up to 1,024 vectors. Larger projects still use HNSW.
- Old chunks and chunks of other documents don't appear in results.
- A failed catalog job can run again without a new revision.
- Graphs of several projects are published one at a time, and unchanged rows are not written again.

### Changed
- `extract` saves the full text and returns only the main points. With `query`, it returns the matching parts. Without it, it returns the beginning and the first sentences of the main sections. `max_chars` sets the length. `response_content=full` returns the text from the beginning (up to 50,000 characters).
- Saved pages: If a project read a page within one day, it comes from the database. `refresh=true` reads it again.
- Saved searches: The same query is searched once a day. `search` and `search_parallel` share the results.
- `abstract` mode reads the text of the page. It returned only the page description before.
- Link addresses and PDF layout spaces are not in the answers. `links=true` keeps the addresses. The saved text and quotes are the same.
- Answers don't have repeated ids, hashes, offsets and timings. `meta` appears only when you need to check something. `SURF_RESPONSE_DETAILS=true` returns everything, and `google-surf-collect` uses it for its files.
- `project_memory_search` returns all requested results. The first 3 results have more text than the others.
- `extract` returns `evidence_ranges` and not `evidence_spans`. You can copy them to `exclude_ranges`.
- Tool descriptions are 29% smaller, and a smoke test checks their size.
- Tool descriptions ask for short plain Google queries. Use `site:` or quotes only when a plain search is not enough.
- Node.js 22.12 or later is required. CI tests Node 22 and 24 on Linux, Windows and macOS.
- MCP, HTTP, validation, PDF, browser and test packages are updated. The SurrealDB engine is the same.
- `health` shows if the embedding model is loaded.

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
