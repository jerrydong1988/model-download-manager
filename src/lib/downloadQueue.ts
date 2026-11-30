import type { DownloadTask } from '../types'
import type { ModelUpdate } from './modelUpdates'

export type QueueTask = DownloadTask & { modelUpdate?: { id: string; phase: ModelUpdate['phase']; label: string } }
const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase()

export type RepositoryUpdateScope = Pick<ModelUpdate, 'source' | 'repoId' | 'revision'>

export function repositoryUpdateCards(updates: ModelUpdate[], scope: RepositoryUpdateScope): ModelUpdate[] {
  return updates.filter(job =>
    job.source === scope.source && job.repoId === scope.repoId && job.revision === scope.revision &&
    job.phase !== 'completed' && job.phase !== 'cancelled' && job.phase !== 'planned',
  )
}

/** Project replacement files into the queue without changing their disk ownership. */
export function downloadQueue(tasks: DownloadTask[], updates: ModelUpdate[]): QueueTask[] {
  const visible = updates.filter(job => job.phase !== 'planned' && job.phase !== 'completed')
  const occupied = new Set(visible.filter(job => job.phase !== 'cancelled').flatMap(job => job.files.map(file => pathKey(file.target))))
  const result: QueueTask[] = tasks.filter(task => !occupied.has(pathKey(task.savePath)))
  for (const job of visible) {
    let legacyRemaining = job.downloaded
    for (const file of job.files) {
      if (file.remove) continue
      const total = file.transferTotal || file.size
      const downloaded = file.reuse ? total : file.downloaded ?? Math.min(total, legacyRemaining)
      if (!file.reuse) legacyRemaining = Math.max(0, legacyRemaining - downloaded)
      const current = job.currentFile === file.path
      let status: DownloadTask['status'] = 'queued'
      let label = '更新排队中'
      if (job.phase === 'cancelled') { status = 'cancelled'; label = '更新已取消' }
      else if (job.phase === 'paused') { status = 'paused'; label = '更新已暂停' }
      else if (job.phase === 'blocked' || job.phase === 'failed') { status = 'error'; label = '更新等待处理' }
      else if (job.phase === 'applying' || job.phase === 'cleaning') { status = 'active'; label = '正在替换整批文件' }
      else if (file.reuse) { label = '内容一致，等待整批替换' }
      else if (current && job.phase === 'downloading') { status = 'active'; label = '下载新版' }
      else if (current && job.phase === 'verifying') { status = 'active'; label = '校验新版' }
      else if (file.stagedSha256) { label = '新版已就绪，等待整批替换' }
      result.push({
        taskId: `model-update:${job.id}:${file.path}`, source: job.source, repoId: job.repoId,
        remotePath: file.path, fileName: file.path.split('/').pop() ?? file.path,
        savePath: file.target, tempPath: '', totalSize: total, downloaded, status,
        speed: current && job.phase === 'downloading' ? job.speed ?? 0 : 0,
        retries: 0, revision: job.revision, addedAt: job.createdAt ?? 0,
        error: job.error, sha256: file.sha256,
        modelUpdate: { id: job.id, phase: job.phase, label },
      })
    }
  }
  return result
}
