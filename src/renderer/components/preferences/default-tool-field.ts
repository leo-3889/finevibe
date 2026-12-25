import { appState } from '../../state.js';
import { createCustomSelect, type CustomSelectInstance, type SelectOption } from '../custom-select.js';
import { loadProviderAvailability, getProviderAvailabilitySnapshot } from '../../provider-availability.js';
import { t } from '../../i18n.js';
import type { CliProviderMeta, ProviderId } from '../../../shared/types.js';
import type { PreferencesContext, Section } from './section.js';
import { isPlanModeSupported, resolvePlanModePreference } from '../../state/specialized-sessions.js';

/**
 * Fix the select's value box (trigger) to the width of its longest option
 * label, so it matches the dropdown (which sizes to the widest item).
 */
function fixSelectWidthToLongestOption(select: CustomSelectInstance, options: SelectOption[]): void {
  const trigger = select.element.querySelector<HTMLElement>('.custom-select-trigger');
  if (!trigger || options.length === 0) return;

  const style = getComputedStyle(trigger);
  const sizer = document.createElement('span');
  sizer.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;pointer-events:none;` +
    `font-size:${style.fontSize};font-family:${style.fontFamily};font-weight:${style.fontWeight};`;
  document.body.appendChild(sizer);

  let maxText = 0;
  for (const opt of options) {
    sizer.textContent = opt.label;
    maxText = Math.max(maxText, sizer.offsetWidth);
  }
  sizer.remove();

  // trigger: padding 10px x2, border 1px x2, arrow 4px + 8px left margin
  trigger.style.width = `${Math.ceil(maxText + 10 + 10 + 2 + 4 + 8)}px`;
}

export interface DefaultToolField {
  render(container: HTMLElement): void;
  /** Persist the selected default coding tool (on Confirm). */
  save(): void;
  destroy(): void;
}

/**
 * The "Default coding tool" dropdown (`pref-default-provider`) plus its
 * dependent plan-mode row, rendered on the Setup page. The dropdown persists
 * on Confirm; the plan-mode row persists on change.
 */
export function createDefaultToolField(ctx: PreferencesContext, owner: Section): DefaultToolField {
  let providerSelect: CustomSelectInstance | null = null;
  // The unsaved choice survives a re-render of the owning page (Setup re-renders
  // after a Fix click), so a pending pick is not reset to the stored value.
  let pendingValue: ProviderId | null = null;

  return {
    render(container) {
      const providerRow = document.createElement('div');
      providerRow.className = 'modal-toggle-field';

      const providerLabel = document.createElement('label');
      providerLabel.htmlFor = 'pref-default-provider';
      providerLabel.textContent = t('general.defaultCodingTool');

      const currentDefault = pendingValue ?? appState.preferences.defaultProvider ?? 'claude';
      const buildProviderOptions = (providers: CliProviderMeta[]): SelectOption[] =>
        providers.map(p => ({ value: p.id, label: p.displayName }));
      const onChange = (value: string) => {
        pendingValue = value as ProviderId;
        renderPlanModeRow();
      };

      if (providerSelect) providerSelect.destroy();
      let snapshot = getProviderAvailabilitySnapshot();
      if (snapshot) {
        const options = buildProviderOptions(snapshot.providers);
        providerSelect = createCustomSelect('pref-default-provider', options, currentDefault, onChange);
        fixSelectWidthToLongestOption(providerSelect, options);
      } else {
        providerSelect = createCustomSelect('pref-default-provider', [{ value: currentDefault, label: t('general.loading') }], currentDefault, onChange);
        loadProviderAvailability().then(() => {
          if (!ctx.isActiveSection(owner)) return;
          snapshot = getProviderAvailabilitySnapshot();
          if (snapshot) {
            if (providerSelect) providerSelect.destroy();
            const options = buildProviderOptions(snapshot.providers);
            providerSelect = createCustomSelect('pref-default-provider', options, currentDefault, onChange);
            fixSelectWidthToLongestOption(providerSelect, options);
            providerRow.querySelector('.custom-select')?.remove();
            providerRow.appendChild(providerSelect.element);
            renderPlanModeRow();
          }
        });
      }

      providerRow.appendChild(providerLabel);
      providerRow.appendChild(providerSelect.element);
      container.appendChild(providerRow);

      // The plan-mode section only steers the tool that the quick-send paths
      // resolve from `defaultProvider` (Ask AI / Inspect / Draw / Flow "Send to
      // AI", Kanban create, New-session modal seed), so the page shows a single
      // checkbox for the currently selected default coding tool — re-rendered
      // when the dropdown changes. An unsupported selected tool renders
      // disabled + tooltip. Rows persist on change (like the per-provider
      // default profiles), not on Save.
      const planModeSection = document.createElement('div');
      container.appendChild(planModeSection);
      renderPlanModeRow();

      function renderPlanModeRow(): void {
        planModeSection.innerHTML = '';
        const metas = getProviderAvailabilitySnapshot()?.providers ?? [];
        const meta = metas.find(m => m.id === providerSelect?.getValue());
        if (!meta) return;
        const heading = document.createElement('div');
        heading.className = 'preferences-subheading';
        heading.textContent = t('general.planModeHeading');
        planModeSection.appendChild(heading);
        const providerId = meta.id as ProviderId;
        const supported = isPlanModeSupported(providerId);
        const row = document.createElement('div');
        row.className = 'modal-toggle-field';
        if (!supported) {
          row.classList.add('disabled');
          row.title = t('tab.newSessionModal.planModeUnsupportedTooltip');
        }
        const label = document.createElement('label');
        label.htmlFor = `pref-plan-mode-${providerId}`;
        label.textContent = meta.displayName;
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = `pref-plan-mode-${providerId}`;
        checkbox.checked = resolvePlanModePreference(appState.preferences, providerId);
        checkbox.disabled = !supported;
        checkbox.addEventListener('change', () => {
          const map: Partial<Record<ProviderId, boolean>> = { ...appState.preferences.planModeDefaults };
          map[providerId] = checkbox.checked;
          appState.setPreference('planModeDefaults', map);
        });
        row.appendChild(label);
        row.appendChild(checkbox);
        planModeSection.appendChild(row);
      }
    },

    save() {
      if (!providerSelect) return;
      const value = providerSelect.getValue() as ProviderId;
      if (value !== appState.preferences.defaultProvider) appState.setPreference('defaultProvider', value);
    },

    destroy() {
      if (providerSelect) providerSelect.destroy();
      providerSelect = null;
      pendingValue = null;
    },
  };
}
