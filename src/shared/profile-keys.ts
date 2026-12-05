// Profile identity keys (coherence plan Phase 1). Lives in shared/ because BOTH
// the pickers (profile-utils) and the spawn-time resolver chain
// (state/specialized-sessions) need it, and neither may import the other for it.
//
// Key rule for `Preferences.defaultProfiles`: the map is keyed `<providerId>`.
// The multi-host SSH feature (branch `extract/hosts-standalone`) also wrote
// `<hostId>|<providerId>` keys; with the feature out of the app those keys are
// simply never read again, so no migration runs and an old state.json still
// loads. A provider with no key has no default: the session launches bare
// (the "never silently lie" rule).

import type { ProviderId } from './types.js';

/** True when `key` names `providerId` (profile-delete cleanup). */
export function keyMatchesProvider(key: string, providerId: ProviderId): boolean {
  return key === providerId;
}

/** The default profile id configured for a provider (undefined = launch bare). */
export function resolveDefaultProfileId(
  prefs: { defaultProfiles?: Record<string, string> },
  providerId: ProviderId,
): string | undefined {
  return prefs.defaultProfiles?.[providerId];
}
