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
} finally { await client.close() }
