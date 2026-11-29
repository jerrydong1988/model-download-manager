import { useEffect, useState } from 'react'
import { listModelUpdates, modelUpdateAction, type ModelUpdate } from '../../lib/modelUpdates'
import { formatBytes } from '../../lib/format'
import { SOURCE_LABEL } from '../../lib/labels'
import { toErrorText } from '../../lib/ipc'
import { useAppStore } from '../../store/appStore'
import { Button } from '../ui/Button'

const LABEL: Record<ModelUpdate['phase'], string> = {
  planned: '等待确认', queued: '排队中', downloading: '下载新版', verifying: '校验新版',
  applying: '替换文件', cleaning: '清理临时文件', paused: '已暂停', blocked: '等待处理',
  failed: '失败', completed: '更新完成', cancelled: '已取消',
}
export function ModelUpdatePanel() {
  const [jobs, setJobs] = useState<ModelUpdate[]>([])
  const [busy, setBusy] = useState(false)
  const pushToast = useAppStore(s => s.pushToast)
  useEffect(() => {
    let active = true
    let lastCompleted = ''
    const poll = async () => {
      try {
        const next = await listModelUpdates()
        if (!active) return
        setJobs(next)
        const completed = next.find(j => j.phase === 'completed')?.id
        if (completed && completed !== lastCompleted) {
          lastCompleted = completed
          await useAppStore.getState().loadSnapshot(true)
        }
      } catch { /* App bootstrap and shutdown can briefly interrupt IPC. */ }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 1500)
    return () => { active = false; window.clearInterval(timer) }
  }, [])
  const act = async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    setBusy(true)
    try { await modelUpdateAction(id, action); setJobs(await listModelUpdates()) }
    catch (e) { pushToast('error', '模型更新', toErrorText(e)) }
    finally { setBusy(false) }
  }
  return <>{jobs.filter(j => j.phase !== 'cancelled' && j.phase !== 'planned').map(job => {
    const running = ['queued', 'downloading', 'verifying', 'applying', 'cleaning'].includes(job.phase)
    return <section key={job.id} aria-label="模型权重更新" className="my-3 rounded-card border border-line bg-surface p-4 text-secondary">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-semibold text-fg">{job.repoId} · {SOURCE_LABEL[job.source]} · {LABEL[job.phase]}</p>
        <div className="flex gap-2">
          {['queued', 'downloading', 'verifying'].includes(job.phase) && <Button size="sm" disabled={busy} onClick={() => void act(job.id, 'pause')}>暂停更新</Button>}
          {!running && job.phase !== 'completed' && <>
            <Button size="sm" disabled={busy} onClick={() => void act(job.id, 'resume')}>继续更新</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(job.id, 'cancel')}>取消并清理</Button>
          </>}
        </div>
      </div>
      <p role="status" className="mt-2 break-all text-fg-secondary">{job.currentFile} · {formatBytes(job.downloaded)} / {formatBytes(job.total)}</p>
      {job.error && <p role="alert" className="mt-2 text-danger">{job.error}</p>}
    </section>
  })}</>
}
