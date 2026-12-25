// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const appState = vi.hoisted(() => ({
  preferences: {} as Record<string, unknown>,
  setPreferences: vi.fn(),
  setLocale: vi.fn(),
}));
vi.mock('../../state.js', () => ({ appState }));

import { createGeneralSection } from './general-section.js';

const STORED = {
  soundOnSessionWaiting: false,
  notificationsDesktop: false,
  sessionHistoryEnabled: false,
  insightsEnabled: false,
  autoTitleEnabled: false,
  confirmCloseWorkingSession: false,
  copyOnSelect: false,
  tuiMouseMode: false,
  leadReviewsEnabled: false,
  askAiFocus: 'switch',
  defaultProjectsFolder: '',
};

function mountAllTicked() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const section = createGeneralSection();
  section.render(container);
  const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  for (const box of boxes) box.checked = true;
  return { section, boxes };
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
  appState.preferences = { ...STORED };
});

describe('General section', () => {
  it('saves every toggle in one batched write', () => {
    const { section, boxes } = mountAllTicked();
    section.save!();
    expect(appState.setPreferences).toHaveBeenCalledTimes(1);
    const patch = appState.setPreferences.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.values(patch).filter((value) => value === true)).toHaveLength(boxes.length);
  });

  it('keeps unsaved edits when the section is shown again', () => {
    const { section, boxes } = mountAllTicked();
    const again = document.createElement('div');
    section.render(again);
    const rebuilt = [...again.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(rebuilt).toHaveLength(boxes.length);
    expect(rebuilt.every((box) => box.checked)).toBe(true);
  });

  it('releases every control on destroy, so a later save writes only stored values (OPEN-225)', () => {
    const { section } = mountAllTicked();
    section.destroy!();
    section.save!();
    expect(appState.setPreferences.mock.calls[0][0]).toEqual(STORED);
  });
});
