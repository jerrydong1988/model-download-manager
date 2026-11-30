import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { InventoryFile } from '../../src/lib/libraryUpdates.ts'
import { bindingGroups, suggestedRemotePath } from '../../src/lib/bindPath.ts'

test('the configured repository prefix is removed and nested directories are preserved', () => {
  assert.equal(
    suggestedRemotePath(
      String.raw`D:\Local Model\unsloth\Qwen\MTP\model.gguf`,
      'd:/local model/',
      'unsloth/Qwen',
    ),
    'MTP/model.gguf',
  )
  assert.equal(suggestedRemotePath('D:/models/org/repo/file.gguf', 'D:/models', 'org/repo'), 'file.gguf')
})
test('custom layout and similar repository names fall back to basename', () => {
  assert.equal(
    suggestedRemotePath('D:/models/org/repo-other/MTP/file.gguf', 'D:/models', 'org/repo'),
    'file.gguf',
  )
  assert.equal(
    suggestedRemotePath('D:/elsewhere/org/repo/MTP/file.gguf', 'D:/models', 'org/repo'),
    'file.gguf',
  )
})

test('unknown shards group across list order, without mixing directories, quantizations or counts', () => {
  const items = [
    'X/m-00003-of-00003.gguf',
    'X/m-00001-of-00003.gguf',
    'Y/m-00001-of-00003.gguf',
    'X/m-00002-of-00003.gguf',
    'X/m-00002-of-00002.gguf',
    'X/m-Q8-00001-of-00003.gguf',
    'X/single.gguf',
  ].map(
    (path) =>
      ({ path, rootDir: 'X', size: 0, origin: null, localSha: null, busy: false }) satisfies InventoryFile,
  )
  const groups = bindingGroups(items)
  assert.deepEqual(
    groups[0].map((f) => f.path),
    ['X/m-00001-of-00003.gguf', 'X/m-00002-of-00003.gguf', 'X/m-00003-of-00003.gguf'],
  )
  assert.deepEqual(
    groups.map((g) => g.length),
    [3, 1, 1, 1, 1],
  )
})
