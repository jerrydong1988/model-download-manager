import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  downloadPathKey,
  normalizeSlashes,
  pathKey,
  relativePathOf,
} from '../../src/lib/downloadPaths.ts'
import * as libraryTree from '../../src/lib/libraryTree.ts'
import { directoryRevisions, duplicateFilePaths } from '../../src/lib/libraryCatalog.ts'
import { verifyPresentation } from '../../src/lib/verifyLabel.ts'
import { downloadQueue } from '../../src/lib/downloadQueue.ts'
import { bindingGroups, suggestedRemotePath } from '../../src/lib/bindPath.ts'
import { inferOrigin } from '../../src/lib/bulkOrigins.ts'
import type { DownloadTask, LocalFile } from '../../src/types.ts'
import type { ModelUpdate } from '../../src/lib/modelUpdates.ts'
import type { InventoryFile } from '../../src/lib/libraryUpdates.ts'

test('normalizeSlashes strips verbatim prefix, unifies separators, collapses repeated slashes, and trims trailing slashes', () => {
  assert.equal(normalizeSlashes('\\\\?\\C:\\Models\\\\org\\a.gguf'), 'C:/Models/org/a.gguf')
  assert.equal(normalizeSlashes('\\\\?\\D:\\Models///'), 'D:/Models')
  assert.equal(normalizeSlashes('D:\\\\Models\\\\\\org//repo///'), 'D:/Models/org/repo')
  assert.equal(normalizeSlashes('/srv//models///org/'), '/srv/models/org')
  assert.equal(normalizeSlashes('D:\\'), 'D:')
  assert.equal(normalizeSlashes('/'), '')
})

test('pathKey and downloadPathKey produce identical lowercase normalized keys', () => {
  const variants = [
    '\\\\?\\D:\\Models\\\\Org\\Model\\a.gguf',
    'd:/models/org/model/a.gguf',
    'D:\\Models\\Org\\Model\\a.gguf///',
    'd://models///org\\model\\a.gguf',
  ]
  for (const variant of variants) {
    assert.equal(pathKey(variant), 'd:/models/org/model/a.gguf')
    assert.equal(downloadPathKey(variant), pathKey(variant))
  }
})

test('relativePathOf handles verbatim prefixes, repeated slashes, trailing slashes, and case differences', () => {
  assert.equal(
    relativePathOf('\\\\?\\D:\\Models\\\\Org\\Repo\\MTP\\a.gguf', 'd:/models///'),
    'Org/Repo/MTP/a.gguf',
  )
  assert.equal(relativePathOf('\\\\?\\D:\\Models\\', 'd:/models'), '')
  assert.equal(relativePathOf('D:/Models-Old/org/a.gguf', 'D:/Models'), null)
  assert.equal(relativePathOf('D:/Models/org/a.gguf', ''), null)
  assert.equal(relativePathOf('/mnt//models/org/a.gguf', '/mnt/models/'), 'org/a.gguf')
})

test('libraryTree re-exports normalizeSlashes and relativePathOf from downloadPaths', () => {
  assert.equal(libraryTree.normalizeSlashes, normalizeSlashes)
  assert.equal(libraryTree.relativePathOf, relativePathOf)
})

test('downstream modules handle verbatim prefixes, repeated slashes, and trailing slashes consistently', () => {
  const task: DownloadTask = {
    taskId: 't1',
    source: 'huggingface',
    repoId: 'org/repo',
    remotePath: 'a.gguf',
    fileName: 'a.gguf',
    savePath: '\\\\?\\D:\\Models\\\\Org\\Repo\\a.gguf',
    tempPath: 'D:\\Models\\Org\\Repo\\a.gguf.part',
    totalSize: 100,
    downloaded: 100,
    status: 'completed',
    speed: 0,
    retries: 0,
    revision: 'main',
    addedAt: 1,
    verifyStatus: 'verified',
  }

  assert.equal(verifyPresentation('d:/models/org/repo/a.gguf', [task]).label, '已校验')

  const update: ModelUpdate = {
    id: 'u1',
    repoId: 'org/repo',
    source: 'huggingface',
    revision: 'main',
    phase: 'downloading',
    currentFile: 'a.gguf',
    total: 100,
    downloaded: 20,
    speed: 10,
    createdAt: 2,
    files: [
      {
        path: 'a.gguf',
        target: 'd:/models///org/repo/a.gguf',
        size: 100,
        downloaded: 20,
        reuse: false,
        remove: false,
      },
    ],
  }
  const queue = downloadQueue([task], [update])
  assert.equal(queue.length, 1)
  assert.equal(queue[0].modelUpdate?.id, 'u1')

  assert.equal(
    suggestedRemotePath(
      '\\\\?\\D:\\Models\\\\org\\repo\\MTP\\a.gguf',
      'd:/models///',
      '/org/repo/',
    ),
    'MTP/a.gguf',
  )

  const shards: InventoryFile[] = [
    { path: '\\\\?\\D:\\Models\\\\m-00002-of-00002.gguf', rootDir: 'D:/Models/', size: 1, origin: null, localSha: null, busy: false },
    { path: 'D:/Models/m-00001-of-00002.gguf', rootDir: 'D:/Models', size: 1, origin: null, localSha: null, busy: false },
  ]
  assert.equal(bindingGroups(shards).length, 1)

  assert.deepEqual(
    inferOrigin({
      path: '\\\\?\\D:\\Models\\\\org\\repo\\sub\\a.gguf',
      rootDir: 'd:/models///',
      size: 4,
      origin: null,
      localSha: null,
      busy: false,
    }),
    { repo: 'org/repo', remotePath: 'sub/a.gguf' },
  )

  const localFiles: LocalFile[] = [
    {
      path: '\\\\?\\D:\\Models\\\\Org\\a.gguf',
      name: 'a.gguf',
      size: 4,
      modifiedAt: 1,
      kind: 'weight',
      rootDir: 'd:/models///',
    },
    {
      path: 'E:/Archive//Org/a.gguf',
      name: 'a.gguf',
      size: 4,
      modifiedAt: 1,
      kind: 'weight',
      rootDir: '\\\\?\\E:\\Archive\\',
    },
  ]
  const dupes = duplicateFilePaths(localFiles)
  assert.equal(dupes.has('d:/models/org/a.gguf'), true)
  assert.equal(dupes.has('e:/archive/org/a.gguf'), true)

  const revisions = directoryRevisions([task])
  assert.equal(revisions.get('d:/models/org/repo'), 'main')

  assert.equal(libraryTree.fileBelongsToRoot(localFiles[0], '\\\\?\\D:\\Models\\'), true)
  const tree = libraryTree.buildLibraryTree([localFiles[0]], ['D:\\Models\\'])
  assert.equal(tree.roots[0].fileCount, 1)
  assert.equal(tree.externalCount, 0)
})
