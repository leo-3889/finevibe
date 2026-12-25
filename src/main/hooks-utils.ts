// PA-34: codex-hooks.ts and gemini-hooks.ts carried byte-identical copies of
// cleanHooks/isIdeHook plus the three hook-config types — drift-critical,
// since every hook fix had to be applied once per provider. Single home; the
// provider hook marker is the parameter. Superset note: gemini's HookHandler
// declared an optional `name`, codex's did not; the shared type keeps it.

export interface HookHandler {
  type: string;
  command: string;
  name?: string;
}

export interface HookMatcherEntry {
  matcher?: string;
  hooks: HookHandler[];
}

export type HooksConfig = Record<string, HookMatcherEntry[]>;

/** True when a hook entry is one of ours (identified by the provider's marker comment). */
function isIdeHook(h: HookHandler | null, marker: string): boolean {
  return typeof h?.command === 'string' && h.command.includes(marker);
}

// The file is the user's and only its JSON syntax was checked: an event that is
// not a list, or a null in one, must read as "nothing there" and not throw out of
// the installer, the validator or quit cleanup. The CLI cannot run such an entry.
function matcherList(matchers: unknown): HookMatcherEntry[] {
  return Array.isArray(matchers) ? matchers.filter((m) => m !== null && typeof m === 'object') : [];
}

function handlerList(m: HookMatcherEntry): HookHandler[] {
  return Array.isArray(m.hooks) ? m.hooks : [];
}

/** True when one of an event's matchers carries a hook of ours. */
export function hasIdeHook(matchers: unknown, marker: string): boolean {
  return matcherList(matchers).some((m) => handlerList(m).some((h) => isIdeHook(h, marker)));
}

/** Remove all IDE-owned hooks from a provider config, keeping user hooks untouched. */
export function cleanHooks(existing: HooksConfig, marker: string): HooksConfig {
  const cleaned: HooksConfig = {};
  for (const [event, matchers] of Object.entries(existing)) {
    const kept = matcherList(matchers)
      .map((m) => ({ ...m, hooks: handlerList(m).filter((h) => !isIdeHook(h, marker)) }))
      .filter((m) => m.hooks.length > 0);
    if (kept.length > 0) cleaned[event] = kept;
  }
  return cleaned;
}
