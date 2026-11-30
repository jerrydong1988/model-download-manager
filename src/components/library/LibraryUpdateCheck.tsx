import { useEffect, useMemo, useRef, useState } from 'react'
import type { Source } from '../../types'
import { getRepoDetail, invokeCmd, toErrorText, verifyLibraryDigests } from '../../lib/ipc'
import {
  checkGroups,
  checkLabels,
  groupOrigins,
  pendingDigestBatches,
  type DigestReport,
  type CheckGroup,
  type CheckRow,
  type InventoryFile,
} from '../../lib/libraryUpdates'
import { formatBytes, defaultRevisionFor } from '../../lib/format'
import { SOURCE_LABEL } from '../../lib/labels'
import { modelUpdateAction, type ModelUpdate } from '../../lib/modelUpdates'
import { useAppStore } from '../../store/appStore'
import { Button } from '../ui/Button'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { BulkBindDialog } from './BulkBindDialog'
import { bindingGroups, suggestedRemotePath, type BindResult } from '../../lib/bindPath'

const canUpdate = (row: CheckRow) => ['update', 'repair', 'different', 'incomplete'].includes(row.status)

function BindSource({
  files,
  close,
  saved,
}: {
  files: InventoryFile[]
  close: () => void
  saved: () => void
}) {
  const file = files[0]
  const batch = files.length > 1
  const [source, setSource] = useState<Source>('huggingface')
  const [repo, setRepo] = useState('')
  const [revision, setRevision] = useState('main')
  const [editedPath, setEditedPath] = useState<string | null>(null)
  const [choice, setChoice] = useState('')
  const [options, setOptions] = useState<string[]>([])
  const [preview, setPreview] = useState<string[]>([])
  const [regrouped, setRegrouped] = useState(false)
  const remote = editedPath ?? suggestedRemotePath(file.path, file.rootDir, repo)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const clearChoices = () => {
    setChoice('')
    setOptions([])
    setPreview([])
    setRegrouped(false)
    setError('')
  }
  const submit = async () => {
    if (options.length && !choice) {
      setError('请先选择仓库内的完整路径。')
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await invokeCmd<BindResult>('bind_library_source', {
        path: file.path,
        source,
        repoId: repo.trim(),
        revision: revision.trim(),
        remotePath: remote.trim(),
        exactPath: Boolean(choice),
        shardPaths: batch ? files.map((f) => f.path) : undefined,
        approvedPaths: preview.length ? preview : undefined,
      })
      if (result.status === 'choose') {
        setPreview([])
        setChoice('')
        setOptions(result.paths)
        setError(result.paths.length ? result.message : '该分支没有可关联的权重文件。')
        return
      }
      if (result.status === 'preview') {
        setOptions([])
        setPreview(result.paths)
        setRegrouped(Boolean(result.regrouped))
        return
      }
      saved()
    } catch (e) {
      setError(toErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  const field = 'w-full rounded-control border border-line bg-surface p-2'
  return (
    <ConfirmDialog
      open
      title={batch ? `关联 ${files.length} 个分片` : '关联权重来源'}
      description={file.path}
      tone="primary"
      confirmLabel={
        batch ? (preview.length ? `确认关联 ${files.length} 个分片` : '查看分片对应关系') : '核对并关联'
      }
      busy={busy}
      onClose={close}
      onConfirm={() => void submit()}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-2 text-secondary">
        <label className="block">
          来源
          <select
            className={field}
            value={source}
            onChange={(e) => {
              const s = e.target.value as Source
              setSource(s)
              setRevision(defaultRevisionFor(s))
              clearChoices()
            }}
          >
            <option value="huggingface">HuggingFace</option>
            <option value="modelscope">ModelScope</option>
          </select>
        </label>
        <label className="block">
          仓库
          <input
            className={field}
            placeholder="组织/仓库名"
            value={repo}
            onChange={(e) => {
              setRepo(e.target.value)
              clearChoices()
            }}
          />
        </label>
        <label className="block">
          跟踪分支或版本
          <input
            className={field}
            value={revision}
            onChange={(e) => {
              setRevision(e.target.value)
              clearChoices()
            }}
          />
        </label>
        <label className="block">
          {batch ? '首个本地分片对应的仓库路径' : '仓库内文件路径'}
          <input
            className={field}
            value={remote}
            placeholder="例如 MTP/model.gguf"
            onChange={(e) => {
              setEditedPath(e.target.value)
              clearChoices()
            }}
          />
        </label>
        {options.length > 0 && (
          <label className="block">
            选择远端权重
            <select
              className={field}
              value={choice}
              onChange={(e) => {
                setChoice(e.target.value)
                if (e.target.value) {
                  setEditedPath(e.target.value)
                  setError('')
                }
              }}
            >
              <option value="">请选择仓库内的完整路径</option>
              {options.map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </select>
          </label>
        )}
        {preview.length > 0 && (
          <div className="max-h-48 overflow-y-auto text-meta" aria-label="分片对应关系">
            {regrouped ? (
              <>
                <p>
                  本地 {files.length} 片 → 远端 {preview.length}{' '}
                  片。关联后可检查整组更新；下载替换由你另行确认。
                </p>
                <p className="mt-2 font-medium">本地分片</p>
                {files.map((f) => (
                  <p className="break-all" key={f.path}>
                    {f.path.split(/[\\/]/).pop()}
                  </p>
                ))}
                <p className="mt-2 font-medium">当前远端分片</p>
                {preview.map((path) => (
                  <p className="break-all" key={path}>
                    {path}
                  </p>
                ))}
              </>
            ) : (
              preview.map((path, index) => (
                <p className="my-2 break-all" key={path}>
                  {files[index].path.split(/[\\/]/).pop()} → {path}
                </p>
              ))
            )}
          </div>
        )}
        {busy && batch && preview.length > 0 && <p role="status">正在核对本地分片…</p>}
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
      </fieldset>
    </ConfirmDialog>
  )
}

export function LibraryUpdateCheck({
  request,
  scope,
  onActivity,
}: {
  request: number
  scope: string
  onActivity: (active: boolean) => void
}) {
  const [groups, setGroups] = useState<CheckGroup[]>([])
  const [unknown, setUnknown] = useState<InventoryFile[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [checking, setChecking] = useState(false)
  const [finished, setFinished] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [plans, setPlans] = useState<ModelUpdate[]>([])
  const [binding, setBinding] = useState<InventoryFile[] | null>(null)
  const [bulk,setBulk]=useState(false)
  const unknownGroups = useMemo(() => bindingGroups(unknown), [unknown])
  const [repeat, setRepeat] = useState(0)
  const [limits, setLimits] = useState<Record<string, number>>({})
  const revealMore = (id: string) => setLimits((old) => ({ ...old, [id]: (old[id] ?? 50) + 100 }))
  const [alternates, setAlternates] = useState<Record<string, CheckGroup>>({})
  const digestBatches = useMemo(() => pendingDigestBatches(groups), [groups])
  const [digestProgress, setDigestProgress] = useState('')
  const [digestReport, setDigestReport] = useState<DigestReport[]>([])
  useEffect(() => {
    setDigestReport([])
    setDigestProgress('')
  }, [request, scope])
  const generation = useRef(0)
  const toast = useAppStore((s) => s.pushToast)
  const setPage = useAppStore((s) => s.setPage)
  const pendingPlans = useRef<ModelUpdate[]>([])
  const cancelPlans = async (items: ModelUpdate[]) => {
    const failed: ModelUpdate[] = []
    for (const job of items) {
      try {
        await modelUpdateAction(job.id, 'cancel')
      } catch (e) {
        failed.push(job)
        setError(toErrorText(e))
      }
    }
    pendingPlans.current = failed
    setPlans(failed)
  }
  useEffect(() => {
    const id = ++generation.current
    if (!request) return
    const active = () => generation.current === id
    setError('')
    setGroups([])
    setLimits({})
    setAlternates({})
    setUnknown([])
    setSelected(new Set())
    setChecking(true)
    setFinished(0)
    void (async () => {
      const inventory = await invokeCmd<InventoryFile[]>('library_update_inventory')
      if (!active()) return
      const batches = groupOrigins(inventory)
      setGroups(batches)
      setUnknown(inventory.filter((f) => !f.origin))
      await checkGroups(
        batches,
        getRepoDetail,
        (g) => {
          setGroups((old) => old.map((item) => (item.id === g.id ? g : item)))
          setFinished((n) => n + 1)
        },
        active,
      )
    })()
      .catch((e) => {
        if (active()) setError(toErrorText(e))
      })
      .finally(() => {
        if (active()) setChecking(false)
      })
    return () => {
      generation.current++
    }
  }, [request, scope, repeat])
  useEffect(
    () => () => {
      for (const job of pendingPlans.current) void modelUpdateAction(job.id, 'cancel').catch(() => {})
    },
    [],
  )
  useEffect(() => {
    onActivity(checking || busy || bulk || Boolean(binding) || plans.length > 0)
  }, [checking, busy, bulk, binding, plans.length, onActivity])
  if (!request) return null
  const displayed = groups.map((g) => alternates[g.id] ?? g)
  const rows = displayed.flatMap((g) => g.rows)
  const candidates = rows.filter(canUpdate)
  const digestCount = digestBatches.reduce((n, b) => n + b.paths.length, 0)
  const verify = async () => {
    const id = generation.current
    const reports: DigestReport[] = []
    setBusy(true)
    setDigestReport([])
    setError('')
    try {
      for (const batch of digestBatches) {
        if (generation.current !== id) break
        const offset = reports.length
        setDigestProgress(`正在读取原仓库清单 · ${batch.repoId} · ${batch.revision}`)
        try {
          const checked = await verifyLibraryDigests(batch, ({ index, path, bytes }) => {
            if (generation.current === id) {
              setDigestProgress(`正在核对 ${offset + index + 1}/${digestCount} · ${path.split(/[\\/]/).pop()} · ${formatBytes(bytes)}`)
            }
          })
          reports.push(...checked)
        } catch (e) {
          for (const path of batch.paths) reports.push({ path, error: toErrorText(e) })
        }
      }
      if (generation.current === id) {
        setDigestReport(reports)
        setRepeat((n) => n + 1)
      }
    } finally {
      setDigestProgress('')
      setBusy(false)
    }
  }
  const retry = async (group: CheckGroup) => {
    const id = generation.current
    setBusy(true)
    try {
      await checkGroups(
        [group],
        getRepoDetail,
        (g) => setGroups((old) => old.map((x) => (x.id === g.id ? g : x))),
        () => id === generation.current,
      )
    } finally {
      setBusy(false)
    }
  }
  const compareOther = async (group: CheckGroup) => {
    const id = generation.current
    setBusy(true)
    setError('')
    setSelected(new Set())
    try {
      const source = group.source === 'huggingface' ? 'modelscope' : 'huggingface'
      const alternate = { ...group, source, revision: defaultRevisionFor(source), rows: [] } as CheckGroup
      await checkGroups(
        [alternate],
        getRepoDetail,
        (g) => {
          if (g.error) {
            setError(g.error)
            return
          }
          setAlternates((prev) => ({ ...prev, [group.id]: g }))
        },
        () => id === generation.current,
      )
    } finally {
      setBusy(false)
    }
  }
  const prepare = async () => {
    setBusy(true)
    setError('')
    const prepared: ModelUpdate[] = []
    try {
      for (const g of displayed) {
        const batches = new Map<string, CheckRow[]>()
        for (const row of g.rows.filter((r) => selected.has(r.id) && canUpdate(r))) {
          const f = row.files[0]
          const location = JSON.stringify([
            f.rootDir,
            f.path.replace(/[\\/][^\\/]*$/, ''),
            f.origin!.remotePath.split('/').slice(0, -1),
          ])
          let copy = 0
          let key = location
          while (
            batches
              .get(key)
              ?.some((existing) => existing.remote.some((r) => row.remote.some((f) => f.path === r.path)))
          ) {
            key = JSON.stringify([location, ++copy])
          }
          const batch = batches.get(key) ?? []
          batch.push(row)
          batches.set(key, batch)
        }
        for (const batch of batches.values()) {
          const local = batch.flatMap((r) => r.files)
          const job = await invokeCmd<ModelUpdate>('prepare_model_update', {
            source: g.source,
            repoId: g.repoId,
            revision: g.revision,
            saveDir: local[0].rootDir,
            originalSource: local[0].origin!.source,
            originalRevision: local[0].origin!.revision,
            libraryPaths: local.map((f) => f.path),
            paths: [...new Set(batch.flatMap((r) => r.remote.map((f) => f.path)))],
          })
          prepared.push(job)
        }
      }
      pendingPlans.current = prepared
      setPlans(prepared)
    } catch (e) {
      await cancelPlans(prepared)
      setError(toErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  const start = async () => {
    setBusy(true)
    setError('')
    let started = 0
    try {
      for (const job of plans) {
        await modelUpdateAction(job.id, 'start')
        started++
        pendingPlans.current = pendingPlans.current.filter((p) => p.id !== job.id)
      }
      setPlans([])
      setSelected(new Set())
      setPage('downloads')
      toast('success', '所选权重已加入更新队列')
    } catch (e) {
      setPlans([...pendingPlans.current])
      setError(`已加入 ${started} 批。其余批次可重试：${toErrorText(e)}`)
    } finally {
      setBusy(false)
    }
  }
  const controlsBusy = busy || checking || plans.length > 0
  return (
    <section
      className="space-y-3 rounded-card border border-line bg-surface p-4"
      aria-label="权重更新检查结果"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-section font-semibold">权重更新</h2>
        <p role="status" className="text-meta text-fg-secondary">
          {checking
            ? `正在检查 ${finished}/${groups.length} 个仓库来源…`
            : `${groups.length} 个仓库来源 · 可更新 ${rows.filter((r) => r.status === 'update').length} 项 · 待修复或替换 ${candidates.filter((r) => r.status !== 'update').length} 项 · 检查失败 ${groups.filter((g) => g.error).length} 项`}
        </p>
        {digestCount > 0 && (
          <Button size="sm" variant="secondary" title="按每个文件记录的原仓库和分支核对 SHA-256" disabled={controlsBusy} onClick={() => void verify()}>
            批量核对摘要（{digestCount}）
          </Button>
        )}
        {candidates.length > 0 && (
          <div className="ml-auto flex gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={controlsBusy}
              onClick={() =>
                setSelected(new Set(selected.size === candidates.length ? [] : candidates.map((r) => r.id)))
              }
            >
              {selected.size === candidates.length ? '清空选择' : '选择全部可处理项'}
            </Button>
            <Button size="sm" disabled={!selected.size || controlsBusy} onClick={() => void prepare()}>
              更新所选（{selected.size}）
            </Button>
          </div>
        )}
      </div>
      {digestProgress && <p role="status" className="break-all text-meta">{digestProgress}</p>}
      {digestReport.length > 0 && (
        <div className="space-y-1 text-meta">
          <p role="status">
            已核对 {digestReport.filter((r) => 'status' in r).length} 个文件 · 一致 {digestReport.filter((r) => 'status' in r && r.status === 'matched').length}
            {' · '}内容不同 {digestReport.filter((r) => 'status' in r && r.status === 'different').length}
            {' · '}远端缺少摘要 {digestReport.filter((r) => 'status' in r && r.status === 'unavailable').length}
          </p>
          {digestReport.some((r) => 'error' in r) && (
            <details>
              <summary className="cursor-pointer">查看核对失败的文件（{digestReport.filter((r) => 'error' in r).length}）</summary>
              {digestReport.map((r) => 'error' in r && <p className="break-all" key={r.path}>{r.path} · {r.error}</p>)}
            </details>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-secondary text-danger">
          {error}
        </p>
      )}
      <div className="max-h-96 space-y-2 overflow-y-auto">
        {displayed.map((g) => (
          <details key={g.id} open={g.error || g.rows.some((r) => r.status !== 'current') ? true : undefined}>
            <summary className="cursor-pointer text-secondary font-medium">
              {g.repoId} · {SOURCE_LABEL[g.source]} · {g.revision} ·{' '}
              {g.error ? '检查失败' : `${g.rows.length} 项`}
            </summary>
            {alternates[g.id] ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={controlsBusy}
                onClick={() => {
                  setSelected(new Set())
                  setAlternates((prev) => {
                    const next = { ...prev }
                    delete next[g.id]
                    return next
                  })
                }}
              >
                返回原来源
              </Button>
            ) : (
              <Button size="xs" variant="ghost" disabled={controlsBusy} onClick={() => void compareOther(g)}>
                与另一来源对比
              </Button>
            )}
            {g.error && (
              <p className="break-all text-secondary text-danger">
                {g.error}{' '}
                <Button size="xs" variant="ghost" disabled={controlsBusy} onClick={() => void retry(g)}>
                  重查此仓库
                </Button>
              </p>
            )}
            {g.rows.slice(0, limits[g.id] ?? 50).map((r) => (
              <label key={r.id} className="flex items-center gap-2 py-1 text-secondary">
                <input
                  aria-label={`选择更新 ${r.name}`}
                  type="checkbox"
                  disabled={!canUpdate(r) || controlsBusy}
                  checked={selected.has(r.id)}
                  onChange={(e) =>
                    setSelected((old) => {
                      const next = new Set(old)
                      if (e.target.checked) next.add(r.id)
                      else next.delete(r.id)
                      return next
                    })
                  }
                />
                <span
                  className="min-w-0 flex-1 truncate"
                  title={r.files.map((f) => f.readError || f.path).join('\n')}
                >
                  {r.name}
                </span>
                <span>
                  {alternates[g.id] && canUpdate(r)
                    ? '来源差异'
                    : alternates[g.id] && r.status === 'current'
                      ? '同内容，可复用'
                      : alternates[g.id] && r.status === 'remoteUnhashed'
                        ? '该来源缺少 SHA-256'
                        : checkLabels[r.status]}
                </span>
                {canUpdate(r) && <span>{r.bytes ? formatBytes(r.bytes) : '大小待核对'}</span>}
              </label>
            ))}
            {g.rows.length > (limits[g.id] ?? 50) && (
              <Button size="xs" variant="ghost" onClick={() => revealMore(g.id)}>
                显示更多文件
              </Button>
            )}
          </details>
        ))}
        {unknown.length > 0 && (
          <details>
            <summary className="cursor-pointer text-secondary">来源未知 · {unknown.length} 个文件</summary>
            <Button size="sm" variant="secondary" disabled={controlsBusy} onClick={()=>setBulk(true)}>批量关联来源</Button>
            {unknownGroups.slice(0, limits.unknown ?? 50).map((group) => {
              const rows = group.map((f) => (
                <div key={f.path} className="flex items-center gap-2 text-meta">
                  <span className="min-w-0 flex-1 truncate" title={f.path}>
                    {f.path}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={f.busy || controlsBusy}
                    onClick={() => setBinding([f])}
                  >
                    关联来源
                  </Button>
                </div>
              ))
              if (group.length === 1) return rows[0]
              return (
                <div key={group[0].path} className="my-1 rounded-control border border-line px-2 py-1">
                  <div className="flex items-center justify-between gap-2 text-secondary">
                    <span className="min-w-0 truncate" title={group[0].path}>
                      {group[0].path
                        .split(/[\\/]/)
                        .pop()
                        ?.replace(/-\d+-of-\d+(?=\.)/i, '')}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={controlsBusy || group.some((f) => f.busy)}
                      onClick={() => setBinding(group)}
                    >
                      关联 {group.length} 个分片
                    </Button>
                  </div>
                  <details>
                    <summary className="cursor-pointer text-meta text-fg-secondary">查看分片</summary>
                    {rows}
                  </details>
                </div>
              )
            })}
            {unknownGroups.length > (limits.unknown ?? 50) && (
              <Button size="xs" variant="ghost" onClick={() => revealMore('unknown')}>
                显示更多文件
              </Button>
            )}
          </details>
        )}
      </div>
      {bulk&&<BulkBindDialog files={unknown} onClose={rescan=>{setBulk(false);if(rescan)setRepeat(n=>n+1)}} onManual={f=>{setBulk(false);setBinding(f)}}/>}
      {binding && (
        <BindSource
          files={binding}
          close={() => setBinding(null)}
          saved={() => {
            setBinding(null)
            setRepeat((n) => n + 1)
          }}
        />
      )}
      <ConfirmDialog
        open={plans.length > 0}
        busy={busy}
        title="确认更新所选权重"
        tone="primary"
        confirmLabel="下载并替换"
        onConfirm={() => void start()}
        onClose={() => {
          setBusy(true)
          void cancelPlans(plans).finally(() => setBusy(false))
        }}
        description={`需要暂存约 ${formatBytes(plans.reduce((n, p) => n + p.total, 0))}。新版校验通过后替换下列目标文件，并清理旧权重。`}
      >
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        <div className="max-h-64 overflow-y-auto text-meta">
          {plans.map((p) => (
            <div key={p.id} className="mt-2">
              <strong>
                {SOURCE_LABEL[p.source]} · {p.repoId} · {p.revision}
              </strong>
              {p.files.map((f) => (
                <p key={f.path} className="break-all">
                  {f.remove ? '移除旧分片' : f.reuse ? '复用' : '下载'} · {f.target}
                  {f.oldSource && f.oldSource !== p.source
                    ? ` · ${SOURCE_LABEL[f.oldSource]} → ${SOURCE_LABEL[p.source]}`
                    : ''}
                  {!f.remove && !f.sha256 ? '（远端无 SHA-256）' : ''}
                </p>
              ))}
            </div>
          ))}
        </div>
      </ConfirmDialog>
    </section>
  )
}
