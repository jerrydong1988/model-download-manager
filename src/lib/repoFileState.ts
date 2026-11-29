import type { DownloadTask, LocalRepoMatch, RepoFile, Source } from '../types'
import { SOURCE_LABEL, SOURCE_SHORT } from './labels.ts'
import { remoteIsNewer } from './libraryCatalog.ts'

export interface FileStateInfo {
  updateAction?: string
  label: string
  title?: string
  tone: 'emerald' | 'blue' | 'amber' | 'red' | 'slate'
  disabled: boolean
}

export function repoFileState(
  file: RepoFile, source: Source, task?: DownloadTask, local?: LocalRepoMatch,
): FileStateInfo | null {
  if (local) {
    const other = local.source && local.source !== source ? local.source : null
    const origin = other ? `原下载记录来自 ${SOURCE_LABEL[other]}。` : ''
    switch (local.status) {
      case 'verified':
        return { label: other ? `已下载 · ${SOURCE_SHORT[other]}` : '已下载', tone: 'emerald', disabled: true,
          title: `${origin}本地文件的 SHA-256 与当前仓库一致。` }
      case 'needsHash':
        return { label: '本地待校验', tone: 'blue', disabled: true, title: `${origin}正在后台核对本地文件。` }
      case 'present':
        return { updateAction: '重新下载', label: task?.status === 'completed' ? '已下载' : '本地已有', tone: 'slate', disabled: true,
          title: `${origin}当前仓库未提供 SHA-256，内容尚未确认。可更改目录另存。` }
      case 'different': {
        const remoteChanged = remoteIsNewer(file, task)
        const localChanged = Boolean(task?.sha256 && file.sha256 && task.sha256 === file.sha256)
        return { updateAction: other ? '替换来源' : remoteChanged ? '更新' : localChanged ? '修复' : '替换',
          label: other ? '来源差异' : remoteChanged ? '可更新' : localChanged ? '本地文件已变化' : '内容不同',
          tone: 'amber', disabled: true, title: `${origin}点击操作可核对更新文件并下载替换。` }
      }
      case 'occupied':
        return { label: '路径已占用', tone: 'amber', disabled: true, title: `${origin}目标路径或临时文件属于另一项任务。请查看下载队列或更改目录。` }
      case 'missing':
        return { updateAction: '补下载', label: '文件缺失', tone: 'amber', disabled: true, title: `${origin}下载记录仍在，可补下载到原路径。` }
      case 'unreadable':
        return { label: '无法核对', tone: 'amber', disabled: true, title: '请检查保存路径和文件读取权限，然后刷新文件列表。' }
    }
  }
  if (!task) return null
  if (task.status === 'completed') {
    if (task.verifyStatus === 'pending') return { label: '正在校验', tone: 'blue', disabled: true }
    if (remoteIsNewer(file, task)) return { updateAction: '更新', label: '可更新', tone: 'amber', disabled: true }
    return { label: '已下载', tone: 'emerald', disabled: true }
  }
  if (task.status === 'error') return { label: '下载失败', tone: 'red', disabled: false }
  if (task.status === 'cancelled') return { label: '已取消', tone: 'amber', disabled: false }
  return { label: '队列中', tone: 'blue', disabled: true }
}
