import { describe, expect, it } from 'vitest';
import { keyMatchesProvider, resolveDefaultProfileId } from './profile-keys.js';

describe('keyMatchesProvider', () => {
  it('matches only the provider\'s own key', () => {
    expect(keyMatchesProvider('claude', 'claude')).toBe(true);
    expect(keyMatchesProvider('claude', 'pi')).toBe(false);
    expect(keyMatchesProvider('codex', 'claude')).toBe(false);
  });

  // The multi-host feature wrote `<hostId>|<providerId>` keys (preserved on
  // branch `extract/hosts-standalone`). Profile-delete cleanup runs on the
  // CURRENT key set, so a stale prefixed key from an old state.json simply
  // never matches — pinned here so nobody re-adds a suffix match for it.
  it('does not match a legacy host-prefixed key', () => {
    expect(keyMatchesProvider('host-1|claude', 'claude')).toBe(false);
  });
});

describe('resolveDefaultProfileId', () => {
  const prefs = { defaultProfiles: { claude: 'local-prof', 'host-1|claude': 'remote-prof' } };

  it('reads the bare provider key', () => {
    expect(resolveDefaultProfileId(prefs, 'claude')).toBe('local-prof');
  });

  it('never falls back across providers', () => {
    expect(resolveDefaultProfileId(prefs, 'codex')).toBeUndefined();
  });

  it('tolerates a missing map', () => {
    expect(resolveDefaultProfileId({}, 'claude')).toBeUndefined();
  });
});
