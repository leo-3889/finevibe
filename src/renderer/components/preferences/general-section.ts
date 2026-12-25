import { appState } from '../../state.js';
import { createCustomSelect, type CustomSelectInstance } from '../custom-select.js';
import { t } from '../../i18n.js';
import type { Locale, Preferences } from '../../../shared/types.js';
import type { SectionController } from './section.js';
import { toggleRow } from './shared.js';

export function createGeneralSection(): SectionController {
  let languageSelect: CustomSelectInstance | null = null;
  let soundCheckbox: HTMLInputElement | null = null;
  let notificationsCheckbox: HTMLInputElement | null = null;
  let historyCheckbox: HTMLInputElement | null = null;
  let insightsCheckbox: HTMLInputElement | null = null;
  let autoTitleCheckbox: HTMLInputElement | null = null;
  let confirmCloseCheckbox: HTMLInputElement | null = null;
  let copyOnSelectCheckbox: HTMLInputElement | null = null;
  // Row 69: TUI mouse mode — the selection/forwarding convention toggle.
  let tuiMouseModeCheckbox: HTMLInputElement | null = null;
  let leadReviewsCheckbox: HTMLInputElement | null = null;
  let projectsFolderValue: string | null = null;
  let askAiFocusSelect: CustomSelectInstance | null = null;

  /** What the controls hold now; empty before the first render. */
  function collect(): Partial<Preferences> {
    const patch: Partial<Preferences> = {};
    if (soundCheckbox) patch.soundOnSessionWaiting = soundCheckbox.checked;
    if (notificationsCheckbox) patch.notificationsDesktop = notificationsCheckbox.checked;
    if (historyCheckbox) patch.sessionHistoryEnabled = historyCheckbox.checked;
    if (insightsCheckbox) patch.insightsEnabled = insightsCheckbox.checked;
    if (autoTitleCheckbox) patch.autoTitleEnabled = autoTitleCheckbox.checked;
    if (confirmCloseCheckbox) patch.confirmCloseWorkingSession = confirmCloseCheckbox.checked;
    if (copyOnSelectCheckbox) patch.copyOnSelect = copyOnSelectCheckbox.checked;
    if (tuiMouseModeCheckbox) patch.tuiMouseMode = tuiMouseModeCheckbox.checked;
    if (leadReviewsCheckbox) patch.leadReviewsEnabled = leadReviewsCheckbox.checked;
    if (askAiFocusSelect) patch.askAiFocus = askAiFocusSelect.getValue() as 'switch' | 'stay';
    if (projectsFolderValue !== null) patch.defaultProjectsFolder = projectsFolderValue.trim();
    return patch;
  }

  return {
    render(container) {
      // Rendered again on every visit and language change: keep edits not saved yet.
      const prefs: Preferences = { ...appState.preferences, ...collect() };
      // Language dropdown — sits at the top because the rest of this section's
      // labels re-translate when it changes.
      const languageRow = document.createElement('div');
      languageRow.className = 'modal-toggle-field';
      const languageLabel = document.createElement('label');
      languageLabel.htmlFor = 'pref-language';
      languageLabel.textContent = t('language.label');
      if (languageSelect) languageSelect.destroy();
      languageSelect = createCustomSelect(
        'pref-language',
        [
          { value: 'en', label: t('language.en') },
          { value: 'zh-CN', label: t('language.zh-CN') },
        ],
        prefs.locale ?? 'en',
        // Locale change goes through setLocale so the listener in index.ts can
        // re-translate the modal in place — it does NOT need Confirm.
        (value) => appState.setLocale(value as Locale),
      );
      languageRow.appendChild(languageLabel);
      languageRow.appendChild(languageSelect.element);
      container.appendChild(languageRow);

      const sound = toggleRow('pref-sound-on-waiting', t('general.playSoundWhenSessionFinishes'), prefs.soundOnSessionWaiting);
      soundCheckbox = sound.checkbox;
      container.appendChild(sound.row);

      const notif = toggleRow('pref-notifications-desktop', t('general.desktopNotifications'), prefs.notificationsDesktop);
      notificationsCheckbox = notif.checkbox;
      container.appendChild(notif.row);

      const history = toggleRow('pref-session-history', t('general.recordSessionHistory'), prefs.sessionHistoryEnabled);
      historyCheckbox = history.checkbox;
      container.appendChild(history.row);

      const insights = toggleRow('pref-insights-enabled', t('general.showInsightAlerts'), prefs.insightsEnabled);
      insightsCheckbox = insights.checkbox;
      container.appendChild(insights.row);

      const autoTitle = toggleRow('pref-auto-title', t('general.autoNameSessions'), prefs.autoTitleEnabled);
      autoTitleCheckbox = autoTitle.checkbox;
      container.appendChild(autoTitle.row);

      const confirmClose = toggleRow('pref-confirm-close-working', t('general.confirmClosingActiveSession'), prefs.confirmCloseWorkingSession);
      confirmCloseCheckbox = confirmClose.checkbox;
      container.appendChild(confirmClose.row);

      const copyOnSelect = toggleRow('pref-copy-on-select', t('general.copyOnSelect'), prefs.copyOnSelect ?? false);
      copyOnSelectCheckbox = copyOnSelect.checkbox;
      container.appendChild(copyOnSelect.row);
      const tuiMouseMode = toggleRow('pref-tui-mouse-mode', t('general.tuiMouseMode'), prefs.tuiMouseMode ?? false);
      tuiMouseModeCheckbox = tuiMouseMode.checkbox;
      container.appendChild(tuiMouseMode.row);

      // Lead review kill switch (team-lead-persona-plan I3): the project's own
      // `lead.enabled` + review mode decides WHERE reviews run; this decides
      // whether main spawns ANY of them. ON by default.
      const leadReviews = toggleRow('pref-lead-reviews', t('general.leadReviews'), prefs.leadReviewsEnabled ?? true);
      leadReviewsCheckbox = leadReviews.checkbox;
      container.appendChild(leadReviews.row);

      // Default projects folder: the root Add-project pre-fills as
      // `<folder>/<name>` and where a git-URL checkout lands. The chosen
      // folder reads as plain text under the label (no editable field); the
      // picker (the same fs.browseDirectory the modal uses) and Clear sit on
      // the right. Persists on Confirm like the toggles above.
      // Empty = unset (free-path behavior).
      const folderRow = document.createElement('div');
      folderRow.className = 'modal-toggle-field';
      const folderInfo = document.createElement('div');
      folderInfo.className = 'preferences-row-info';
      const folderLabel = document.createElement('label');
      folderLabel.textContent = t('general.defaultProjectsFolder');
      const folderValue = document.createElement('div');
      folderValue.className = 'preferences-row-value';
      folderInfo.appendChild(folderLabel);
      folderInfo.appendChild(folderValue);
      const folderBrowse = document.createElement('button');
      folderBrowse.type = 'button';
      folderBrowse.className = 'modal-field-btn';
      folderBrowse.textContent = t('sidebar.newProject.browseButton');
      const folderClear = document.createElement('button');
      folderClear.type = 'button';
      folderClear.className = 'modal-field-btn';
      folderClear.textContent = t('general.defaultProjectsFolderClear');
      folderBrowse.addEventListener('click', async () => {
        const dir = await window.finevibe.fs.browseDirectory()
          .catch((err: unknown) => { console.warn('browseDirectory failed:', err); return null; });
        if (dir) {
          projectsFolderValue = dir;
          renderFolderValue();
        }
      });
      folderClear.addEventListener('click', () => {
        projectsFolderValue = '';
        renderFolderValue();
      });
      function renderFolderValue(): void {
        const value = projectsFolderValue ?? '';
        folderValue.textContent = value || t('general.defaultProjectsFolderPlaceholder');
        folderValue.className = value ? 'preferences-row-value' : 'preferences-row-value unset';
        folderClear.style.display = value ? '' : 'none';
      }
      projectsFolderValue = prefs.defaultProjectsFolder ?? '';
      renderFolderValue();
      folderRow.appendChild(folderInfo);
      folderRow.appendChild(folderBrowse);
      folderRow.appendChild(folderClear);
      container.appendChild(folderRow);

      // Ask AI focus: an enum, so a custom-select (the repo bans native <select>).
      const askAiFocusRow = document.createElement('div');
      askAiFocusRow.className = 'modal-toggle-field';
      const askAiFocusLabel = document.createElement('label');
      askAiFocusLabel.htmlFor = 'pref-ask-ai-focus';
      askAiFocusLabel.textContent = t('general.askAiFocus');
      if (askAiFocusSelect) askAiFocusSelect.destroy();
      askAiFocusSelect = createCustomSelect(
        'pref-ask-ai-focus',
        [
          { value: 'switch', label: t('general.askAiFocusSwitch') },
          { value: 'stay', label: t('general.askAiFocusStay') },
        ],
        prefs.askAiFocus ?? 'switch',
      );
      askAiFocusRow.appendChild(askAiFocusLabel);
      askAiFocusRow.appendChild(askAiFocusSelect.element);
      container.appendChild(askAiFocusRow);
    },

    save() {
      // One batched write: per-key setPreference would persist + emit
      // 'preferences-changed' once per checkbox, re-theming every terminal
      // each time.
      appState.setPreferences({ ...appState.preferences, ...collect() });
    },

    destroy() {
      if (languageSelect) languageSelect.destroy();
      languageSelect = null;
      if (askAiFocusSelect) askAiFocusSelect.destroy();
      askAiFocusSelect = null;
      soundCheckbox = null;
      notificationsCheckbox = null;
      historyCheckbox = null;
      insightsCheckbox = null;
      autoTitleCheckbox = null;
      confirmCloseCheckbox = null;
      copyOnSelectCheckbox = null;
      tuiMouseModeCheckbox = null;
      leadReviewsCheckbox = null;
      projectsFolderValue = null;
    },
  };
}
