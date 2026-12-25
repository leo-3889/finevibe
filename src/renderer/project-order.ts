import type { ProjectFolder, ProjectRecord } from '../shared/types.js';

export type TopLevelBlock =
  | { kind: 'folder'; id: string; folder: ProjectFolder }
  | { kind: 'project'; id: string; project: ProjectRecord };

/** Ids of every project that is filed in a folder. */
export function folderedProjectIds(folders: ProjectFolder[]): Set<string> {
  return new Set(folders.flatMap((f) => f.projectIds));
}

/**
 * The movable part of the sidebar list, in display order: folders and the
 * non-favorited projects outside any folder (favorites are pinned above and
 * are not part of it). A folder sits right below its `afterProjectId`; without
 * one, or when that id is not such a project, it sits above them all. Folders
 * sharing a place keep their `projectFolders` order. Pure.
 */
export function topLevelBlocks(projects: ProjectRecord[], folders: ProjectFolder[]): TopLevelBlock[] {
  const foldered = folderedProjectIds(folders);
  const loose = projects.filter((p) => p.favorite !== true && !foldered.has(p.id));
  const looseIds = new Set(loose.map((p) => p.id));
  const under = new Map<string | undefined, TopLevelBlock[]>();
  for (const folder of folders) {
    const anchor = folder.afterProjectId !== undefined && looseIds.has(folder.afterProjectId)
      ? folder.afterProjectId
      : undefined;
    const block: TopLevelBlock = { kind: 'folder', id: folder.id, folder };
    const list = under.get(anchor);
    if (list) list.push(block);
    else under.set(anchor, [block]);
  }
  return [
    ...(under.get(undefined) ?? []),
    ...loose.flatMap((project): TopLevelBlock[] => [
      { kind: 'project', id: project.id, project },
      ...(under.get(project.id) ?? []),
    ]),
  ];
}
