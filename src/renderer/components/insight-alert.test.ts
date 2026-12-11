import { describe, it, expect, vi, beforeEach } from 'vitest';

// OPEN-68: an insight alert belongs to the project that raised it. The banner
// must not show over another project's session, and its CTA must create the
// fix session in the alert's own project.

type AlertCb = (projectId: string, results: unknown[]) => void;

const h = vi.hoisted(() => ({
  alertCb: null as AlertCb | null,
  showAlertBanner: vi.fn(),
  removeAlertBanner: vi.fn(),
  setPendingPrompt: vi.fn(),
  dismissInsight: vi.fn(),
  appState: {
    activeProject: { id: 'A' } as { id: string } | undefined,
    projects: [{ id: 'A' }, { id: 'B' }],
    addPlanSession: vi.fn((projectId: string) => ({ id: `plan-${projectId}` })),
  },
}));

vi.mock('../session-insights.js', () => ({
  onAlert: (cb: AlertCb) => { h.alertCb = cb; },
  dismissInsight: h.dismissInsight,
}));
vi.mock('../state.js', () => ({ appState: h.appState }));
vi.mock('./alert-banner.js', () => ({ showAlertBanner: h.showAlertBanner, removeAlertBanner: h.removeAlertBanner }));
vi.mock('./terminal-pane.js', () => ({ setPendingPrompt: h.setPendingPrompt }));

const { initInsightAlert } = await import('./insight-alert.js');

const result = { id: 'big-context', description: 'Context is large', action: { label: 'Fix', prompt: 'trim it' } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { fn(); return 0; });
  h.appState.activeProject = { id: 'A' };
  initInsightAlert();
});

describe('insight alert routing (OPEN-68)', () => {
  it('shows the banner when the alert project is active', () => {
    h.alertCb!('A', [result]);
    expect(h.showAlertBanner).toHaveBeenCalledTimes(1);
  });

  it('does not show the banner over another project', () => {
    h.alertCb!('B', [result]);
    expect(h.showAlertBanner).not.toHaveBeenCalled();
  });

  it('creates the fix session in the alert project even if the user switched since', () => {
    h.alertCb!('A', [result]);
    const config = h.showAlertBanner.mock.calls[0][0] as { cta: { onClick: () => void } };
    h.appState.activeProject = { id: 'B' };
    config.cta.onClick();
    expect(h.appState.addPlanSession).toHaveBeenCalledWith('A', 'Fix Pre-Context');
    expect(h.setPendingPrompt).toHaveBeenCalledWith('plan-A', 'trim it');
  });
});
