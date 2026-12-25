# Provider features: statusLine consent, plan mode, charters, review spawn

> **Read this when** changing the statusLine consent gate, plan-mode flags, project lead charter injection, or the on-complete lead review spawn.

Part of the [provider contracts](provider-contracts.md). The provider registry, profile resolution, spawn argv/env, transcript lookup and search indexing live in [the provider contracts](provider-contracts.md).

## StatusLine consent (settings-guard)

Hooks install without asking; the **statusLine** does not. Overwriting a foreign (non-FineVibe) statusLine
command in a config dir requires a recorded consent decision, and every path that writes a statusLine into a
dir it does not own — every provider, new ones included — must go through that gate. The contract lives in
`src/main/settings-guard.ts` and is documented in full in [HOOKS.md → StatusLine consent](../HOOKS.md); what
the provider layer owes it:

- The record is `Preferences.statusLineConsent` + `statusLineConsentCommand` for the default Claude dir, and
  `statusLineConsentByDir[consentDirKey(dir)]` for every managed profile dir (P1-14) — a provider never reads
  or writes another dir's record, and `recordDirConsent` is the map's only write site.
- `granted` binds to the exact foreign command it was asked about; a new/unknown foreign command is a new
  conflict and re-prompts. `declined` freezes the foreign command: `validateSettings` reports fine, and the
  Setup badge and Fix Settings CTA leave the provider alone (SA-P2-1) — a repair path must never perform the
  Replace the user declined.
- `settings:reinstall` / `settings:declineStatusLine` gate their `configDir` through `isManagedMcpConfigDir`
  before touching disk; a decline without a `configDir` is ignored, because the boot modal owns the global
  record (SA-P3, settings audit).
- Consent is main-owned state: the renderer's whole-state persist load-then-grafts it (SA-P1-1), so a renderer
  save can never erase a decision made post-load in the boot modal.

## Plan mode (`planModeArg`)

`planModeArg` is a provider's startup flag for the CLI's native plan mode. Set it ONLY after the exact startup
form is observed working on an installed binary — unknown flags make these CLIs exit at startup, bricking
every spawn. `buildPlanSessionArgs` (`src/renderer/state/specialized-sessions.ts`) drops plan mode for
providers without the flag; `isPlanModeSupported` gates every plan-mode surface — the New Session modal row,
the Preferences → Setup plan-mode row (for the selected default coding tool), and the Kanban task modal
(disabled + tooltip, never a silently ignored tick) — and `resolvePlanModePreference` turns `Preferences.planModeDefaults`
into the quick-send / New-session / Kanban-create default tick (absent = on for plan-capable providers).

| Provider | `planModeArg` | Verified against | Status |
|----------|---------------|------------------|--------|
| Claude Code | `--permission-mode plan` | Claude Code docs | Enabled |
| GitHub Copilot | `--mode plan` | Official CLI reference (`--mode=MODE` choices `interactive, plan, autopilot`; `--plan` shorthand) | Enabled |
| Gemini CLI | `--approval-mode=plan` | Official docs (approval mode `plan` = read-only) | Enabled |
| Codex CLI | — (unset) | Probed 2026-10-28 (codex-cli 0.164.0): no TUI startup plan flag exists (`collaboration_modes` stage `removed`; `--collaboration-mode` is `codex exec`-only) | No startup flag; the planned `planModeStartupInput` fallback is not built |
| Pi | — (never) | Author's explicit non-goal (pi-mono blog + README): "pi does not and will not have a built-in plan mode" | Permanent non-support |
| Pi-Bolt | — (never) | Pi fork (Pi v1.4.0) — inherits the author's explicit non-goal verbatim | Permanent non-support |
| Oh my Pi | `--plan-yolo` | omp/18.12.3 live binary, 2026-10-21 | Enabled |

Probe results (2026-10-21):

