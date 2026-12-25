import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSlashes, pathKey, relativePathOf } from '../../src/lib/pathNormalize.ts'
import {
  normalizeSlashes as treeNormalizeSlashes,
  relativePathOf as treeRelativePathOf,
} from '../../src/lib/libraryTree.ts'
import { downloadPathKey } from '../../src/lib/downloadPaths.ts'

test('normalizeSlashes strips Windows verbatim prefixes, converts separators, collapses repeated slashes, and strips trailing slashes', () => {
  assert.equal(normalizeSlashes(String.raw`\\?\D:\Models\org\repo\a.gguf`), 'D:/Models/org/repo/a.gguf')
  assert.equal(normalizeSlashes('\\\\?\\C:\\Models\\\\org///repo\\'), 'C:/Models/org/repo')
  assert.equal(normalizeSlashes('D:\\Models\\\\org\\repo\\\\\\'), 'D:/Models/org/repo')
  assert.equal(normalizeSlashes('D:/Models///org//a.gguf///'), 'D:/Models/org/a.gguf')
  assert.equal(normalizeSlashes('/var//models/org/a.gguf/'), '/var/models/org/a.gguf')
  assert.equal(normalizeSlashes('D:\\'), 'D:')
  assert.equal(normalizeSlashes('/'), '')
  assert.equal(normalizeSlashes(''), '')
})

test('pathKey produces identical case-insensitive keys across verbatim, mixed-separator, repeated-slash, and trailing-slash variants', () => {
  const expected = 'd:/models/org/repo/a.gguf'
  assert.equal(pathKey(String.raw`D:\Models\org\repo\a.gguf`), expected)
  assert.equal(pathKey(String.raw`\\?\d:\MODELS\\org\REPO\A.GGUF`), expected)
  assert.equal(pathKey('d:/models///org//repo/a.gguf///'), expected)
  assert.equal(downloadPathKey(String.raw`\\?\D:\Models\\org\repo\a.gguf`), expected)
})

test('relativePathOf computes boundary-safe relative paths and preserves original casing', () => {
  assert.equal(
    relativePathOf(String.raw`\\?\D:\Models\\Org\Repo\MTP\Model.gguf`, 'd:/models/'),
    'Org/Repo/MTP/Model.gguf',
  )
  assert.equal(relativePathOf('D:\\Models\\', 'd:/models'), '')
  assert.equal(relativePathOf('D:/Models-Old/Org/a.gguf', 'D:/Models'), null)
  assert.equal(relativePathOf('E:/Models/Org/a.gguf', 'D:/Models'), null)
  assert.equal(relativePathOf('D:/Models/Org/a.gguf', ''), null)
  assert.equal(relativePathOf('D:/Models/Org/a.gguf', '/'), null)
  assert.equal(relativePathOf('/mnt/models/Org/a.gguf', '/mnt/models/'), 'Org/a.gguf')
  assert.equal(relativePathOf('/mnt/models-extra/Org/a.gguf', '/mnt/models'), null)
})

test('libraryTree re-exports normalizeSlashes and relativePathOf from pathNormalize', () => {
  assert.equal(treeNormalizeSlashes, normalizeSlashes)
  assert.equal(treeRelativePathOf, relativePathOf)
})
