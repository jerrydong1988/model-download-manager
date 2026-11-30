import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inferOrigin, bulkRows, probeOrigins, reviewGroup } from '../../src/lib/bulkOrigins.ts'
import type { RepoDetail, RepoFile } from '../../src/types.ts'
import type { InventoryFile } from '../../src/lib/libraryUpdates.ts'

const local = (p: string): InventoryFile => ({
  path: 'D:/models/' + p,
  rootDir: 'D:/models',
  localSha: null,
  size: 4,
  busy: false,
  origin: null,
})
const file = (path: string, size = 4, sha256: string | undefined = 'a'.repeat(64)): RepoFile => ({
  path,
  name: path.split('/').pop()!,
  kind: 'weight',
  size,
  sha256,
})
test('repository inference respects scan root and skips custom revision folders', () => {
  assert.deepEqual(inferOrigin(local('org/repo/MTP/a.gguf')), { repo: 'org/repo', remotePath: 'MTP/a.gguf' })
  assert.equal(inferOrigin(local('a.gguf')), null)
  assert.equal(inferOrigin(local('.mdm-revisions/1234/org/repo/a.gguf')), null)
  assert.equal(inferOrigin({ ...local('org/repo/a.gguf'), path: 'D:/models-old/org/repo/a.gguf' }), null)
})
test('preview reads each manifest once, switches preference offline, and falls back on 404', async () => {
  const inventory = ['org/both/a.gguf', 'org/both/b.gguf', 'org/solo/a.gguf'].map(local)
  const calls: string[] = []
  const data = await probeOrigins(
    inventory,
    async (s, r, v) => {
      calls.push([s, r, v].join('/'))
      if (r === 'org/solo' && s === 'modelscope') throw Error('HTTP 404')
      return { files: [file('a.gguf'), file('b.gguf')] } as RepoDetail
    },
    () => {},
    () => true,
  )
  assert.equal(calls.length, 4)
  assert.equal(new Set(calls).size, 4)
  const rows = bulkRows(inventory, data, 'modelscope')
  assert.deepEqual(
    rows.map((r) => r.suggested),
    ['modelscope', 'modelscope', 'huggingface'],
  )
  assert.ok(rows.every((r) => r.auto))
  assert.ok(bulkRows(inventory, data, 'huggingface').every((r) => r.suggested === 'huggingface'))
  assert.equal(reviewGroup(rows[0], 'modelscope').files[0].allowDifference, false)
})
test('size and digest differences, ambiguous paths, and unavailable sites require review', () => {
  const f = local('org/repo/a.gguf')
  for (const [hf, ms] of [
    [{ files: [file('a.gguf', 8)] }, { files: [file('a.gguf', 8)] }],
    [{ files: [file('a.gguf')] }, { files: [file('a.gguf', 4, 'b'.repeat(64))] }],
    [{ files: [file('a.gguf')] }, { files: [], error: 'network timeout' }],
    [{ files: [file('MTP/a.gguf'), file('other/a.gguf')] }, { files: [file('a.gguf')] }],
    [{ files: [file('a.gguf', 4, '')] }, { files: [] }],
  ] as const) {
    const data = new Map([
      [
        'org/repo',
        { huggingface: { ...hf, files: [...hf.files] }, modelscope: { ...ms, files: [...ms.files] } },
      ],
    ])
    assert.equal(bulkRows([f], data, 'modelscope')[0].auto, false)
  }
  const data = new Map([
    ['org/repo', { huggingface: { files: [file('a.gguf')] }, modelscope: { files: [file('a.gguf')] } }],
  ])
  const mismatch = bulkRows([{ ...f, localSha: 'old' }], data, 'huggingface')[0]
  assert.equal(mismatch.auto, false)
  assert.equal(reviewGroup(mismatch, 'huggingface').files[0].allowDifference, true)
})
