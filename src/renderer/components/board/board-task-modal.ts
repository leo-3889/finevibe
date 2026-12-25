import type { BoardTask, ProviderId } from '../../../shared/types.js';
import { addTask, updateTask, getBoard, addTag, getTagColor } from '../../board-state.js';
import { showModal, closeModal, setModalError, registerModalCleanup, type FieldDef } from '../modal.js';
import { createCustomSelect, type CustomSelectInstance } from '../custom-select.js';
import { createPlanModeRow } from '../../dom-utils.js';
import { isPlanModeSupported, resolvePlanModePreference } from '../../state/specialized-sessions.js';
import {
  getAvailableProviderMetas,
  loadProviderAvailability,
} from '../../provider-availability.js';
import { appState } from '../../state.js';
import { runTask } from './board-card.js';
import { resolvePinnedTeamProfile } from '../../state/team-state.js';
import { t } from '../../i18n.js';

interface TaskModalPrefill {
  title?: string;
  prompt?: string;
  notes?: string;
  tags?: string[];
}

export function showTaskModal(
  mode: 'create' | 'edit',
  task?: BoardTask,
  defaultColumnId?: string,
  prefill?: TaskModalPrefill,
  // OPEN-208: the project whose board this modal writes. Triggers are per-pane
  // DOM (a background kanban pane's "+" / card menu), so the projectId rides
  // along from the pane instead of resolving the active project at write time.
  // Omitted = active project (legacy callers: board-card, Kanban pane).
  projectId?: string,
): void {
  const board = getBoard(projectId);
  if (!board) return;

  const columnOptions = [...board.columns]
    .sort((a, b) => a.order - b.order)
    .map(c => ({ value: c.id, label: c.title }));

  const fields: FieldDef[] = [
    {
      label: t('board.taskModal.titleLabel'),
      id: 'taskTitle',
      placeholder: t('board.taskModal.titlePlaceholder'),
      defaultValue: task?.title ?? prefill?.title ?? '',
    },
    {
      label: t('board.taskModal.promptLabel'),
      id: 'prompt',
      type: 'textarea',
      placeholder: t('board.taskModal.promptPlaceholder'),
      defaultValue: task?.prompt ?? prefill?.prompt ?? '',
      rows: 4,
      maxLength: 10000,
    },
    {
      label: t('board.taskModal.notesLabel'),
      id: 'notes',
      type: 'textarea',
      placeholder: t('board.taskModal.notesPlaceholder'),
      defaultValue: task?.notes ?? prefill?.notes ?? '',
      rows: 3,
    },
  ];

  if (mode === 'edit') {
    fields.push({
      label: t('board.taskModal.columnLabel'),
      id: 'columnId',
      type: 'select',
      options: columnOptions,
      defaultValue: task?.columnId ?? defaultColumnId ?? board.columns[0]?.id,
    });
  }

  const title = mode === 'create' ? t('board.taskModal.titleCreate') : t('board.taskModal.titleEdit');

  const confirmLabel = mode === 'create' ? t('board.taskModal.confirmCreate') : t('board.taskModal.confirmEdit');

  const currentTags: string[] = [...(task?.tags ?? prefill?.tags ?? [])];
  /** Give every tag of the card a palette entry; one a full palette refuses is not saved. */
  const registerTags = (): void => {
    const kept = currentTags.filter((tag) => addTag(tag, undefined, projectId));
    currentTags.splice(0, currentTags.length, ...kept);
  };

  let currentProviderId: ProviderId =
    task?.providerId
    ?? appState.activeProject?.defaultProvider
    ?? appState.preferences.defaultProvider
    ?? 'claude';
  // Only the task's own explicit profile pre-selects the dropdown. "Default"
  // (empty) means "follow the project/global default at run time" — we must NOT
  // pre-fill the resolved default id here, or selecting "Default" would never
  // stick (it would reappear as the default profile on reopen).
  let currentProfileId: string = task?.profileId ?? '';
  let currentAssigneeId: string = task?.assigneeId ?? '';
  // Pre-existing tasks with `planMode === undefined` keep today's falsy
  // semantics (board-card's run gate); new tasks seed from the per-provider
  // config, so the Kanban create modal follows the same default as quick
  // sends while staying a per-card override.
  const initialPlanMode = task?.planMode ?? (mode === 'create' && resolvePlanModePreference(appState.preferences, currentProviderId));
  const { row: planModeRow, checkbox: planModeCheckbox } =
    createPlanModeRow(t('board.taskModal.planModeLabel'), initialPlanMode);

  showModal(title, fields, (values) => {
    const prompt = values.prompt?.trim() ?? '';
    const taskTitle = values.taskTitle?.trim() ?? '';

    if (!taskTitle) {
      setModalError('taskTitle', t('board.taskModal.titleRequired'));
      return;
    }

    const notes = values.notes?.trim() ?? '';

    // Ensure all tags are in the palette (assigns colors)
    registerTags();

    const planMode = planModeCheckbox.checked;

    if (mode === 'create') {
      const targetColumnId = defaultColumnId ?? board.columns.find(c => c.behavior === 'inbox')?.id ?? board.columns[0]?.id;
      addTask({
        title: taskTitle,
        prompt,
        notes: notes || undefined,
        columnId: targetColumnId,
        tags: currentTags.length > 0 ? currentTags : undefined,
        providerId: currentProviderId,
        profileId: currentProfileId || undefined,
        assigneeId: currentAssigneeId || undefined,
        planMode,
      }, projectId);
    } else if (task) {
      updateTask(task.id, {
        title: taskTitle,
        prompt,
        notes: notes || undefined,
        tags: currentTags.length > 0 ? currentTags : undefined,
        providerId: currentProviderId,
        profileId: currentProfileId || undefined,
        assigneeId: currentAssigneeId || undefined,
        planMode,
        ...(values.columnId ? { columnId: values.columnId } : {}),
      }, projectId);
    }

    closeModal();
  }, { confirmLabel });

  // Inject tags UI into modal (after Notes; before Column field in edit mode)
  const modalBody = document.getElementById('modal-body')!;
  const columnField = modalBody.querySelector('#modal-columnId')?.closest('.modal-field');

  const tagFieldDiv = document.createElement('div');
  tagFieldDiv.className = 'modal-field';

  const tagLabel = document.createElement('label');
  tagLabel.textContent = t('board.taskModal.tagsLabel');
  tagFieldDiv.appendChild(tagLabel);

  // Current tags as removable pills
  const tagPillsContainer = document.createElement('div');
  tagPillsContainer.className = 'modal-tag-pills';

  function renderModalTags(): void {
    tagPillsContainer.innerHTML = '';
    for (const tagName of currentTags) {
      const pill = document.createElement('span');
      pill.className = 'tag-pill modal-tag-pill';
      pill.dataset.color = getTagColor(tagName, projectId);
      pill.textContent = tagName;

      const removeBtn = document.createElement('span');
      removeBtn.className = 'modal-tag-remove';
      removeBtn.textContent = '\u00d7';
      removeBtn.addEventListener('click', () => {
        const idx = currentTags.indexOf(tagName);
        if (idx >= 0) currentTags.splice(idx, 1);
        renderModalTags();
      });
      pill.appendChild(removeBtn);
      tagPillsContainer.appendChild(pill);
    }
  }
  renderModalTags();
  tagFieldDiv.appendChild(tagPillsContainer);

  // Tag input with autocomplete
  const tagInputWrapper = document.createElement('div');
  tagInputWrapper.className = 'modal-tag-input-wrapper';
  tagInputWrapper.style.position = 'relative';

  const tagInput = document.createElement('input');
  tagInput.className = 'board-modal-tag-input';
  tagInput.placeholder = t('board.taskModal.tagInputPlaceholder');

  const autocompleteList = document.createElement('div');
  autocompleteList.className = 'tag-autocomplete';

  tagInput.addEventListener('input', () => {
    const val = tagInput.value.toLowerCase().trim();
    autocompleteList.innerHTML = '';
    if (!val) { autocompleteList.style.display = 'none'; return; }

    const boardTags = board.tags ?? [];
    const matches = boardTags.filter(t =>
      t.name.includes(val) && !currentTags.includes(t.name)
    );

    if (matches.length === 0) { autocompleteList.style.display = 'none'; return; }

    autocompleteList.style.display = 'block';
    for (const match of matches.slice(0, 5)) {
      const item = document.createElement('div');
      item.className = 'tag-autocomplete-item';
      item.textContent = match.name;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        currentTags.push(match.name);
        tagInput.value = '';
        autocompleteList.style.display = 'none';
        renderModalTags();
      });
      autocompleteList.appendChild(item);
    }
  });

  tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const val = tagInput.value.toLowerCase().trim();
      if (val && !currentTags.includes(val)) {
        // Register in palette immediately so it gets a color. A full palette refuses: keep the text.
        if (!addTag(val, undefined, projectId)) return;
        currentTags.push(val);
        tagInput.value = '';
        autocompleteList.style.display = 'none';
        renderModalTags();
      }
    }
  });

  tagInput.addEventListener('blur', () => {
    setTimeout(() => { autocompleteList.style.display = 'none'; }, 150);
  });

  tagInput.addEventListener('focus', () => tagInput.dispatchEvent(new Event('input')));

  tagInputWrapper.appendChild(tagInput);
  tagInputWrapper.appendChild(autocompleteList);
  tagFieldDiv.appendChild(tagInputWrapper);

  if (columnField) {
    modalBody.insertBefore(tagFieldDiv, columnField);
  } else {
    modalBody.appendChild(tagFieldDiv);
  }

  // Provider dropdown
  const providerFieldDiv = document.createElement('div');
  providerFieldDiv.className = 'modal-field';
  const providerLabel = document.createElement('label');
  providerLabel.textContent = t('board.taskModal.providerLabel');
  providerFieldDiv.appendChild(providerLabel);

  const buildProviderOptions = () =>
    getAvailableProviderMetas().map(p => ({ value: p.id, label: p.displayName }));

  function refreshPlanModeAvailability(): void {
    const supported = isPlanModeSupported(currentProviderId);
    planModeCheckbox.disabled = !supported;
    if (!supported) planModeCheckbox.checked = false;
    planModeRow.title = supported ? '' : t('board.taskModal.planModeUnsupportedTooltip');
  }

  const onProviderChange = (value: string) => {
    currentProviderId = value as ProviderId;
    refreshPlanModeAvailability();
    applyAssigneeFieldVisibility();
  };

  const initialProviderOptions = buildProviderOptions();
  let providerSelect: CustomSelectInstance = createCustomSelect(
    'taskProvider',
    initialProviderOptions.length > 0
      ? initialProviderOptions
      : [{ value: currentProviderId, label: t('board.taskModal.providerLoading') }],
    currentProviderId,
    onProviderChange,
  );
  providerFieldDiv.appendChild(providerSelect.element);
  registerModalCleanup(() => providerSelect.destroy());

  // Profile dropdown (provider-scoped; today Claude, Pi and OMP have profiles).
  // Hidden entirely when the selected provider has no profiles.
  const profileFieldDiv = document.createElement('div');
  profileFieldDiv.className = 'modal-field';
  const profileLabel = document.createElement('label');
  // OPEN-210: no hardcoded UI copy.
  profileLabel.textContent = t('board.taskModal.profileLabel');
  profileFieldDiv.appendChild(profileLabel);

  let profileSelect: CustomSelectInstance | null = null;
  registerModalCleanup(() => profileSelect?.destroy());

  function renderProfileField(): void {
    const profiles = appState.profiles.filter(p => p.providerId === currentProviderId);
    if (profileSelect) {
      profileSelect.destroy();
      profileSelect.element.remove();
      profileSelect = null;
    }
    if (profiles.length === 0) {
      profileFieldDiv.style.display = 'none';
      currentProfileId = '';
      return;
    }
    profileFieldDiv.style.display = '';
    // Reset selection if the pinned profile doesn't belong to this provider.
    if (currentProfileId && !profiles.some(p => p.id === currentProfileId)) {
      currentProfileId = '';
    }
    // Label the "Default" option with the project/global default profile it
    // resolves to, so a task with no explicit profile visibly shows which
    // profile it will run under — while still saving as "follow the default"
    // (empty) rather than pinning a copy of that id onto the task.
    const defaultId =
      appState.activeProject?.defaultProfileId
      ?? appState.preferences.defaultProfiles?.[currentProviderId]
      ?? '';
    const defaultProfile = profiles.find(p => p.id === defaultId);
    // Fold an explicit pin of the default profile into "follow default" so the
    // default profile is never listed twice (once as "Default (X)", once as "X").
    if (defaultProfile && currentProfileId === defaultProfile.id) currentProfileId = '';
    const options = [
      // OPEN-210: routed through i18n (EN strings byte-identical to the old literals).
      { value: '', label: defaultProfile ? t('board.taskModal.defaultProfileWithName', { name: defaultProfile.name }) : t('board.taskModal.defaultProfile') },
      ...profiles
        .filter(p => p.id !== defaultProfile?.id)
        .map(p => ({ value: p.id, label: p.name })),
    ];
    profileSelect = createCustomSelect('taskProfile', options, currentProfileId, v => {
      currentProfileId = v;
    });
    profileFieldDiv.appendChild(profileSelect.element);
  }

  // Assignee dropdown (team member the task is assigned to; running it starts
  // a team-chat session as that member). "Unassigned" (empty) keeps the plain
  // session behavior.
  const assigneeFieldDiv = document.createElement('div');
  assigneeFieldDiv.className = 'modal-field';
  const assigneeLabel = document.createElement('label');
  assigneeLabel.textContent = t('board.taskModal.assigneeLabel');
  assigneeFieldDiv.appendChild(assigneeLabel);
  const assigneeOptions = [
    { value: '', label: t('board.taskModal.assigneeUnassigned') },
    ...appState.getTeamMembers().map(m => ({ value: m.id, label: m.name })),
  ];
  // A dangling assigneeId renders as "Unassigned" here (createCustomSelect
  // falls back to the first option) and is stripped on save by updateTask.
  const assigneeSelect = createCustomSelect('taskAssignee', assigneeOptions, currentAssigneeId, (v) => {
    currentAssigneeId = v;
    applyAssigneeFieldVisibility();
  });
  assigneeFieldDiv.appendChild(assigneeSelect.element);
  registerModalCleanup(() => assigneeSelect.destroy());

  const planModeFieldDiv = document.createElement('div');
  planModeFieldDiv.className = 'modal-field modal-field-checkbox';
  planModeFieldDiv.appendChild(planModeRow);

  // An assigned task runs as a team-chat session, which resolves its own
  // profile and never applies plan mode — hide those two fields so the modal
  // doesn't promise settings that get discarded at run time. The provider
  // field stays visible only when it actually steers the backend: an assignee
  // pinned to a profile fixes the provider via the pin (resolveTeamChatBackend
  // returns the pin's provider before consulting the override), so the pick
  // would be inert and the field is hidden — matching the member card.
  function applyAssigneeFieldVisibility(): void {
    if (currentAssigneeId) {
      // An assigned task runs as team-chat under the member's pinned
      // profile; the task's own profile is never applied. Clear it so a
      // provider change while assigned can't persist a profileId that
      // belongs to a different provider.
      currentProfileId = '';
      profileFieldDiv.style.display = 'none';
      planModeFieldDiv.style.display = 'none';
      const member = appState.getTeamMemberById(currentAssigneeId);
      const pinned = member ? resolvePinnedTeamProfile(member, appState.profiles) : null;
      providerFieldDiv.style.display = pinned ? 'none' : '';
    } else {
      renderProfileField(); // restores the natural profile visibility + rebuilds the select
      planModeFieldDiv.style.display = '';
      providerFieldDiv.style.display = '';
    }
  }

  refreshPlanModeAvailability();
  // applyAssigneeFieldVisibility() rebuilds the profile select in its
  // unassigned branch, so no separate renderProfileField() call is needed here.
  applyAssigneeFieldVisibility();

  if (columnField) {
    modalBody.insertBefore(providerFieldDiv, columnField);
    modalBody.insertBefore(profileFieldDiv, columnField);
    modalBody.insertBefore(assigneeFieldDiv, columnField);
    modalBody.insertBefore(planModeFieldDiv, columnField);
  } else {
    modalBody.appendChild(providerFieldDiv);
    modalBody.appendChild(profileFieldDiv);
    modalBody.appendChild(assigneeFieldDiv);
    modalBody.appendChild(planModeFieldDiv);
  }

  if (initialProviderOptions.length === 0) {
    loadProviderAvailability().then(() => {
      if (!providerFieldDiv.isConnected) return;
      const opts = buildProviderOptions();
      if (opts.length === 0) return;
      providerSelect.destroy();
      providerSelect = createCustomSelect('taskProvider', opts, currentProviderId, onProviderChange);
      providerFieldDiv.querySelector('.custom-select')?.remove();
      providerFieldDiv.appendChild(providerSelect.element);
    });
  }

  // Add Run/Resume button in edit mode
  const footer = document.getElementById('modal-actions') as HTMLElement;
  if (footer) {
    footer.querySelectorAll('.board-modal-run-btn').forEach(el => el.remove());

    if (mode === 'edit' && task) {
      const runBtn = document.createElement('button');
      runBtn.className = 'board-modal-run-btn';
      const hasActiveSession = !!task.sessionId;
      const canResume = !hasActiveSession && !!task.cliSessionId;
      runBtn.textContent = hasActiveSession ? t('board.taskModal.focusSessionButton') : canResume ? t('board.taskModal.resumeButton') : t('board.taskModal.runButton');
      runBtn.addEventListener('click', () => {
        // Save current edits before running
        const prompt = (document.getElementById('modal-prompt') as HTMLTextAreaElement)?.value?.trim() ?? '';
        const taskTitle = (document.getElementById('modal-taskTitle') as HTMLInputElement)?.value?.trim() ?? '';
        // OPEN-220: Run honors the same title rule as Confirm — an emptied title
        // is an error, not a silent fallback to the stored one.
        if (!taskTitle) {
          setModalError('taskTitle', t('board.taskModal.titleRequired'));
          return;
        }
        const notes = (document.getElementById('modal-notes') as HTMLTextAreaElement)?.value?.trim() ?? '';
        const columnId = (document.getElementById('modal-columnId') as HTMLInputElement)?.value;

        registerTags();
        // OPEN-220: an assigned task runs as team-chat and never applies plan
        // mode; the hidden checkbox must not persist a value the run discards.
        const planMode = currentAssigneeId ? false : planModeCheckbox.checked;
        updateTask(task.id, {
          title: taskTitle,
          prompt: prompt || task.prompt,
          notes: notes || undefined,
          tags: currentTags.length > 0 ? currentTags : undefined,
          providerId: currentProviderId,
          profileId: currentProfileId || undefined,
          assigneeId: currentAssigneeId || undefined,
          planMode,
          ...(columnId ? { columnId } : {}),
        }, projectId);

        closeModal();
        runTask(task, projectId);
      });
      footer.insertBefore(runBtn, footer.firstChild);
      registerModalCleanup(() => runBtn.remove());
    }
  }
}
