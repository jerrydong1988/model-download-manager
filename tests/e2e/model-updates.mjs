import assert from 'node:assert/strict'
import { connect } from './cdp.mjs'
const client = await connect(19325)
try {
  await client.startCapture()
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  for (const cross of [false, true]) {
    await client.navigate(`http://127.0.0.1:4173/?mock=1&modelUpdates=1&modelCross=${cross ? 1 : 0}#/browse`)
    const repo = 'document.querySelector(\'button[aria-label="打开仓库 Qwen/Qwen2.5-7B-Instruct"]\')'
    await client.waitFor(`!!${repo}`)
    await client.evaluate(`${repo}.click()`)
    const action = cross ? 'document.querySelector(\'button[aria-label^="替换来源 "]\')' : 'document.querySelector(\'button[aria-label^="更新 "], button[aria-label^="替换 "]\')'
    await client.waitFor(`!!${action}`)
    await client.evaluate(`${action}.click()`)
    await client.waitFor('!!document.querySelector("[role=dialog]")')
    if (cross) assert.ok((await client.evaluate('document.querySelector("[role=dialog]").innerText')).includes('按原来源 ModelScope 检查'))
    await client.evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.innerText.trim() === '检查更新方案').click()")
    await client.waitFor('document.querySelector("[role=dialog]")?.innerText.includes("需要暂存")')
    if (cross) assert.ok((await client.evaluate('document.querySelector("[role=dialog]").innerText')).includes('ModelScope → HuggingFace'))
    await client.evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.innerText.trim() === '下载并替换').click()")
    await client.waitFor('document.querySelector("[aria-label=模型权重更新]")?.innerText.includes("更新完成")')
    const calls = await client.evaluate('window.__MDM_MOCK_CALLS__')
    assert.equal(calls.filter(c => c.command === 'model_update_action' && c.args.action === 'start').length, 1)
    assert.equal(calls.filter(c => c.command === 'start_downloads').length, 0)
    console.log(`Passed: ${cross ? 'cross-source replacement' : 'same-source update'} completes through the repository UI`)
  }
  await client.navigate('http://127.0.0.1:4173/?mock=1&modelUpdates=1&holdModelUpdate=1#/browse')
  const click = async (label, scope = 'document') => client.evaluate(`[...${scope}.querySelectorAll('button')].find(b => b.innerText.trim() === ${JSON.stringify(label)})?.click()`)
  await client.waitFor('!!document.querySelector(\'button[aria-label="打开仓库 Qwen/Qwen2.5-7B-Instruct"]\')')
  await client.evaluate('document.querySelector(\'button[aria-label="打开仓库 Qwen/Qwen2.5-7B-Instruct"]\').click()')
  await client.waitFor("[...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='更新已下载文件')")
  await click('更新已下载文件')
  await client.waitFor('!!document.querySelector("[role=dialog]")')
  await click('检查更新方案', 'document.querySelector("[role=dialog]")')
  await client.waitFor('document.querySelector("[role=dialog]")?.innerText.includes("需要暂存")')
  await click('下载并替换', 'document.querySelector("[role=dialog]")')
  await client.evaluate('document.querySelector(\'nav button[aria-label="下载队列"]\').click()')
  const page = 'document.querySelector(\'[data-page="downloads"]\')'
  await client.waitFor(`${page}?.querySelectorAll('[data-model-update]').length >= 2`)
  for (const mode of ['列表', '状态', '仓库']) {
    await click(mode, `${page}.querySelector('[aria-label="任务分组方式"]')`)
    await client.waitFor(`${page}.querySelectorAll('[data-model-update]').length >= 2`)
    assert.ok((await client.evaluate(`${page}.querySelector('[data-model-update]').innerText`)).includes('8.00 MB/s'))
    assert.ok((await client.evaluate(`${page}.querySelector('[data-model-update]').innerText`)).includes('剩余'))
    const summary = await client.evaluate(`${page}.querySelector('.summary-strip').innerText`)
    assert.ok(!summary.includes('0 B/s'), 'summary must include update transfer speed')
  }
  await client.evaluate(`${page}.querySelector('[aria-label^="暂停整批更新"]').click()`)
  await client.waitFor(`${page}.querySelector('[data-model-update]')?.innerText.includes('更新已暂停')`)
  assert.ok(!(await client.evaluate(`${page}.querySelector('[data-model-update]').innerText`)).includes('8.00 MB/s'))
  await client.evaluate(`${page}.querySelector('[aria-label^="继续整批更新"]').click()`)
  await client.waitFor(`${page}.querySelector('[data-model-update]')?.innerText.includes('8.00 MB/s')`)
  const calls = await client.evaluate('window.__MDM_MOCK_CALLS__')
  assert.equal(calls.filter(c=>c.command==='model_update_action' && c.args.action==='pause').length,1)
  assert.equal(calls.filter(c=>c.command==='pause_download' && c.args.taskId.startsWith('model-update:')).length,0)
  console.log('Passed: update files, speed, ETA and batch controls are integrated into every queue view')
} finally { await client.close() }
