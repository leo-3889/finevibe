import { instances } from './instance.js';
import { renderBoard, hideBoardView, resetBoardViewIf } from '../board/board-view.js';
import { createTabPaneShell } from '../tab-pane.js';

const pane = createTabPaneShell({
  instances,
  className: 'kanban-pane',
  onShow: (instance) => renderBoard(instance.element),
  onHideAll: hideBoardView,
  // OPEN-222 (was C2R-16/C3R-04 prose): destroy is per-pane now — the shell
  // detaches this pane's element and resetBoardViewIf drops board-view's
  // singleton reference only if this pane still owns it, so the per-tick
  // status/cost patches stop scanning a detached tree while a surviving
  // visible board is untouched. renderBoard() rebuilds on demand.
  onDestroy: (instance) => resetBoardViewIf(instance.element),
});

export const createKanbanPane = pane.create;
export const attachKanbanToContainer = pane.attach;
export const showKanbanPane = pane.show;
export const hideAllKanbanPanes = pane.hideAll;
export const destroyKanbanPane = pane.destroy;

export { getKanbanInstance } from './instance.js';
