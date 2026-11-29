import { create } from 'zustand'
import { listModelUpdates, modelUpdateAction, type ModelUpdate } from '../lib/modelUpdates'
import { useAppStore } from './appStore'

export const useModelUpdateStore = create<{ jobs: ModelUpdate[] }>(() => ({ jobs: [] }))
let refreshPending: Promise<void> | null = null
const completed = new Set<string>()

export function refreshModelUpdates(): Promise<void> {
  if (refreshPending) return refreshPending
  refreshPending = (async () => {
    const jobs = await listModelUpdates()
    for (const job of jobs) {
      if (job.phase === 'completed' && !completed.has(job.id)) {
        await useAppStore.getState().loadSnapshot(true)
        if (useAppStore.getState().snapshotStatus === 'error') throw new Error('无法同步已完成的更新记录')
        completed.add(job.id)
      }
    }
    useModelUpdateStore.setState({ jobs })
  })().finally(() => { refreshPending = null })
  return refreshPending
}

export function watchModelUpdates(): () => void {
  let active = true
  let timer: number | undefined
  const poll = async () => {
    try { await refreshModelUpdates() }
    catch { useModelUpdateStore.setState(s => ({ jobs: s.jobs.map(j => ({ ...j, speed: 0 })) })) }
    finally { if (active) timer = window.setTimeout(() => void poll(), 1000) }
  }
  void poll()
  return () => { active = false; window.clearTimeout(timer) }
}

export async function runModelUpdateAction(id: string, action: 'pause' | 'resume' | 'cancel' | 'dismiss') {
  await modelUpdateAction(id, action)
  if (refreshPending) await refreshPending.catch(() => {})
  await refreshModelUpdates()
}
