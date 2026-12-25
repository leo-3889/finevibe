# Performance and resource limits

> **Read this when** changing file-preview/search limits, watcher or cache behavior, persistence throttles,
> bundle budgets, or paste/PTY output paths, or when asking whether a perf change counts as landed.
>
> **Key facts**
> - Every module-level `Map`/`Set` in `src/main` must be capped, teardown-bound, transient, or
> bounded-by-construction; `src/main/module-map-governance.test.ts` fails any unbound collection without an
> allowlist entry.
> - Renderer persist bursts are throttled: mutations within a 200 ms window coalesce to one serialize + IPC
> (`src/renderer/state/persist-engine.ts`, flushed at `beforeunload`); a lone mutation is written
> on the next frame.
> - No `execSync` belongs on the spawn lane: `spawnPty`/`spawnShellPty` must use the async resolvers
> (`getFullPathAsync`, `resolveBinaryAsync`, etc.) so nothing blocks the main process between launch request
> and `pty.spawn` (`src/main/pty-manager.ts`).
> - Bundle budgets gate the build: entry ≤ 350 KiB and total shipped JS ≤ 1400 KiB in
> `scripts/build-renderer.mjs`; raising either budget requires a commit explaining the growth.
> - `loadState()` serves `state.json` from a cache; anything rewriting the state file behind
> `saveState()`/`saveStateSync()` must call `invalidateStateCache()` first (`src/main/store.ts`).
> - When extraction semantics change, the search-index directory version (`search-index-v3`) must be bumped to
> invalidate persisted records (`src/main/session-search-index.ts`).
> - Main coalesces `pty:data` per session (one message per 4 ms window, or as soon as 64 Ki characters are waiting) and must flush the
> buffer before sending `pty:exit` so the renderer never tears down a pane before its last data
> (`src/main/ipc-handlers.ts`).
> - A performance improvement counts as landed only with A/B evidence: interleaved runs, discarded warmup,
> median + spread with the difference exceeding the spread; a passing unit test or code-reading estimate is
> UNVERIFIED.
> - Starred tab preload runs off the boot path with at most 2 CLIs booting at once (`STARRED_TAB_PRELOAD_CONCURRENCY`,
> `src/renderer/components/tab-preload.ts`; a slot is held until the CLI is ready, exits or times out). Ready CLIs
> stay resident, so total memory still grows with the number of starred tabs. It does not change `reportBoot` timing. Any latency claim still
> needs A/B evidence per the gate above.

