import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RepoDetail, RepoFile, Source } from '../../src/types.ts'
import { groupOrigins, compareGroup, checkGroups, pendingDigestBatches, type InventoryFile } from '../../src/lib/libraryUpdates.ts'

const repo = (files: RepoFile[]) => ({ files }) as RepoDetail
const remote = (path: string, sha256?: string, size = 100): RepoFile => ({
  name: path,
  path,
  size,
  sha256,
  kind: 'weight',
})
function weight(path: string, source: Source = 'huggingface', revision = 'main'): InventoryFile {
  return {
    path: `D:/models/${path}`,
    rootDir: 'D:/models',
    size: 100,
    localSha: 'old',
    busy: false,
    origin: {
      path: `D:/models/${path}`,
      source,
      repoId: 'org/model',
      revision,
      remotePath: path,
      baselineSha: 'old',
      baselineSize: 100,
      localSha: 'old',
    },
  }
}
test('query each original source and revision once, continue past a failed repository', async () => {
  const groups = groupOrigins([
    weight('a'),
    weight('b'),
    weight('c', 'modelscope', 'master'),
    weight('d', 'huggingface', 'draft'),
    { ...weight('imported'), origin: null },
  ])
  const calls: string[] = []
  const results: string[] = []
  await checkGroups(
    groups,
    async (s, r, v) => {
      calls.push([s, r, v].join('/'))
      if (v === 'draft') throw Error('offline')
      return repo([remote('a', 'new'), remote('b', 'old'), remote('c', 'old')])
    },
    (g) => results.push(g.error ?? g.rows.map((r) => r.status).join(',')),
  )
  assert.equal(calls.length, 3)
  assert.ok(results.includes('update,current'))
  assert.ok(results.includes('offline'))
  assert.ok(results.includes('current'))
})
test('unchanged remote, local repair, insufficient hash, and removed file are distinct', () => {
  const [g] = groupOrigins([weight('a'), { ...weight('b'), localSha: 'changed' }, weight('c'), weight('d')])
  const rows = compareGroup(g, repo([remote('a', 'old'), remote('b', 'old'), remote('c')]))
  assert.deepEqual(
    rows.map((r) => r.status),
    ['current', 'repair', 'uncertain', 'missing'],
  )
})
test('a new shard layout is one actionable item per installed copy', () => {
  const a = weight('model-00001-of-00002.gguf'),
    b = weight('model-00002-of-00002.gguf')
  const [g] = groupOrigins([a, b, { ...a, path: 'E:/other/a.gguf' }, { ...b, path: 'E:/other/b.gguf' }])
  const rows = compareGroup(g, repo([1, 2, 3].map((i) => remote(`model-0000${i}-of-00003.gguf`, 'new'))))
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.status, 'update')
    assert.equal(row.bytes, 300)
    assert.equal(row.files.length, 2)
  }
})

test('digest verification selects only uncertain shards from the original tracked revision', () => {
  const a = weight('MTP/m-00001-of-00002.gguf'), b = weight('MTP/m-00002-of-00002.gguf')
  b.localSha = b.origin!.localSha = b.origin!.baselineSha = null
  const [group] = groupOrigins([a,b])
  group.rows = compareGroup(group, repo([remote(a.origin!.remotePath, 'old'), remote(b.origin!.remotePath, 'new')]))
  assert.deepEqual(pendingDigestBatches([group])[0].paths, [b.path])
  assert.deepEqual(pendingDigestBatches([{ ...group, source: 'modelscope' }]), [])
  b.origin!.lastDigestCheck = { status: 'unavailable', remoteSha: null, remoteSize: 100 }
  b.localSha = b.origin!.localSha = 'observed'
  group.rows = compareGroup(group, repo([remote(a.origin!.remotePath, 'old'), remote(b.origin!.remotePath)]))
  assert.equal(group.rows[0].status, 'remoteUnhashed')
  assert.deepEqual(pendingDigestBatches([group]), [])
  assert.equal(compareGroup(group, repo([remote(a.origin!.remotePath, 'old'), remote(b.origin!.remotePath, 'observed')]))[0].status, 'current')
})
