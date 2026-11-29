import type { RepoDetail, Source } from '../types'
import { invokeCmd } from './ipc'

export interface ModelUpdateFile {
  downloaded?: number; transferTotal?: number; stagedSha256?: string | null
  path: string; target: string; size: number; sha256?: string; oldSha256?: string
  oldSource?: Source; remove: boolean; reuse: boolean
}
export interface ModelUpdate {
  speed?: number; createdAt?: number
  id: string; source: Source; repoId: string; revision: string; files: ModelUpdateFile[]
  phase: 'planned' | 'queued' | 'downloading' | 'verifying' | 'applying' | 'cleaning' | 'paused' | 'blocked' | 'failed' | 'completed' | 'cancelled'
  downloaded: number; total: number; currentFile: string; error?: string
}
export const prepareModelUpdate = (repo: RepoDetail, saveDir: string, paths: string[]) =>
  invokeCmd<ModelUpdate>('prepare_model_update', { source: repo.source, repoId: repo.id, revision: repo.revision, saveDir, paths })
export const listModelUpdates = () => invokeCmd<ModelUpdate[]>('list_model_updates')
export const modelUpdateAction = (id: string, action: 'start' | 'resume' | 'pause' | 'cancel' | 'dismiss') =>
  invokeCmd<void>('model_update_action', { id, action })