> - Everything `main.ts` imports statically loads before the window exists. Load a heavy library on first use:
> the MCP SDK (`src/main/mcp-client.ts`), `jszip` (`src/main/session-export.ts`) and `electron-updater`
> (`src/main/auto-updater-lazy.ts`, 5 s after the window) cost over a second there.
> - The renderer ships one bundled stylesheet and preloads its static chunks; the `app` scheme caches compiled code, so
> every script URL must change with its content (`scripts/build-renderer.mjs`, `src/main/app-scheme.ts`).
> - At most `MAX_WEBGL_TERMINALS` (14) terminals hold a GPU context, below Chromium's limit of 16; the longest-unshown
> hidden terminal gives its context up (`src/renderer/components/terminal-utils.ts`). Numbers:
> [startup and everyday use](performance-measurements.md#startup-and-everyday-use-ab-2026-12-24).

**Sections**
- [File previews and search](#file-previews-and-search)
- [Session search work and storage](#session-search-work-and-storage)
- [Inspector event retention](#inspector-event-retention)
- [Pi/OMP discovery and remaining costs](#piomp-discovery-and-remaining-costs)
- [Codex rollout attribution scan cost](#codex-rollout-attribution-scan-cost)
- [Static footprint audit (2026-10-18): growth structures](#static-footprint-audit-2026-10-18-growth-structures)

These behaviours apply to the current source working tree. They have build and automated-test coverage;
packaged-app performance has not been measured.

## File previews and search

The file reader accepts text files up to 8 MiB. It displays a bounded page instead of building a document for
every line at once. Use Previous, Next, or raw-view go-to-line to reach another part of the file.

| Surface | Limit | What the user sees |
| --- | --- | --- |
| Text and Markdown preview | Page budget of 2,000 lines or 128 Ki characters | A partial-preview notice and navigation controls. Long lines may be cut short. Rendered Markdown can end inside a block at a page boundary. |
| Find within a file preview | Displayed page only | Matches outside the current page are not searched. Change pages to search another section. |
| Untracked Git diff | 256 KiB and 5,000 split lines | An explanatory message instead of an oversized diff. Files containing NUL bytes receive a binary-file message. |
| Global session search | Best 20 results; indexed text capped at 50 Ki characters per transcript, join separators included | Results search extracted user text, not every byte of a conversation. |
| Pasted clipboard image | 25 MiB decoded; PNG, JPEG, GIF, WebP, BMP, TIFF | An oversized or unsupported image attaches nothing: the paste is silent. Saved images live in the uid-suffixed paste dir under `os.tmpdir()` (`finevibe-paste-<uid>` on POSIX, `finevibe-paste` on Windows, created `0700`) and files older than a day are pruned. |

`KiB` means 1,024 bytes. Character budgets use JavaScript string length (UTF-16 code units), not bytes or
displayed symbols. These limits are code constants, not Preferences settings.

Sources: [file read and clipboard paste boundaries](../src/main/ipc-handlers.ts),
[preview paging](../src/renderer/file-preview.ts), [file reader](../src/renderer/components/file-reader.ts),
[Git diffs](../src/main/git-status.ts), and
[transcript index limits](../src/main/providers/transcript-utils.ts).

## Session search work and storage

Editing the search query, closing the palette, starting a newer search in the same window, or destroying that
window cancels obsolete work. Discovery checks the abort signal. Gemini discovery stats each transcript, skips
files above the indexer's 64 MiB file limit, and extracts the session ID from a bounded 64 KiB header read;
only when the header has no ID does it read the whole file, up to 8 MiB. Workers stop scheduling new indexing when cancelled; already-submitted
reads can finish and populate the cache. Concurrent requests share in-flight reads and a four-operation
indexing budget. This budget does not describe every filesystem operation in discovery or the rest of the app.

Workers score each transcript immediately and retain compact results. Result snippets and names are copied so
short string slices cannot retain whole transcript strings. The text cache holds at most 500 entries and 8 Mi
characters in total, counting original and lowercase forms together. These payload budgets are not a
measurement of total application heap usage.

The derived disk index lives at:

```text
<Electron userData>/search-index-v3/<provider>/<SHA-256-of-source-path>.json
```

The index contains extracted user text, its working directory and source version metadata. It is local
plaintext data; hashed filenames do not encrypt its contents. Source mtime, size and ctime determine reuse.
Each record's text is capped at 50 Ki characters, and its serialized JSON must fit within 332 KiB. Records for
sources absent from a completed, uncancelled provider discovery/index pass are pruned; the sweep is
rate-limited per provider — `claimPruneSlot` grants each provider one prune pass per 30 s
(`PRUNE_MIN_INTERVAL_MS`, `src/main/session-deep-search.ts:22,38-46,448`) — so repeat searches never re-walk the
index per keystroke. A cancelled pass can leave them until a later completed pass. A pass whose discovery
reported an incomplete scan root (`TranscriptDiscovery.complete` false, P2-70) counts as not-completed for
pruning: its records survive untouched, because a root that failed to list is not evidence its transcripts are
gone (see [provider contracts](provider-contracts.md)).

Disk usage scales with history; the Pi/OMP session bases are bounded by the 2 GiB per-base quota
(`SESSIONS_QUOTA_BYTES`, `src/main/launch-session-dir.ts`, A4 — startup + 24 h sweeps), and Preferences →
Storage (A5, `storage:scan`, `src/main/ipc-handlers.ts`) reports the userData subtree sizes with scan caps
surfaced as a `truncated` note. Eviction from the in-memory cache does not require reparsing an unchanged
transcript when its disk index remains valid. Search still performs discovery and reads index records, so it
is not free of filesystem work.

To rebuild the index, close FineVibe and remove only `search-index-v3` from its Electron user-data directory.
The next search rebuilds the required entries. This does not delete provider transcripts or the separate
`~/.finevibe/state.json` file. Preferences → Storage (A5) adds an in-app cache-clear control (`storage:clear`
in `src/main/ipc-handlers.ts`): Chromium caches (Cache/GPUCache/Code Cache/Dawn*Cache) plus Chrome-import temp
dirs, sessions and browser profiles never touched — the search index is deliberately not in that cache set, so
the directory removal above stays the rebuild path. Developers must change the index directory version when
extraction semantics change; the v2→v3 bump (P2-69) invalidated every pre-fix record because the Codex cwd
extraction fix changed the persisted working directory that search results carry.

Sources: [search coordinator](../src/main/session-deep-search.ts),
[disk index](../src/main/session-search-index.ts), [IPC cancellation](../src/main/ipc-handlers.ts), and
[palette](../src/renderer/components/session-search-palette.ts).

## Inspector event retention

Hook `.events` files are read in at most 64 KiB of new bytes per turn. Unfinished lines remain buffered,
including partial UTF-8 sequences. Backlogs schedule further reads without requiring a new file notification.
Individual JSONL records over 64 KiB are skipped through their next newline; malformed complete records are
also skipped. The reader resets when the file becomes shorter than its current byte offset.

The renderer keeps the newest events within both a 2,000-event limit and a 2 Mi-character budget per session,
measured as serialized JSON length for the session the inspector shows and as an estimate for the others. Individual renderer events over 64 Ki characters are skipped. Oldest
events are removed first. Events carry a monotonic ingestion `seq` (C2R-02): the timeline's expandable-row
keys are seq-prefixed and its append-guard compares the first event's identity, so the in-place rotation at
the 2,000-event cap no longer moves row details onto other rows or collapses valid expansions
(`src/renderer/components/session-inspector-timeline.ts:410`). The inspector is a bounded recent-history view,
not a complete event archive. These retention limits do not rotate the source event file; session cleanup
removes its hook files and pending continuation state.

Sources: [event reader](../src/main/bounded-event-reader.ts), [hook lifecycle](../src/main/hook-status.ts),
and [inspector state](../src/renderer/session-inspector-state.ts).

## Pi/OMP discovery and remaining costs

Pi/OMP ownership is reported per tab (session-report extension, 2026-12-10): each scan costs one `stat` of the
tab's report file, and the report (at most its last 64 KiB) is read again only when its size changed (or its last
read gave nothing usable) - no directory
listings, no transcript header reads, no per-directory generation history. The two-second poll remains the
correctness path; `fs.watch` on the launch dir only brings a scan forward. The rows below that measure header
reads per exclusive dir describe the pre-2026-12-10 watcher.

When a transcript's last meaningful entry does not fit the 16 Ki status window, a bounded 4 MiB fallback read
parses it (a search dump larger than the old 1 MiB bound left tab status frozen on its last value, because the
derived null suppressed writes); entries beyond the fallback yield no status and the status stays at the last
value written. The derived status is cached with the file size and reused while the size is unchanged. That
cache is an LRU capped at 512 paths (`MAX_STATUS_TAIL_CACHE`): reads and writes move a path to the newest
position and writes past capacity evict the oldest, so a closed session whose oversized final entry never
yields a status again cannot pin an entry for the process lifetime. `loadState()` likewise serves the parsed
`state.json` from an in-memory cache, refreshed by every save path; anything that rewrites the state file
behind `saveState()`/`saveStateSync()` must call `invalidateStateCache()` first.

This removes duplicate per-session snapshots and reduces idle directory enumeration. The per-launch directory
and known resume ID address the earlier cross-tab attribution paths in code. Registration scans still run on
the main thread, and watcher allocation and runtime resource use have not been measured at scale: real
main-thread delay, RSS and watcher-handle counts in the running app have never been measured — every bound in
this document is a code constant verified by unit tests on Windows, not a measured runtime cost. **PO-06
remains partially addressed.**

Sources: [Pi-compatible watcher](../src/main/pi-compatible-session-watcher.ts),
[fallback status reader](../src/main/providers/pi-compatible-transcripts.ts), and
[state store](../src/main/store.ts).

## Codex rollout attribution scan cost

For hookless Codex tabs, `src/main/codex-session-watcher.ts` scans `~/.codex/sessions/YYYY/MM/DD/` for
rollouts to attribute to pending tabs: `fs.watch` events are coalesced into one scan debounced at 500 ms
(`SCAN_DEBOUNCE_MS`), a tree walk runs at most once per second (`SCAN_MIN_SPACING_MS`,
`src/main/codex-session-watcher.ts:398`), and a 2 s poll fallback keeps scanning while any tab is pending.
Four bounds keep a scan cheap:

- Parsed `session_meta` is cached per path (`metaCache`, capped at `MAX_META_CACHE_ENTRIES = 256`, oldest
  evicted first, `src/main/codex-session-watcher.ts:70`) and invalidated by `(mtimeMs, size)`, so a rollout is
  read once per change, not once per scan. Before the cache, every scan re-read and re-decompressed every
  rollout in today's directory up to twice a second for the whole life of a pending tab.
- A `.jsonl.zst` meta read touches at most a 256 KiB compressed prefix (`META_PREFIX_BYTES`, `:57`) through a
  head-only read (`readHead`, `:114`) — the whole file is never materialized. `session_meta` is the FIRST
  line of the zstd frame, so a complete frame decodes to it. A cut frame decodes to nothing on Node 24; the
  background full decode and the next poll then supply the meta.
- When the prefix yields no usable meta line, `scheduleFullDecode` (`:159`) streams the file through the
  zstd decoder off the pairing path, stops at the first newline or `META_READ_BYTES` (64 KiB, `:49`) of
  decompressed output, and publishes the result — nulls included — into `metaCache` for the file's `(mtime,
  size)`, so a rollout version decodes once, never once per scan. The scheduling scan returns null (the tab
  stays pending); the 500 ms/2 s cadence picks the cached meta up. `MAX_COMPRESSED_META_FILE_BYTES` (8 MiB
  compressed, `:61`) gates this fallback (`readSessionMeta` `:227`); the plain `.jsonl` path stays bounded to
  the 64 KiB head (`readSessionMeta` `:225`).
- The tree is zero-padded `YYYY/MM/DD` and the walk is newest-first, so year/month/day directories whose names
  sort below the oldest pending registration (minus the 60 s `MTIME_SKEW_MS` window) are pruned by name — no
  stat, no readdir. A day directory that survives name pruning and has an older mtime costs one stat. A scan
  is O(recent days) no matter how much Codex history exists on disk.
- Watcher shape (S2-05): Node's Linux recursive `fs.watch` spends one inotify watch per subdirectory, so on
  Linux the rollout watcher is a non-recursive chain — `SESSIONS_ROOT` plus the current `YYYY`, `YYYY/MM`,
  `YYYY/MM/DD` dirs, armed and retired on every scan tick as the calendar rolls (`armCurrentDateDirs`; dir
  watchers `armDirWatch`); win/mac keep the single recursive handle (`fs.watch(SESSIONS_ROOT, { recursive:
  true })`). The 2 s poll stays the correctness backbone on every platform.

Honest bound: these are structural removals of repeated I/O, verified by
`src/main/codex-session-watcher.test.ts` (meta parsed once per change, bounded prefix reads counted inside the
`fs` mock; day pruning by name). The measured cost in a running app — scan wall-time against years of history,
decompression peaks, watcher handles — remains unmeasured, like the Pi/OMP numbers above.

Sources: [Codex session watcher](../src/main/codex-session-watcher.ts).

## Static footprint audit (2026-10-18): growth structures

A full static audit of main + renderer verified every bound above against source and found the
registry/watcher/pane layers correctly bounded: no unbounded main-side PTY output buffering (the 4 ms coalescing window is capped), streaming launcher
download, and one-shot child processes reaped synchronously. The 2026-10-18 claims "no per-spawn listener
accumulation", "no watcher or polling retention for closed sessions" and "singleton timers only (four 2-second
pollers, each a no-op while its registry is empty)" were corrected by the 2026-10-21/22 Wave E audit: the idle
main process runs ~14 timers (the 2 s Claude `cleanup()` sweep and the 2 s per-session `readStatus` poll were
real; pi/OMP scanning is watcher-driven (250 ms debounce, 1 s floor) with a 2 s full-sweep poll backbone and a
30 s directory-listing cache, since replaced by one report file per tab, PA-01/02; git-watch cleanup covers all per-session state, PA-16; worktree
polling is every third git poll, with an immediate kick on project switch, PA-17). Structures that grew without a
code cap, with their Wave E disposition:

| Structure | Location | Growth | Planned fix |
| --- | --- | --- | --- |
| `PersistedState.projects[].sessionHistory` | `src/shared/types.ts`, rows created for every session at spawn | fixed (PA-06): soft cap 500, but bookmarked and `active` rows were exempt from pruning, so a crash-orphaned `active` row and bookmarks accumulated without limit; the dominant term in every full-state save | `enforceHistoryCap` exempts only the newest 50 bookmarks (`BOOKMARK_EXEMPT`) and `active` rows with a live tab |
| Renderer persist burst | `src/renderer/state.ts` `persist()` → `src/main/store.ts` `saveStateSync` | fixed `ffcd283`: each persist serializes the whole state and structured-clones it over IPC, and mutation bursts (kanban sync, session moves, title adoption) used to pay that per mutation | leading-edge 200 ms throttle coalesces a burst to one IPC, `beforeunload` flushes; the store's per-save transient (object graph + JSON string + Buffer, ~2–3× payload) remains, capped by the history fix |
| Zip export sidecars | `src/main/session-export.ts` `sidecarPaths` | fixed (PA-20): all sidecar files, `.events` included, were buffered whole; the source `.events` file has no size cap on disk (64 KiB is the read budget, not the file size) | each sidecar streams through the zip with `createReadStream`; a half-written zip is unlinked, never left as a backup |
| xterm scrollback | all three `new Terminal({...})` sites | fixed (PA-29): library default 1,000 lines/tab (~240 KB UTF-16 at 120 cols) was a bound by omission | `TERMINAL_SCROLLBACK = 5000` in `src/renderer/components/terminal-shared.ts:12`, set at all three sites |
| `hook-status` `lastMtimes` | `src/main/hook-status.ts` | fixed (PA-15): rows for one-shot files (e.g. `.toolfailure`) lingered after the file was unlinked, until session cleanup | a sweep at the safety-net cadence (`SAFETY_NET_POLL_MS` 30 s while the push watcher lives, `WATCHER_DOWN_POLL_MS` 2 s without it — row 18) deletes every row whose file is gone, no exemptions; session cleanup prunes rows the last `readdir` lacked |
| Push-only listener arrays | `sharing/share-manager.ts`, `session-inspector-state.ts` | fixed (PA-32): no public unsubscribe (latent — today one module-scope caller each) | `share-manager.ts` returns an unsubscribe closure; the inspector feed still has none, with its one module-scope caller |
| File-tree directory cache | `src/renderer/components/file-tree.ts` `entryCache` | fixed (PA-30): one entry list per directory expanded during the session, freed only on collapse/project removal | LRU cap 2,000 directories (`ENTRY_CACHE_MAX_DIRS`), Map-insertion recency; every user-initiated expand and panel re-render evicts the subtree and re-reads from disk (`refreshFolderCache`, 5a4b9bd) |
| Per-launch session dirs | `src/main/launch-session-dir.ts` (`<userData>/pi-sessions`, `<userData>/omp-sessions`) | fixed: one directory per Pi/OMP start/resume, never removed — unbounded on disk, and `listLaunchSessionDirs()` cost one `stat` + one sidecar `readFile` per directory on EVERY global session search (~2,000 synchronous syscalls per search at 1,000 tabs) | 30-day retention window (`LAUNCH_SESSION_RETENTION_MS`), swept at boot, every 24 h, and once per provider base per process at launch, deferred off the spawn path to a `setImmediate` and capped at 200 directories per pass; the same age filter gates the search listing. Since 2026-12-09 (P0) a dir holding a `*.jsonl` transcript is never deleted, so these bases are no longer disk-bounded for transcript dirs; since P4 (2026-12-10) a Pi/Pi-Bolt dir whose transcripts are copied into the CLI store is marked `.store-copy.json` and skipped by search (OMP dirs stay listed in place) |
| Per-launch session dirs — A4 sweeps/quota (2026-10-23) | `src/main/launch-session-dir.ts` (`startSessionRetentionSweeps`, `enforceLaunchSessionQuota`) | the row above's arming was launch-only: an install that never launches Pi/OMP grew the two bases forever, and a heavy user's bases had no disk bound inside the 30-day window | startup sweep on a `setImmediate` + unref'd 24 h re-arm (daily tick also runs `sweepEnumerationCaches()`), plus a 2 GiB per-base quota (`SESSIONS_QUOTA_BYTES`): over quota, expired transcript-less dirs evict oldest-first (sidecar `createdAt` → dir mtime) under the same all-timestamps-past-window predicate; a dir holding a transcript is never evicted (P0, 2026-12-09); young dirs survive; `PRUNE_SCAN_LIMIT` bound and P2-57 ordering reused |
| `enumerateCache` | `src/main/ipc/fs-domains.ts` | fixed (B1): one entry per cwd enumerated in the session (Quick Open listings), freed only by the 30 s TTL / `git:changed` on the cwds someone revisited | LRU cap 64 cwds (`ENUMERATE_CACHE_MAX`), read-hit touch + oldest eviction; `sweepEnumerationCaches()` drops TTL-expired entries between invalidations |
| `outsideHomeConsent` | `src/main/ipc/fs-domains.ts` | fixed (B1): one consent answer per home-outside dir canonicalized in the session (every Add-Project keystroke prefix on a home-outside root) | FIFO cap 200 (`OUTSIDE_HOME_CONSENT_MAX`), oldest answer evicted first (mirrors `MAX_CONSENT_DIR_RECORDS`); an eviction costs a re-prompt, the safe direction |
| `rootCanonicalCache` | `src/main/fs-utils.ts` | fixed (B1): gate-root canonical forms live for the process, dropped only when the project/profile root set changes | LRU cap 1,024 (`ROOT_CANONICAL_CACHE_MAX`), read-hit touch + oldest eviction |
| `gateRootCanonicalByPath` | `src/main/store.ts` | fixed (B1/B2): per-path gate memo cleared only by the test-only `invalidateStateCache`, so production grew it per project path and could keep a stale realpath after project add/remove | FIFO cap 200 (`GATE_ROOT_CANONICAL_MAX`); `store:save`/`store:save-sync` now call `invalidateStateCache()` whenever `invalidateCanonicalPathIfRootsChanged` reports a root-set change |
| `foldsCaseByDir` | `src/main/settings-guard.ts` | fixed (B1): one case-fold probe result per dir probed in the session | FIFO cap 200 (`FOLDS_CASE_BY_DIR_MAX`), oldest evicted first; the eviction cost is one re-probe, never a policy change |
| Legacy `Vibeyard`/`vibeyard` userData tree | `src/main/userdata-migration.ts` | fixed (A3): the copy-only migration contract left the whole legacy Chromium tree (browser state, caches, cookies) on disk for the machine's life after every cutover install | ledger-driven retirement (`retireLegacyUserData`, run at startup after the migration): deletes a legacy appData tree only after a 30-day grace (`RETIRE_GRACE_MS`), a destination integrity check against the migration ledger's `fileCount` (`userData/.finevibe-migrations.json`) and with no `retire-legacy-user-data.off` opt-out; pre-ledger copies (`fileCount: -1`) are never auto-retired; the home tree (`~/.vibeyard`) is out of scope; outcomes land in `userData/legacy-retirement.json` (`getLegacyRetirementStatus()`) |

Sources: [state store](../src/main/store.ts), [session export](../src/main/session-export.ts),
[hook status](../src/main/hook-status.ts), [terminal pane](../src/renderer/components/terminal-pane.ts),
[file tree](../src/renderer/components/file-tree.ts).
Per-launch retention policy: a directory holding any `*.jsonl` transcript is never expired (P0, 2026-12-09: it
was the conversation's only copy; P4 copies Pi/Pi-Bolt ones into the CLI store at boot, but the source is
kept). The P4 copy pass (`copyLegacyLaunchTranscripts`) runs once per boot on a `setImmediate`, yields between
files, and skips dirs whose marker says the copy is complete, so after the first pass it costs one readdir plus
one `lstat` and one small marker read per dir. Any other directory is expired only when every timestamp it exposes is older than 30 days — the
`.finevibe.json` sidecar's `createdAt`, the newest `*.jsonl` mtime, and the directory's own mtime (the
last-activity proxy for pre-sidecar dirs and launches that never wrote a transcript). A resumed tab rewrites a
fresh transcript, so its old sidecar never gets it deleted; a directory whose age cannot be established is
kept. The sweep is armed by `ensureLaunchSessionDir()` — which every Pi/OMP start/resume calls — on a
`setImmediate`, so the scan never runs on the spawn path (scout-2 P2); it uses `lstat` only (symlinked
directories are skipped, never followed) and removes paths built by joining the provider base with a single
`readdir` name, so it cannot escape its own base directory. Search visibility follows the same rule: a
directory with an in-window mtime, or holding any transcript, is listed; only transcript-less directories past
the window are filtered out before their sidecar is read, and the provider then skips dirs whose
`.store-copy.json` marks a complete copy (their transcripts are listed from the CLI store); in a partly copied
dir only the files already copied are left out. Scan bound: at most `PRUNE_SCAN_LIMIT =
200` dirs are examined per pass (`src/main/launch-session-dir.ts`) — an examined candidate costs ~5–6 sync
syscalls (lstat + sidecar read + transcript readdir + per-jsonl lstat), so the bound sizes a bounded sweep,
not a whole-tree walk. On an over-limit base
the names are first ordered by dir mtime ascending (`oldestDirsFirst`, one extra `lstat` per name, over-limit
only), so each pass examines the 200 oldest dirs. Expired dirs past those wait for a later pass, and while 200
older dirs hold transcripts (never deleted) they are not reached at all; symlinks, non-dirs and vanished entries are parked behind the real dirs and
never displace an examination slot. A dir with an in-window mtime is undeletable by the AND rule above.


Legacy userData retirement (A3, copy → verify → retire): the migration stays copy-first, and
`retireLegacyUserData()` — called at startup right after `migrateLegacyUserData()` — closes
the lifecycle from the ledger. Every clean copy pass records
`{id, from, to, completedAt, fileCount, copiedBytes}` in
`userData/.finevibe-migrations.json`. Gates per record: 30-day grace from `completedAt`
(`RETIRE_GRACE_MS`), destination integrity (dest subtree file count ≥ the recorded count), no source file newer than the copy and no unreadable source folder,
no `retire-legacy-user-data.off` opt-out in userData, the source strictly under appData (the
home tree `~/.vibeyard`, still read by the project importer, is never deleted), and a
verified record — a pre-ledger copy (`fileCount: -1`) is only reported `unverified`.
Removal is `fs.rmSync` recursive; every outcome (`removed`/`kept`/`unverified`/`error`,
`bytesFreed`, `reason`) appends to `userData/legacy-retirement.json` (FIFO-capped at 50
entries), read back by `getLegacyRetirementStatus()`. Covered by
`src/main/userdata-migration.test.ts` (retirement suite).

Neither pass may hold the main process: the boot sweep runs while the window loads, and sizing a
used base (142 dirs, 1,302 files) froze it for about a second. The window sweep yields before each
dir and the quota sizes with asynchronous calls (`dirSizeBytes`, shared with the storage report).
Each dir's checks and removal, and the whole eviction pass, stay in one synchronous block so a
launch cannot claim a dir in between.

A4 sweep arming details: `startSessionRetentionSweeps(onDaily)` sweeps all three provider bases
mirroring the per-launch `setImmediate` arm, re-arms on an unref'd 24-hour `setInterval`
(stop handle returned; main.ts passes `sweepEnumerationCaches` as the daily co-task), and
each pass runs the window sweep before the quota. The quota's eviction scan is bounded by
the same `pruneScanLimit` as the window sweep, oldest dirs first, with the same limit: candidates
behind 200 older dirs that hold transcripts are not reached. The per-launch `ensureLaunchSessionDir()` arm
is unchanged.

Covered by `src/main/launch-session-dir.test.ts`.

### Cache governance

Every module-level `Map`/`Set` in `src/main` is process-lifetime, so it MUST be
**capped** (exported cap constant + LRU/FIFO eviction, the `fs-utils.ts` idiom
used by the B1 rows above), **teardown-bound** (every key dropped on
exit/destroy/stop), **transient** (in-flight promise/marker maps the operation
itself clears), or **bounded-by-construction** (keys from a small fixed set).
`src/main/module-map-governance.test.ts` enforces this: it scans `src/main`
for zero-indent collection declarations and fails on any collection without a
bound-class allowlist entry, so a new module-level `Map`/`Set` cannot land
without a reviewer recording its bound.

Dated measurement runs, probes, the measurement protocol and the A/B validation gate live in [performance-measurements.md](performance-measurements.md).