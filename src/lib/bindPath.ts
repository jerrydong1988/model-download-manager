/** Use the repository layout under the scan root only when the full repo ID matches. */
export function suggestedRemotePath(localPath: string, rootDir: string, repoId: string): string {
  const path = localPath.replace(/\\/g, '/')
  const root = rootDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const id = repoId.trim().replace(/^\/+|\/+$/g, '')
  const prefix = root + '/' + id + '/'
  if (root && id && path.toLowerCase().startsWith(prefix.toLowerCase())) {
    return path.slice(prefix.length)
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
    const shard = shardOf(file.path.replace(/\\/g, '/'))
    const key = shard ? JSON.stringify([shard.groupId, shard.total]) : file.path
    const group = groups.get(key) ?? []
    group.push(file)
    groups.set(key, group)
  }
  return [...groups.values()].map((group) =>
    group.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })),
  )
}
import { shardOf } from './fileSelection.ts'
import type { InventoryFile } from './libraryUpdates'
