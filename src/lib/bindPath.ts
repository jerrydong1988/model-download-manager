import { normalizeSlashes, relativePathOf } from './downloadPaths.ts'
import { shardOf } from './fileSelection.ts'
import type { InventoryFile } from './libraryUpdates'

/** Use the repository layout under the scan root only when the full repo ID matches. */
export function suggestedRemotePath(localPath: string, rootDir: string, repoId: string): string {
  const path = normalizeSlashes(localPath)
  const root = normalizeSlashes(rootDir)
  const id = normalizeSlashes(repoId.trim()).replace(/^\/+/, '')
  if (root && id) {
    const relative = relativePathOf(path, `${root}/${id}`)
    if (relative) return relative
  }
  return path.split('/').pop() ?? ''
}

export type BindResult =
  | { status: 'bound' }
  | { status: 'choose'; message: string; paths: string[] }
  | { status: 'preview'; paths: string[]; regrouped?: boolean }

export function bindingGroups(files: InventoryFile[]): InventoryFile[][] {
  const groups = new Map<string, InventoryFile[]>()
  for (const file of files) {
    const shard = shardOf(normalizeSlashes(file.path))
    const key = shard ? JSON.stringify([shard.groupId, shard.total]) : file.path
    const group = groups.get(key) ?? []
    group.push(file)
    groups.set(key, group)
  }
  return [...groups.values()].map((group) =>
    group.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })),
  )
}
