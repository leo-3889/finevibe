import type { ContextWindowInfo } from '../shared/types';

export type { ContextWindowInfo } from '../shared/types';

type ContextChangeCallback = (sessionId: string, info: ContextWindowInfo) => void;

const contexts = new Map<string, ContextWindowInfo>();
const listeners: ContextChangeCallback[] = [];

const DEFAULT_CONTEXT_WINDOW = 200_000;

/** The context-window block of a CLI cost report. */
export interface ContextWindowReport {
  total_input_tokens?: number;
  total_output_tokens?: number;
  context_window_tokens?: number;
  context_window_size?: number;
  used_percentage?: number;
  current_usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/** Tokens in use, window size and percentage, as every consumer of a report counts them. */
export function toContextInfo(report: ContextWindowReport): ContextWindowInfo {
  const usage = report.current_usage;
  // Prefer current_usage breakdown (input + cache tokens), fall back to top-level totals
  const totalTokens = usage
    ? (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
    : (report.total_input_tokens ?? 0) + (report.total_output_tokens ?? 0);
  const contextWindowSize = report.context_window_size ?? report.context_window_tokens ?? DEFAULT_CONTEXT_WINDOW;
  const usedPercentage = report.used_percentage ?? (contextWindowSize > 0 ? (totalTokens / contextWindowSize) * 100 : 0);
  return { totalTokens, contextWindowSize, usedPercentage };
}

export function setContextData(sessionId: string, contextWindow: ContextWindowReport | undefined): void {
  if (!contextWindow) return;

  const info = toContextInfo(contextWindow);
  const existing = contexts.get(sessionId);
  if (existing && existing.totalTokens === info.totalTokens
    && existing.contextWindowSize === info.contextWindowSize
    && existing.usedPercentage === info.usedPercentage) return;

  contexts.set(sessionId, info);
  for (const cb of listeners) cb(sessionId, info);
}

export function getContext(sessionId: string): ContextWindowInfo | null {
  return contexts.get(sessionId) ?? null;
}

type ContextSeverity = '' | 'warning' | 'critical';

export function getContextSeverity(usedPercentage: number): ContextSeverity {
  if (usedPercentage >= 90) return 'critical';
  if (usedPercentage >= 70) return 'warning';
  return '';
}

export function onChange(callback: ContextChangeCallback): () => void {
  listeners.push(callback);
  return () => {
    const idx = listeners.indexOf(callback);
    if (idx !== -1) listeners.splice(idx, 1);
  };
}

/** Restore context from persisted session data (used on startup, silent — no listeners notified) */
export function restoreContext(sessionId: string, info: ContextWindowInfo): void {
  contexts.set(sessionId, info);
}

export function removeSession(sessionId: string): void {
  contexts.delete(sessionId);
}

/** @internal Test-only: reset all module state */
export function _resetForTesting(): void {
  contexts.clear();
  listeners.length = 0;
}
