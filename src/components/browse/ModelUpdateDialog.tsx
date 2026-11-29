import { useState } from 'react'
import type { LocalRepoMatch, RepoDetail } from '../../types'
import { getRepoDetail, toErrorText } from '../../lib/ipc'
import { defaultRevisionFor, formatBytes } from '../../lib/format'
import { SOURCE_LABEL } from '../../lib/labels'
import { modelUpdateAction, prepareModelUpdate, type ModelUpdate } from '../../lib/modelUpdates'
import { useAppStore } from '../../store/appStore'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Button } from '../ui/Button'

export function ModelUpdateDialog({ repo, saveDir, paths, matches, onClose }: {
  repo: RepoDetail; saveDir: string; paths: string[]; matches: Map<string, LocalRepoMatch>; onClose: () => void
}) {
  const [selected, setSelected] = useState(new Set(paths))
  const [target, setTarget] = useState(repo)
  const [plan, setPlan] = useState<ModelUpdate | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pushToast = useAppStore(s => s.pushToast)
  const other = paths.map(p => matches.get(p)).find(m => m?.source && m.source !== target.source)
  const choices = target.files.filter(f => selected.has(f.path) || paths.includes(f.path) || f.kind === 'mmproj' || f.kind === 'config')
  const close = async () => {
    if (busy) return
    setBusy(true)
    try { if (plan) await modelUpdateAction(plan.id, 'cancel'); onClose() }
    catch (e) { setError(toErrorText(e)); setBusy(false) }
  }
  const confirm = async () => {
    setBusy(true); setError('')
    try {
      if (!plan) { setPlan(await prepareModelUpdate(target, saveDir, [...selected])); return }
      await modelUpdateAction(plan.id, 'start')
      pushToast('success', '模型更新已开始', '可在下载队列中查看进度、暂停或继续。')
      onClose()
    } catch (e) { setError(toErrorText(e)) }
    finally { setBusy(false) }
  }
  return <ConfirmDialog open title={plan ? '确认更新权重' : '选择更新文件'} tone="primary" busy={busy}
    confirmLabel={plan ? '下载并替换' : '检查更新方案'} onConfirm={() => void confirm()} onClose={() => void close()}
    description={<>{SOURCE_LABEL[target.source]} · {target.id} · {target.revision}<br />新版校验通过后替换原文件，更新成功后清理旧权重。替换前请卸载正在使用该模型的推理程序。</>}>
    {error && <p role="alert" className="mb-2 text-secondary text-danger">{error}</p>}
    {!plan && other?.source && <Button size="sm" variant="secondary" disabled={busy} onClick={() => {
      setBusy(true); setError('')
      void getRepoDetail(other.source!, repo.id, other.revision || defaultRevisionFor(other.source!))
        .then(setTarget).catch(e => setError(toErrorText(e))).finally(() => setBusy(false))
    }}>按原来源 {SOURCE_LABEL[other.source]} 检查</Button>}
    <div className="max-h-64 overflow-y-auto text-meta">
      {plan ? plan.files.map(f => <p key={f.path} className="mt-2 break-all">
        {f.remove ? '移除旧分片' : f.reuse ? '复用相同分片' : '更新'} · {f.path}
        {f.oldSource && f.oldSource !== plan.source ? ` · ${SOURCE_LABEL[f.oldSource]} → ${SOURCE_LABEL[plan.source]}` : ''}
        <span className="block text-fg-muted">{f.target}</span>
      </p>) : choices.map(f => <label key={f.path} className="flex min-h-9 items-start gap-2 py-2">
        <input type="checkbox" checked={selected.has(f.path)} disabled={busy} onChange={e => setSelected(prev => {
          const next = new Set(prev); if (e.target.checked) next.add(f.path); else next.delete(f.path); return next
        })} />
        <span className="break-all">{f.path} · {formatBytes(f.size)}</span>
      </label>)}
    </div>
    {plan && <p className="mt-3 text-secondary">需要暂存约 {formatBytes(plan.total)}。同组分片会一起更新。
      {plan.files.some(f => !f.remove && !f.sha256) && <span className="block text-warning">部分文件没有远端 SHA-256，只能核对传输长度与清单。点击“下载并替换”表示接受此校验范围。</span>}
    </p>}
  </ConfirmDialog>
}
