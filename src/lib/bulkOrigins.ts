import type { RepoDetail, RepoFile, Source } from '../types'
import { bindingGroups } from './bindPath.ts'
import { shardOf } from './fileSelection.ts'
import type { InventoryFile } from './libraryUpdates'

export const sites: Source[] = ['huggingface', 'modelscope']
type Snapshot = { files: RepoFile[]; error?: string }
export type Manifests = Map<string, Record<Source, Snapshot>>
export interface Match {
  source: Source
  files: RepoFile[]
  exact: boolean
}
export interface BulkRow {
  id: string
  repo: string
  local: InventoryFile[]
  matches: Match[]
  suggested?: Source
  auto: boolean
  reason: string
}
export interface ReviewFile {
  allowDifference: boolean
  localSha: string | null
  path: string
  remotePath: string
  remoteSize: number
  remoteSha: string | null
  localSize: number
}
export interface ReviewGroup {
  files: ReviewFile[]
}
export interface BindReport {
  paths: string[]
  error: string | null
}
export interface BindProgress {
  path: string
  bytes: number
}

/** Infer only the standard owner/repository layout underneath the actual scan root. */
export function inferOrigin(file: InventoryFile) {
  const root = file.rootDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/'
  const path = file.path.replace(/\\/g, '/')
  if (!path.toLowerCase().startsWith(root.toLowerCase())) return null
  const [owner, repo, ...rest] = path.slice(root.length).split('/')
  const valid = (s: string) => Boolean(s && /^[a-z\d_][a-z\d._-]*$/i.test(s))
  if (!valid(owner) || !valid(repo) || !rest.length || rest.some((s) => !s || s === '.' || s === '..'))
    return null
  return { repo: owner + '/' + repo, remotePath: rest.join('/') }
}

export async function probeOrigins(
  local: InventoryFile[],
  fetchDetail: (s: Source, r: string, v: string) => Promise<RepoDetail>,
  progress: (n: number, total: number) => void,
  active: () => boolean,
): Promise<Manifests> {
  const repos = [
    ...new Set(
      local
        .filter((f) => !f.busy && !f.origin)
        .map((f) => inferOrigin(f)?.repo)
        .filter((r): r is string => Boolean(r)),
    ),
  ]
  const manifests: Manifests = new Map()
  let done = 0
  progress(0, repos.length)
  async function worker() {
    while (active() && queue.length) {
      const repo = queue.shift()!
      async function load(site: Source): Promise<Snapshot> {
        try {
          const detail = await fetchDetail(site, repo, site === 'huggingface' ? 'main' : 'master')
          return { files: detail.files.filter((f) => ['weight', 'imatrix', 'mmproj'].includes(f.kind)) }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          return /\bHTTP\s+404\b/i.test(message) ? { files: [] } : { files: [], error: message }
        }
      }
      const [huggingface, modelscope] = await Promise.all(sites.map(load))
      manifests.set(repo, { huggingface, modelscope })
      if (active()) progress(++done, repos.length)
    }
  }
  const queue = [...repos]
  await Promise.all([worker(), worker()])
  return manifests
}

function matchSite(source: Source, files: RepoFile[], paths: string[]): { match?: Match; review?: string } {
  const found: RepoFile[] = []
  let exact = true
  for (const path of paths) {
    let target = files.find((f) => f.path === path)
    if (!target) {
      const basename = path.split('/').pop()
      const candidates = files.filter((f) => f.path.split('/').pop() === basename)
      if (candidates.length !== 1) {
        if (candidates.length > 1) return { review: '仓库内有多个同名文件' }
        const shard = shardOf(path)
        if (shard && files.some((f) => shardOf(f.path)?.groupId === shard.groupId))
          return { review: '远端分片布局不同，请核对整组' }
        return {}
      }
      target = candidates[0]
      exact = false
    }
    found.push(target)
  }
  if (found.length > 1 && new Set(found.map((f) => shardOf(f.path)?.groupId)).size !== 1)
    return { review: '远端路径分属不同分片组' }
  return { match: { source, files: found, exact } }
}

export function bulkRows(local: InventoryFile[], manifests: Manifests, preferred: Source): BulkRow[] {
  return bindingGroups(local.filter((f) => !f.origin)).map((group) => {
    const inferred = group.map(inferOrigin),
      repo = inferred[0]?.repo ?? ''
    const row: BulkRow = { id: group[0].path, repo, local: group, matches: [], auto: false, reason: '' }
    if (group.some((f) => f.busy)) {
      row.reason = '文件正在使用'
      return row
    }
    if (group.some((f) => f.readError)) {
      row.reason = '本地文件读取失败'
      return row
    }
    if (!repo || inferred.some((f) => f?.repo !== repo)) {
      row.reason = '目录无法推断仓库，请手动关联'
      return row
    }
    const snapshot = manifests.get(repo)
    if (!snapshot) {
      row.reason = '未取得清单'
      return row
    }
    const paths = inferred.map((f) => f!.remotePath)
    const errors: string[] = []
    let review = ''
    for (const site of sites) {
      if (snapshot[site].error) {
        errors.push((site === 'huggingface' ? 'HuggingFace' : 'ModelScope') + '：' + snapshot[site].error)
        continue
      }
      const result = matchSite(site, snapshot[site].files, paths)
      if (result.match) row.matches.push(result.match)
      if (result.review) review = result.review
    }
    const chosen = row.matches.find((m) => m.source === preferred) ?? row.matches[0]
    if (!chosen) {
      row.reason = errors.join('；') || review || '未匹配到整组路径，请手动核对'
      return row
    }
    row.suggested = chosen.source
    if (errors.length) row.reason = errors.join('；')
    else if (review) row.reason = review
    else if (row.matches.some((m) => !m.exact)) row.reason = '文件名相同，目录不同'
    else if (row.matches.some((m) => m.files.some((f) => !f.sha256))) row.reason = '远端缺少 SHA-256'
    else if (
      row.matches.length === 2 &&
      row.matches[0].files.some(
        (f, i) => f.sha256 !== row.matches[1].files[i].sha256 || f.size !== row.matches[1].files[i].size,
      )
    )
      row.reason = '两站内容不同，需选择跟踪源'
    else if (
      chosen.files.some(
        (f, i) => f.size !== group[i].size || (group[i].localSha && group[i].localSha !== f.sha256),
      )
    )
      row.reason = '本地与远端内容有差异'
    else {
      row.auto = true
      row.reason =
        row.matches.length === 2
          ? '两站远端摘要一致'
          : '仅' + (chosen.source === 'huggingface' ? ' HuggingFace' : ' ModelScope') + ' 匹配'
    }
    return row
  })
}

export function reviewGroup(row: BulkRow, source: Source): ReviewGroup {
  const match = row.matches.find((m) => m.source === source)!
  return {
    files: match.files.map((f, i) => ({
      allowDifference:
        !row.auto &&
        (!f.sha256 ||
          f.size !== row.local[i].size ||
          Boolean(row.local[i].localSha && row.local[i].localSha !== f.sha256)),
      localSha: row.local[i].localSha,
      path: row.local[i].path,
      remotePath: f.path,
      remoteSize: f.size,
      remoteSha: f.sha256 ?? null,
      localSize: row.local[i].size,
    })),
  }
}