- **Oh my Pi** — `omp --help` (omp/18.12.3) advertises `--plan-yolo`: "Force read-only plan mode at start,
  auto-approve the plan on the model's first resolve call, then switch to --plan-yolo-into to implement it". A
  live spawn confirmed enforcement: a write-tool request was refused ("Plan mode is active… the write tool is
  restricted to `local://` planning artifacts") and no file was created. omp exits on unknown flags
  (`--definitely-not-a-flag` → `Error: unknown flag`), so flag acceptance is proof of existence. Traps:
  `--plan <model>` selects the plan-role model, NOT plan mode; the handoff target `--plan-yolo-into` (default
  the `@smol` role) must have auth at startup, else the spawn exits (`error: No API key for …`); `--config`
  takes an overlay FILE path, not inline `key=value`; `plan.defaultOnStartup` (boolean, default `false`,
  verified via `omp config get`) backs the config-dir fallback route.
- **Codex CLI** — plan mode is GA (rust-v0.94.0 collaboration mode; TUI `/plan` / Shift+Tab), but
  `--collaboration-mode` exists only on `codex exec` (headless JSON, incompatible with FineVibe's PTY
  terminal), there is no TUI startup parameter (openai/codex#13377 — the startup config field is removed on
  main), and the binary is not installed here, so the probe never ran: the flag stays UNSET. A future probe
  that finds a startup form sets `planModeArg`; if none exists, the fallback is startup `/plan` PTY input
  (`planModeStartupInput` capability — its own plan).
  - **Probe ran 2026-10-28** (`codex-cli 0.164.0`, installed via npm): `codex --help` has no mode/plan startup
    flag; `codex features list` reports `collaboration_modes` stage `removed` (effective `true`); `-c
    mode=plan` is accepted (`-c` is the generic config passthrough and accepts arbitrary keys, so acceptance
    proves nothing). Conclusion: no startup form exists → `planModeArg` stays unset permanently; the shipped
    route is the `planModeStartupInput` fallback (its own plan, per the contract above). The provider comment
    in `src/main/providers/codex-provider.ts` still reads "VERIFICATION-PENDING / could not run" — it is
    concurrent-session-owned; its text update lands with that lane's commit.

## Project lead charter injection (M1)

A project with `ProjectRecord.lead.enabled` injects its charter into **every** provider launch in that
project. The composition is renderer-side and happens at the single spawn choke point — `composeLeadLaunch`
(`src/renderer/state/session-factory.ts`, called from `spawnTerminal` in
`src/renderer/components/terminal-pane.ts`) — so **main knows nothing about leads**: the charter rides the
`systemPrompt` / `initialPrompt` parameters `buildArgs` already transports, through the same quoting lanes as
any prompt (`systemPromptArg` for the Windows Pi-compatible file redirect).

| Provider | Lane the charter rides | argv shape |
|----------|------------------------|------------|
| Claude Code | `systemPrompt` (`systemPromptInjection: true`) | `--append-system-prompt <charter>` |
| Codex CLI | `systemPrompt` | `-c developer_instructions=<charter>` |
| Pi | `systemPrompt` | `--append-system-prompt <charter>` (Windows quote-bearing charters ride the `system-prompt.md` path, `systemPromptArg`) |
| Pi-Bolt | `systemPrompt` | same as Pi (shared `pi-compatible-provider.ts buildArgs`) |
| Oh my Pi | `systemPrompt` | same as Pi — audit row 37 CLOSED: the file-path form is confirmed on omp/18.15.0 (`omp --help`: "Append text or file contents", plus a live append-and-strace run; `omp-provider.ts` carries the verbatim evidence), so a Windows quote-bearing OMP charter rides the `system-prompt.md` path exactly as Pi/Pi-Bolt's does. The same confirmation is what makes the path-spelling guard above load-bearing for OMP. |
| GitHub Copilot | `initialPrompt` (`systemPromptInjection: false`) | `-i "[Project lead - <name>]\n<charter>\n[/Project lead]\n\n<prompt>"` |
| Gemini CLI | `initialPrompt` | `-i "<fenced charter>\n\n<prompt>"` |

Rules, pinned by `src/renderer/state/session-factory.test.ts` (argv per provider) and the spawn suite of
`src/renderer/components/terminal-pane.test.ts`:

- **Never replaces, always composes.** On the system-prompt lane the charter is the whole value when nothing
  else flows; when a prompt already flows (a team member's persona, a queued plan prompt) the charter is
  appended **after** it inside the same parameter, fenced `[Project lead - <name>] … [/Project lead]`. On the
  initial-prompt lane the fence goes **in front** of the queued prompt.
- **No lane, no prompt, no charter.** Copilot/Gemini have no system-prompt flag, so a launch with no queued
  prompt carries nothing — pushing the charter alone would make the CLI act on it as a user request. That is a
  coverage limit of M1, not a bug: such a launch is byte-identical to the pre-feature argv. The same applies
  to every spawn after the first (Restart Session, crash respawn, window reload): the queued prompt is
  consumed at the first spawn (`src/renderer/components/terminal-pane.ts` pendingPrompt drain), so a resumed
  Copilot/Gemini launch carries no charter. The system-prompt lane (Claude/Codex/Pi/Pi-Bolt/OMP) is unaffected
  — it is recomposed from the project record on every spawn.
- **Zero delta when the feature is off.** No `lead`, `lead.enabled: false`, or a blank charter return both
  parameters untouched; the argv is byte-identical to the pre-feature launch (pinned per provider).
- **Cap, never truncate — and it gates injection, not the record.** The charter is capped at
  `LEAD_CHARTER_MAX_BYTES` (4 KiB UTF-8, `src/shared/types.ts`) by the settings dialog; a hand-edited
  `state.json` charter over the cap makes `composeLeadLaunch` throw naming the size **on the paths that
  inject**, and the pane surfaces the refusal on the spawn overlay instead of shipping a clipped charter. A
  no-injection launch (no lane + no queued prompt) never throws — it carries no charter.
- **Windows ceiling: a quote-bearing charter can refuse a cmd-fallback spawn.** The charter rides the existing
  prompt lanes verbatim; `systemPromptArg` redirects a Windows system prompt containing a double quote into
  `system-prompt.md` (above), which covers the systemPrompt lane. The initial-prompt-lane prefix
  (Copilot/Gemini) has no file redirect: on the `cmd.exe /c` fallback `quoteArgForCmdExe` rejects argv
  containing unrepresentable double quotes, so a charter embedding `"` refuses that spawn (the shim-direct
  path is unaffected). Operator fix: reword the charter; product fix would be a file redirect for `-i` — not
  built (ponytail).
- Session-scoped by construction: M2's review spawns and M3's resident lead are separate lanes and are not
  injected here. Swarm-mode panes are ordinary launches, so they ride the same charter (plan §Injection:
  "every provider launch in that project").

## On-complete lead review spawn (M2 / I3)

The lead's "accountable" half runs a SECOND, hidden spawn of the project's provider binary per reviewed
session (`src/main/lead-review.ts`, `runLeadReview`). It is not a PTY launch and not a tab: `execFile` with
the argv array (no shell), the project path as cwd, `stdin` ended immediately (a provider binary on this lane
is a TUI, and an interactive CLI handed a prompt through a pipe it never sees closed would sit reading stdin
until the timeout kill), `timeout: LEAD_REVIEW_TIMEOUT_MS` with `killSignal: 'SIGKILL'`, and `maxBuffer:
LEAD_REVIEW_OUTPUT_MAX_BYTES`.

argv/env come from the SAME `resolveLaunchSpec` a PTY launch uses (`pty-manager.ts`), with `cliSessionId:
null`, `isResume: false`, `extraArgs: ''`, `envVars: ''` and the reviewed session's `configDir`, so the
profile isolation, session-dir and quoting rules of the table above apply verbatim to the review spawn. A
launch the lane refuses (e.g. an unsupported flag combination) is a logged skip, never a crash.

| Slot | Content |
|------|---------|
| `systemPrompt` | `<charter>\n\n` + the digest: `Files touched:\n<paths>` (the existing `git status --porcelain=v2` lane, `getGitFiles(project.path)`, deduped) + `\n\nTranscript tail:\n` (the tail the transcript poller resolved for the reviewed session) |
| `initialPrompt` | the review question: "Review the session per the charter. Reply with exactly one line: VERDICT: APPROVED or VERDICT: FLAGGED, then a one-line summary." |

**Permissions (plan mandate "tools read-only by grant", review 7c3238b9):** the spawn is gated on the
provider's verified `planModeArg` capability and appends it to argv — an unattended, UI-invisible agent whose
system prompt embeds transcript text must never run with default write tools. Providers without a verified
plan grant are skipped with a log (v1: OMP spawns; Pi/Pi-Bolt have the lane but no grant; Claude completes on
hooks; Copilot/Gemini lack the lane). The pi family runs with
`--no-session`, so no session dir is created. Rules, pinned by
`src/main/lead-review.test.ts`:

- **Only the system-prompt lane.** `systemPromptInjection: true` providers (Claude, Codex, Pi, Pi-Bolt, OMP)
  are reviewable. Copilot and Gemini have no system-prompt flag, so their spawn would carry the question with
  no charter — a verdict from a lead that was never told the rules — and the gate skips them with a log line.
  v1 coverage gap, not a bug.
- **Digest cap `LEAD_REVIEW_DIGEST_MAX_BYTES` (16 KiB UTF-8).** Files list first (whole lines, `…` marks the
  dropped rest), transcript tail trimmed from the FRONT (newest turns kept); the composed digest never exceeds
  the cap, so the whole argv argument stays under charter cap + 16 KiB.
- **Local sessions only, one spawn per session ever.** The trigger is the LOCAL transcript-poll status surface
  (`session-transcript-sync.ts syncEntry`), and the ledger of reviewed sessions is FIFO-capped
  (`LEAD_REVIEWED_SESSIONS_MAX`).
- **Verdict text is the contract.** Parsed from stdout+stderr: the newest line matching
  `^\s*VERDICT:\s*(APPROVED|FLAGGED)` wins (an echoed prompt sits before the answer), summary = rest of that
  line, else the next non-empty line. Anything unparseable is dropped with one log line — no invented
  verdicts.
