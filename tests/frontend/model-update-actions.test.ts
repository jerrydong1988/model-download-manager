import { test } from 'node:test'
import assert from 'node:assert/strict'
import { repoFileState } from '../../src/lib/repoFileState.ts'
import type { RepoFile, DownloadTask } from '../../src/types.ts'

const file: RepoFile = { path: 'model.gguf', name: 'model.gguf', size: 10, kind: 'weight', sha256: 'b'.repeat(64) }
test('cross-source differences offer replacement without enabling normal download', () => {
  const state = repoFileState(file, 'modelscope', undefined, { path: file.path, source: 'huggingface', status: 'different' })!
  assert.equal(state.label, '来源差异')
  assert.equal(state.updateAction, '替换来源')
  assert.equal(state.disabled, true)
})
test('identical cross-source content is reusable; missing content can be restored', () => {
  assert.equal(repoFileState(file, 'modelscope', undefined, { path: file.path, source: 'huggingface', status: 'verified' })?.updateAction, undefined)
  assert.equal(repoFileState(file, 'huggingface', undefined, { path: file.path, source: 'huggingface', status: 'missing' })?.updateAction, '补下载')
})

test('changed upstream content and changed local content get distinct actions', () => {
  const task = {status: 'completed', source: 'huggingface', totalSize: file.size, sha256: 'a'.repeat(64)} as DownloadTask
  const local = {path: file.path, source: 'huggingface' as const, status: 'different' as const}
  assert.equal(repoFileState(file, 'huggingface', task, local)?.updateAction, '更新')
  const changedLocal = repoFileState(file, 'huggingface', {...task, sha256: file.sha256}, local)!
  assert.equal(changedLocal.label, '本地文件已变化')
  assert.equal(changedLocal.updateAction, '修复')
})
