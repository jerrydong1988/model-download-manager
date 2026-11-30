import { test } from 'node:test'
import assert from 'node:assert/strict'
import { downloadQueue, repositoryUpdateCards } from '../../src/lib/downloadQueue.ts'
import type { ModelUpdate } from '../../src/lib/modelUpdates.ts'
import type { DownloadTask } from '../../src/types.ts'
const job: ModelUpdate = {
  id: 'update', repoId: 'org/model', source: 'huggingface', revision: 'main', phase: 'downloading',
  currentFile: 'a.gguf', total: 300, downloaded: 50, speed: 10, createdAt: 2,
  files: [
    {path: 'a.gguf', target: 'D:/Models/a.gguf', size: 100, downloaded: 50, reuse: false, remove: false},
    {path: 'b.gguf', target: 'D:/Models/b.gguf', size: 200, downloaded: 0, reuse: false, remove: false},
  ],
}
const old: DownloadTask = {taskId:'old', repoId:job.repoId, source:job.source, revision:job.revision,remotePath:'a.gguf',fileName:'a.gguf',savePath:'d:\\Models\\a.gguf',tempPath:'',totalSize:100,downloaded:100,status:'completed',speed:0,retries:0,addedAt:1}

test('updating files replace old completed rows and share queue counts and speed', () => {
  const queue = downloadQueue([old], [job])
  assert.equal(queue.length, 2)
  assert.deepEqual(queue.map(t => t.status), ['active', 'queued'])
  assert.deepEqual(queue.map(t => t.downloaded), [50, 0])
  assert.equal(queue.reduce((sum,t) => sum+t.speed, 0), 10)
  assert.equal(queue[0].modelUpdate?.id, job.id)
})
test('verified staged files wait for replacement and do not appear completed early', () => {
  const queue = downloadQueue([old], [{...job,currentFile:'b.gguf',files:[{...job.files[0],downloaded:100,stagedSha256:'hash'},job.files[1]]}])
  assert.deepEqual(queue.map(t => t.status), ['queued','active'])
  assert.deepEqual(queue.map(t => t.speed), [0,10])
  assert.match(queue[0].modelUpdate!.label, /等待整批替换/)
})
test('pause and errors clear speed; completion uses committed records without duplicates', () => {
  for (const phase of ['paused','blocked','verifying'] as const) {
    assert.equal(downloadQueue([old],[{...job,phase}]).reduce((n,t)=>n+t.speed,0),0)
  }
  assert.deepEqual(downloadQueue([old],[{...job,phase:'completed'}]),[old])
  assert.equal(downloadQueue([old],[{...job,phase:'cancelled'}]).length,3)
})
test('legacy aggregate progress is distributed once across replacement files', () => {
  const queue = downloadQueue([], [{...job,downloaded:150,files:job.files.map(f=>({...f,downloaded:undefined}))}])
  assert.deepEqual(queue.map(t=>t.downloaded),[100,50])
})

test('repository cards show only ongoing or actionable updates for the selected source, repo and ref', () => {
  const phases: ModelUpdate['phase'][] = ['queued', 'downloading', 'verifying', 'applying', 'cleaning', 'paused', 'blocked', 'failed']
  const current = phases.map(phase => ({ ...job, phase }))
  const jobs: ModelUpdate[] = [...current, { ...job, phase: 'planned' }, { ...job, phase: 'cancelled' },
    { ...job, phase: 'completed' }, { ...job, source: 'modelscope' }, { ...job, revision: 'release' },
    { ...job, repoId: 'another/model' }]
  assert.deepEqual(repositoryUpdateCards(jobs, job), current)
  assert.deepEqual(repositoryUpdateCards(jobs, { ...job, repoId: 'new/model' }), [])
})
