import type { ProviderId, CliProviderMeta, CliProviderCapabilities } from '../shared/types.js';

let cachedProviders: CliProviderMeta[] | null = null;
// Availability is a per-machine fact: probe the local binaries once.
const cachedAvailability = new Map<ProviderId, boolean>();
let loadPromise: Promise<void> | null = null;

export async function loadProviderMetas(): Promise<void> {
  if (!cachedProviders) {
    cachedProviders = await window.finevibe.provider.listProviders();
  }
}

export async function loadProviderAvailability(): Promise<void> {
  if (cachedAvailability.size) return;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    await loadProviderMetas();
    const checks = await Promise.all(
      cachedProviders!.map(async p => ({ id: p.id, ok: await window.finevibe.provider.checkBinary(p.id) }))
    );
    for (const c of checks) cachedAvailability.set(c.id, c.ok);
  })();
  try {
    await loadPromise;
  } finally {
    loadPromise = null;
  }
}

function availabilityFor(): Map<ProviderId, boolean> | null {
  return cachedAvailability.size ? cachedAvailability : null;
}

export function hasMultipleAvailableProviders(): boolean {
  const availability = availabilityFor();
  if (!availability) return false;
  let count = 0;
  for (const ok of availability.values()) {
    if (ok) count++;
    if (count > 1) return true;
  }
  return false;
}

export function getProviderAvailabilitySnapshot(): {
  providers: CliProviderMeta[];
  availability: Map<ProviderId, boolean>;
} | null {
  const availability = availabilityFor();
  if (!cachedProviders || !availability) return null;
  return {
    providers: cachedProviders,
    availability,
  };
}

export function getCachedProviderMetas(): CliProviderMeta[] {
  return cachedProviders ?? [];
}

export function getAvailableProviderMetas(): CliProviderMeta[] {
  const availability = availabilityFor();
  if (!cachedProviders || !availability) return [];
  return cachedProviders.filter(p => availability.get(p.id));
}

export function getTeamChatProviderMetas(): CliProviderMeta[] {
  return getAvailableProviderMetas().filter(p => p.capabilities.systemPromptInjection);
}

/** The ids of installed providers that can run team personas (system-prompt injection). */
export function getTeamCapableProviderIds(): Set<ProviderId> {
  return new Set(getTeamChatProviderMetas().map((m) => m.id));
}

export function getProviderCapabilities(providerId: ProviderId): CliProviderCapabilities | null {
  if (!cachedProviders) return null;
  return cachedProviders.find(provider => provider.id === providerId)?.capabilities ?? null;
}

export function getProviderDisplayName(providerId: ProviderId): string {
  if (!cachedProviders) return providerId;
  return cachedProviders.find(provider => provider.id === providerId)?.displayName ?? providerId;
}
