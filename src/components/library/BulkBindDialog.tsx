import { useEffect, useMemo, useRef, useState } from 'react'
import type { Source } from '../../types'
import type { InventoryFile } from '../../lib/libraryUpdates'
import { bulkRows, probeOrigins, reviewGroup, type BulkRow, type Manifests } from '../../lib/bulkOrigins'
import { bindReviewedOrigins, getRepoDetail, toErrorText } from '../../lib/ipc'
import { SOURCE_LABEL } from '../../lib/labels'
import { formatBytes } from '../../lib/format'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Button } from '../ui/Button'

export function BulkBindDialog({
  files,
  onClose,
  onManual,
}: {
  files: InventoryFile[]
  onClose: (rescan: boolean) => void
  onManual: (files: InventoryFile[]) => void
}) {
  const [preferred, setPreferred] = useState<Source>('huggingface')
  const [data, setData] = useState<Manifests | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [progress, setProgress] = useState('')
  const [failure, setFailure] = useState('')
  const [selection, setSelection] = useState<Record<string, boolean>>({})
  const [choices, setChoices] = useState<Record<string, Source>>({})
  const [limit, setLimit] = useState(60)
  const [working, setWorking] = useState(false)
  const [result, setResult] = useState<{ bound: number; errors: string[] } | null>(null)
  const stop = useRef(false)
  const submitting = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stop.current = true
    }
  }, [])
  useEffect(() => {
    let active = true
    setData(null)
    setFailure('')
    setSelection({})
    setChoices({})
    void probeOrigins(
      files,
      getRepoDetail,
      (done, total) => {
        if (active) setProgress(`正在查找两站清单 · ${done}/${total} 个仓库`)
      },
      () => active,
    )
      .then((next) => {
        if (active) setData(next)
      })
      .catch((e) => {
        if (active) setFailure(toErrorText(e))
      })
    return () => {
      active = false
    }
  }, [files, attempt])
  const rows = useMemo(() => (data ? bulkRows(files, data, preferred) : []), [files, data, preferred])
  const checked = (r: BulkRow) => r.suggested && (selection[r.id] ?? r.auto)
  const picked = rows.filter(checked)
  const selectedFiles = picked.flatMap((r) => r.local)
  const totalBytes = selectedFiles.reduce((n, f) => n + f.size, 0)
  const submit = async () => {
    if (result) {
      onClose(true)
      return
    }
    if (submitting.current || !picked.length) return
    submitting.current = true
    stop.current = false
    setWorking(true)
    setFailure('')
    const batches = new Map<string, { repo: string; source: Source; rows: BulkRow[] }>()
    for (const row of picked) {
      const source = choices[row.id] ?? row.suggested!
      const key = JSON.stringify([row.repo, source])
      const batch = batches.get(key) ?? { repo: row.repo, source, rows: [] }
      batch.rows.push(row)
      batches.set(key, batch)
    }
    let bound = 0,
      handled = 0
    const errors: string[] = []
    for (const batch of batches.values()) {
      if (stop.current || !alive.current) break
      const items = batch.rows.map((r) => reviewGroup(r, batch.source)),
        flat = items.flatMap((g) => g.files)
      const index = new Map(flat.map((f, i) => [f.path.replace(/\\/g, '/').toLowerCase(), i]))
      setProgress(`正在复核 ${SOURCE_LABEL[batch.source]} · ${batch.repo}`)
      try {
        const reports = await bindReviewedOrigins(batch.source, batch.repo, items, (p) => {
          if (!alive.current) return
          const i = index.get(p.path.replace(/\\/g, '/').toLowerCase())
          setProgress(
            `核验 ${handled + (i ?? 0) + 1}/${selectedFiles.length} · ${p.path.split(/[\\/]/).pop()} · ${formatBytes(p.bytes)}${i !== undefined ? ' / ' + formatBytes(flat[i].localSize) : ''}`,
          )
        })
        for (const report of reports) {
          if (report.error) errors.push(`${report.paths.join('、')}：${report.error}`)
          else bound += report.paths.length
        }
      } catch (e) {
        errors.push(`${batch.repo}：${toErrorText(e)}`)
      }
      handled += flat.length
    }
    if (handled < selectedFiles.length)
      errors.push(`已停止，剩余 ${selectedFiles.length - handled} 个文件未处理。`)
    if (alive.current) {
      setResult({ bound, errors })
      setWorking(false)
    }
    submitting.current = false
  }
  const counts = rows.reduce((n, r) => n + (r.auto ? r.local.length : 0), 0)
  return (
    <ConfirmDialog
      open
      wide
      busy={working}
      tone="primary"
      title="批量关联权重来源"
      confirmLabel={result ? '完成' : `核验并关联（${selectedFiles.length}）`}
      confirmDisabled={!result && (!data || !picked.length)}
      onConfirm={() => void submit()}
      onClose={() => onClose(Boolean(result))}
      cancelLabel="关闭"
    >
      {result ? (
        <div role="status" className="max-h-64 overflow-auto text-secondary">
          <strong>已关联 {result.bound} 个文件</strong>
          {result.errors.map((s, i) => (
            <p className="mt-2 break-all text-warning" key={i}>
              {s}
            </p>
          ))}
        </div>
      ) : (
        <div className="space-y-3 text-secondary">
          <div className="flex flex-wrap items-center gap-3">
            <label>
              首选跟踪源{' '}
              <select
                disabled={working}
                value={preferred}
                className="rounded-control border border-line bg-surface px-2 py-1"
                onChange={(e) => {
                  setPreferred(e.target.value as Source)
                  setChoices({})
                  setSelection({})
                }}
              >
                <option value="huggingface">HuggingFace</option>
                <option value="modelscope">ModelScope</option>
              </select>
            </label>
            {data && (
              <Button size="xs" variant="ghost" disabled={working} onClick={() => setAttempt((n) => n + 1)}>
                重新预览
              </Button>
            )}
          </div>
          <p role="status" className="text-fg-secondary">
            {working || !data ? progress : `可直接核验 ${counts} 个 · 需核对 ${files.length - counts} 个`}
          </p>
          {failure && (
            <p role="alert" className="text-danger">
              {failure}
            </p>
          )}
          {working && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                stop.current = true
                setProgress('将在当前仓库完成后停止')
              }}
            >
              处理完当前仓库后停止
            </Button>
          )}
          {data && (
            <>
              <div className="max-h-[44vh] divide-y divide-line overflow-y-auto">
                {rows.slice(0, limit).map((row) => (
                  <div key={row.id} className="flex flex-wrap items-center gap-2 py-2">
                    <input
                      type="checkbox"
                      disabled={working || !row.suggested}
                      checked={Boolean(checked(row))}
                      aria-label={`关联 ${row.id}`}
                      onChange={(e) => setSelection((old) => ({ ...old, [row.id]: e.target.checked }))}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="break-all">
                        {row.local[0].path.split(/[\\/]/).pop()}
                        {row.local.length > 1 ? ` 等 ${row.local.length} 片` : ''}
                      </p>
                      <p className="break-all text-meta text-fg-secondary">
                        {row.repo || row.id} · {row.reason}
                      </p>
                      {row.suggested && !row.auto && (
                        <details className="text-meta text-fg-secondary">
                          <summary className="cursor-pointer">核对路径与大小</summary>
                          {row.local.map((file, i) => (
                            <div key={file.path} className="mt-1 break-all">
                              <p>
                                本地 · {file.path} · {formatBytes(file.size)}
                              </p>
                              {row.matches.map((m) => (
                                <p key={m.source}>
                                  {SOURCE_LABEL[m.source]} · {m.files[i].path} ·{' '}
                                  {formatBytes(m.files[i].size)} ·{' '}
                                  {m.files[i].sha256?.slice(0, 12) ?? '无摘要'}
                                </p>
                              ))}
                            </div>
                          ))}
                        </details>
                      )}
                    </div>
                    {row.suggested && (
                      <select
                        aria-label={`跟踪源 ${row.id}`}
                        disabled={working}
                        value={choices[row.id] ?? row.suggested}
                        className="rounded-control border border-line bg-surface p-1"
                        onChange={(e) =>
                          setChoices((old) => ({ ...old, [row.id]: e.target.value as Source }))
                        }
                      >
                        {row.matches.map((m) => (
                          <option key={m.source} value={m.source}>
                            {SOURCE_LABEL[m.source]}
                          </option>
                        ))}
                      </select>
                    )}
                    {!row.auto && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={working || row.local.some((f) => f.busy)}
                        onClick={() => onManual(row.local)}
                      >
                        手动关联
                      </Button>
                    )}
                  </div>
                ))}
                {rows.length > limit && (
                  <Button size="xs" variant="ghost" onClick={() => setLimit((n) => n + 100)}>
                    显示更多
                  </Button>
                )}
              </div>
              <p className="text-meta text-fg-secondary">
                已选 {selectedFiles.length} 个，共 {formatBytes(totalBytes)}
                。将核对本地摘要并保存跟踪源。手动勾选内容差异项会保留本地版本，供后续检查更新。
              </p>
            </>
          )}
        </div>
      )}
    </ConfirmDialog>
  )
}
