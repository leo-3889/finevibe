import { t } from '../i18n.js';

/**
 * Project list search (§31): partial, case-insensitive match on the project
 * **name only**. Paths are deliberately not matched — most projects share a
 * long path prefix, so a short query would match nearly every row. An empty or
 * whitespace-only query matches everything.
 */
export function projectMatchesQuery(name: string, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (q === '') return true;
  return name.toLocaleLowerCase().includes(q);
}

export interface ProjectSearchCallbacks {
  /** The query text changed (typing or the clear button). */
  onQueryChange(): void;
  /** ArrowDown (+1) / ArrowUp (-1) inside the field. */
  onMove(delta: 1 | -1): void;
  /** Enter inside the field (never during IME composition). */
  onSubmit(): void;
}

export interface ProjectSearchInstance {
  element: HTMLElement;
  input: HTMLInputElement;
  getQuery(): string;
  /** True when the trimmed query is non-empty (the list is filtered). */
  isActive(): boolean;
  /** Empty the field without firing `onQueryChange`; the caller re-applies the filter. */
  clear(): void;
  /** Re-read the translated labels (locale change). */
  relabel(): void;
  destroy(): void;
}

/**
 * The search field above the project list. It owns only its own DOM and keys;
 * the sidebar owns filtering (it hides rows rather than re-rendering them, so
 * an open Files/Git panel on the active card survives every keystroke).
 */
export function createProjectSearch(cb: ProjectSearchCallbacks): ProjectSearchInstance {
  const element = document.createElement('div');
  element.id = 'project-search';
  element.className = 'project-search';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'project-search-input';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-controls', 'project-list');

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'project-search-clear hidden';
  clearBtn.textContent = '×';

  element.append(input, clearBtn);

  const syncClear = (): void => {
    clearBtn.classList.toggle('hidden', input.value === '');
  };

  const relabel = (): void => {
    input.placeholder = t('sidebar.search.placeholder');
    input.setAttribute('aria-label', t('sidebar.search.ariaLabel'));
    const clearLabel = t('sidebar.search.clear');
    clearBtn.title = clearLabel;
    clearBtn.setAttribute('aria-label', clearLabel);
  };
  relabel();

  const onInput = (): void => {
    syncClear();
    cb.onQueryChange();
  };

  const onKeydown = (e: KeyboardEvent): void => {
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        e.preventDefault();
        cb.onMove(e.key === 'ArrowDown' ? 1 : -1);
        break;
      case 'Enter':
        // An IME commit (zh-CN pinyin) ends with Enter; it must not pick a project.
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        cb.onSubmit();
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        if (input.value !== '') {
          input.value = '';
          syncClear();
          cb.onQueryChange();
        } else {
          input.blur();
        }
        break;
    }
  };

  // mousedown keeps focus in the field so the user can keep typing after clearing.
  const onClearMousedown = (e: MouseEvent): void => e.preventDefault();
  const onClearClick = (): void => {
    input.value = '';
    syncClear();
    cb.onQueryChange();
    input.focus();
  };

  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeydown);
  clearBtn.addEventListener('mousedown', onClearMousedown);
  clearBtn.addEventListener('click', onClearClick);

  return {
    element,
    input,
    getQuery: () => input.value,
    isActive: () => input.value.trim() !== '',
    clear() {
      input.value = '';
      syncClear();
    },
    relabel,
    destroy() {
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeydown);
      clearBtn.removeEventListener('mousedown', onClearMousedown);
      clearBtn.removeEventListener('click', onClearClick);
      element.remove();
    },
  };
}
