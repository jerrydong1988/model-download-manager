import type { RepoDetail, RepoFile, Source } from '../types'
import { shardOf } from './fileSelection.ts'

export interface Origin {
  groupOnly?: boolean
  path: string
  source: Source
  repoId: string
  revision: string
  remotePath: string
  baselineSha: string | null
  baselineSize: number | null
  localSha: string | null
  lastDigestCheck?: { status: DigestStatus; remoteSha: string | null; remoteSize: number }
}
export type DigestStatus = 'matched' | 'different' | 'unavailable'
export type DigestReport = { path: string } & ({ status: DigestStatus } | { error: string })
export interface InventoryFile {
  path: string
  size: number
  rootDir: string
  localSha: string | null
  origin: Origin | null
  busy: boolean
  readError?: string | null
}
export type CheckStatus =
  | 'update'
  | 'repair'
  | 'different'
  | 'current'
  | 'missing'
  | 'uncertain'
  | 'remoteUnhashed'
  | 'busy'
  | 'incomplete'
  | 'unreadable'
export const checkLabels: Record<CheckStatus, string> = {
  update: '可更新',
  repair: '本地文件有变化',
  different: '内容不同',
  current: '原来源无更新',
  missing: '远端文件缺失',
  uncertain: '摘要不足',
  remoteUnhashed: '本地摘要已保存，原仓库缺少 SHA-256',
  busy: '任务进行中',
  incomplete: '本地分片未齐',
  unreadable: '本地读取失败',
}
export interface CheckRow {
  id: string
  status: CheckStatus
  name: string
  files: InventoryFile[]
  remote: RepoFile[]
  bytes: number
}
export interface CheckGroup {
  id: string
  source: Source
  repoId: string
  revision: string
  files: InventoryFile[]
  rows: CheckRow[]
  error?: string
}

export function groupOrigins(files: InventoryFile[]): CheckGroup[] {
  const groups = new Map<string, CheckGroup>()
  for (const file of files) {
    if (!file.origin) continue
    const { source, repoId, revision } = file.origin
    const id = JSON.stringify([source, repoId, revision])
    const group = groups.get(id) ?? { id, source, repoId, revision, files: [], rows: [] }
    group.files.push(file)
    groups.set(id, group)
  }
  return [...groups.values()]
}

function compare(file: InventoryFile, remote?: RepoFile): CheckStatus {
  if (file.busy) return 'busy'
  if (file.readError) return 'unreadable'
  if (!remote) return 'missing'
  const origin = file.origin!
  if (file.localSha && remote.sha256 && file.localSha === remote.sha256 &&
      (!remote.size || file.size === remote.size)) return 'current'
  if (origin.baselineSha && remote.sha256 && remote.sha256 !== origin.baselineSha) return 'update'
  if (origin.baselineSize != null && remote.size > 0 && remote.size !== origin.baselineSize) return 'update'
  if (!remote.sha256) {
    return origin.lastDigestCheck?.status === 'unavailable' && file.localSha && file.localSha === origin.localSha
      ? 'remoteUnhashed' : 'uncertain'
  }
  if (origin.baselineSha === remote.sha256) {
    return (file.localSha && file.localSha !== remote.sha256) ||
      (remote.size > 0 && file.size !== remote.size)
      ? 'repair'
      : 'current'
  }
  if (file.localSha || origin.localSha || (remote.size > 0 && remote.size !== file.size)) return 'different'
  return 'uncertain'
}

export function compareGroup(group: CheckGroup, detail: RepoDetail): CheckRow[] {
  const remoteByPath = new Map(detail.files.map((f) => [f.path, f]))
  const shardSets = new Map<string, RepoFile[]>()
  for (const f of detail.files) {
    const shard = shardOf(f.path)
    if (shard) {
      const set = shardSets.get(shard.groupId) ?? []
      set.push(f)
      shardSets.set(shard.groupId, set)
    }
  }
  const localSets = new Map<string, InventoryFile[]>()
  for (const f of group.files) {
    const shard = shardOf(f.origin!.remotePath)
    const id = shard
      ? JSON.stringify([group.id, f.path.replace(/[\\/][^\\/]*$/, ''), shard.groupId])
      : JSON.stringify([group.id, f.path])
    const set = localSets.get(id) ?? []
    set.push(f)
    localSets.set(id, set)
  }
  return [...localSets].map(([id, files]) => {
    const first = files[0],
      path = first.origin!.remotePath,
      shard = shardOf(path)
    const single = remoteByPath.get(path)
    const remote = shard ? (shardSets.get(shard.groupId) ?? []) : single ? [single] : []
    const statuses = files.map((f) => compare(f, remoteByPath.get(f.origin!.remotePath)))
    const local = new Map(files.map((f) => [f.origin!.remotePath, f]))
    const differentLayout = Boolean(shard && remote.some((r) => shardOf(r.path)?.total !== shard.total))
    const status = statuses.includes('busy')
      ? 'busy'
      : statuses.includes('unreadable')
        ? 'unreadable'
        : differentLayout
          ? 'update'
          : ((['update', 'repair', 'different', 'missing', 'uncertain', 'remoteUnhashed'] as const).find((s) =>
              statuses.includes(s),
            ) ?? (shard && remote.some((r) => !local.has(r.path)) ? 'incomplete' : 'current'))
    return {
      id,
      name: shard?.label ?? path,
      files,
      remote,
      status,
      bytes: remote.reduce(
        (n, r) => n + (local.has(r.path) && compare(local.get(r.path)!, r) === 'current' ? 0 : r.size),
        0,
      ),
    }
  })
}

/** A shard row can contain already verified siblings. Only read the uncertain members. */
export function pendingDigestBatches(groups: CheckGroup[]) {
  return groups.flatMap((group) => {
    const paths = new Set<string>()
    for (const row of group.rows) {
      if (row.status !== 'uncertain') continue
      const manifest = new Map(row.remote.map((remote) => [remote.path, remote]))
      for (const file of row.files) {
        const origin = file.origin
        if (origin && !origin.groupOnly && origin.source === group.source &&
            origin.repoId === group.repoId && origin.revision === group.revision &&
            compare(file, manifest.get(origin.remotePath)) === 'uncertain') paths.add(file.path)
      }
    }
    return paths.size ? [{ source: group.source, repoId: group.repoId, revision: group.revision, paths: [...paths] }] : []
  })
}

/** Cache only this check. Each retry fetches the failed repository again. */
export async function checkGroups(
  groups: CheckGroup[],
  fetchDetail: (source: Source, repo: string, revision: string) => Promise<RepoDetail>,
  onResult: (g: CheckGroup) => void,
  active = () => true,
) {
  const pending = [...groups]
  async function worker() {
    while (active() && pending.length) {
      const g = pending.shift()!
      try {
        const detail = await fetchDetail(g.source, g.repoId, g.revision)
        if (active()) onResult({ ...g, error: undefined, rows: compareGroup(g, detail) })
      } catch (e) {
        if (active()) onResult({ ...g, rows: [], error: e instanceof Error ? e.message : String(e) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, groups.length) }, worker))
}
