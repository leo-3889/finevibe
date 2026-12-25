# §12 Cost / context indicators (status rail)

> **Read this when** changing the status rail: cost, context and token indicators on a session row.

Part of the [feature reference](../FEATURES.md). Provider registry, spawn args, hooks and session status live in [providers-status.md](providers-status.md).

## 12. Cost / context indicators (status rail)

| Feature | Behavior | Module(s) | Tests | Limits |
|---|---|---|---|---|
| Cost tracking | `setCostData` from statusLine `CostData` (or `parseCost` fallback regex `\$(\d+\.\d{2,})` on raw output for old CLIs) updates per-session `CostInfo`; `updateCostDisplay` renders the `.cost-display` in the pane status bar incl. `$0.0000` placeholder; hidden when provider `capabilities.costTracking === false`; persisted via `restoreCost`/debounced flush. | `session-cost.ts`, `components/terminal-pane.ts:720-803`, `state/persistence.ts:2-3` | `session-cost.test.ts` | Value dedupe (every `CostInfo` field identical → no emit); duration ticks force repaint; peak output tokens kept per instance to stop flicker (`terminal-pane.ts:64,729`). |
| Context window indicator | `setContextData` computes used tokens (current_usage breakdown preferred) vs window size (default 200 000), severity; `updateContextDisplay` paints `.context-indicator`; hidden when `capabilities.contextWindow === false`; persisted per session. | `session-context.ts`, `components/terminal-pane.ts:804+` | `session-context.test.ts` | `DEFAULT_CONTEXT_WINDOW=200_000`; `used_percentage` preferred else computed. |
| Inspector views | Cost/tools/context views in the session inspector panel (the history view is a separate sidebar component, `components/session-history.ts`, not an inspector tab); the header carries the lead-review marker for a session with no board card (see §3). | `components/session-inspector-views.ts`, `components/session-inspector-state-ui.ts`, `components/session-inspector.ts` (`renderLeadMarker`) | `components/session-inspector-utils.test.ts`, `components/session-inspector.test.ts` (mount/auto-follow, `lead marker` I2); view bodies UNTESTED | Event caps as §5. |
