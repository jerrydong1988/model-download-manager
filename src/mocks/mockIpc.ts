import type { ModelUpdate } from '../lib/modelUpdates'
import type { Source } from '../types'
/**
 * 浏览器 mock 桥：仅用于 ?mock=1 / VITE_MOCK=1 视觉与交互验证。
 * 模拟 IPC 延迟、24 个命令、8 个事件与非确定性进度推送；不参与 Tauri 生产构建路径。
 */

import type {
  AppEventHandlers,
  AppSnapshot,
  CancelDownloadArgs,
  DeleteLocalFileArgs,
  DownloadTask,
  GetRepoDetailArgs,
  ListRevisionsArgs,
  LocalFile,
  LocalRepoMatch,
  OpenPathArgs,
  RemoveTasksArgs,
  RepoSearchPage,
  RepoFile,
  RevisionList,
  SaveSettingsArgs,
  SearchReposArgs,
  Settings,
  StartDownloadsArgs,
  TaskIdArgs,
  TestConnectionArgs,
  UpdateInfo,
} from '../types'
import { defaultRevisionFor } from '../lib/format'
import { downloadFinalPath, downloadPathKey } from '../lib/downloadPaths'
import {
  classifyRepoPath,
  createMockLibrary,
  createMockSettings,
  createMockTasks,
  createMultiRootLibrary,
  createStressLibrary,
  createStressTasks,
  getMockRepoDetail,
  getMockRevisions,
  MOCK_APP_VERSION,
  MOCK_DATA_DIR,
  MOCK_DEFAULT_DOWNLOAD_DIR,
  MOCK_HF_ENDPOINT,
  MOCK_LIBRARY_ROOT_2,
  MOCK_LIBRARY_ROOT_3,
  MOCK_MS_ENDPOINT,
  MOCK_REPOS,
  MOCK_UPDATE_NOTES,
  MOCK_UPDATE_VERSION,
} from './fixtures'

const MB = 1024 * 1024
const TICK_MS = 650
const TERMINAL = new Set<DownloadTask['status']>(['completed', 'error', 'cancelled'])

/** 验收辅助：记录最近 mock 调用（供 Edge/CDP 断言 payload，如 revision / 设置字段）。 */
export interface MockCallRecord {
  command: string
  args?: Record<string, unknown>
  at: number
}

declare global {
  interface Window {
    __MDM_MOCK_CALLS__?: MockCallRecord[]
  }
}

function recordMockCall(
  command: string,
  args?: Record<string, unknown>,
): void {
  if (typeof window === 'undefined') return
  const log = (window.__MDM_MOCK_CALLS__ ??= [])
  log.push({ command, args: args ? clone(args) : undefined, at: Date.now() })
  if (log.length > 120) log.splice(0, log.length - 120)
}

export interface MockBridge {
  invoke<Result>(command: string, args?: Record<string, unknown>): Promise<Result>
  subscribe(handlers: AppEventHandlers): Promise<() => void>
  pickDirectory(currentPath?: string): Promise<string | null>
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function normalizeSettings(input: Settings): Settings {
  const cleanEndpoint = (value: string, fallback: string): string => {
    const trimmed = (value ?? '').trim().replace(/\/+$/, '')
    return trimmed || fallback
  }
  const concurrency = Math.min(8, Math.max(1, Math.round(input.concurrency || 3)))
  const maxRetries = Math.min(10, Math.max(0, Math.round(input.maxRetries ?? 3)))
  const theme: Settings['theme'] =
    input.theme === 'light' || input.theme === 'dark' || input.theme === 'system'
      ? input.theme
      : 'system'
  const connectionsPerFile = Math.min(
    8,
    Math.max(1, Math.round(input.connectionsPerFile ?? 4)),
  )
  // 契约：libraryRoots 允许 0..=8，去重并规范化（去除尾部斜杠、忽略大小写重复、排除 downloadDir）。
  const downloadDir =
    (input.downloadDir ?? '').trim().replace(/[\\/]+$/, '') || MOCK_DEFAULT_DOWNLOAD_DIR
  const seenRoots = new Set<string>([downloadDir.toLowerCase()])
  const libraryRoots: string[] = []
  for (const raw of Array.isArray(input.libraryRoots) ? input.libraryRoots : []) {
    if (typeof raw !== 'string') continue
    const root = raw.trim().replace(/[\\/]+$/, '')
    if (!root) continue
    const key = root.toLowerCase()
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    libraryRoots.push(root)
    if (libraryRoots.length >= 8) break
  }
  return {
    downloadDir,
    hfToken: (input.hfToken ?? '').trim(),
    msToken: (input.msToken ?? '').trim(),
    hfEndpoint: cleanEndpoint(input.hfEndpoint, MOCK_HF_ENDPOINT),
    msEndpoint: cleanEndpoint(input.msEndpoint, MOCK_MS_ENDPOINT),
    proxy: (input.proxy ?? '').trim(),
    concurrency,
    bandwidthLimit: Math.max(0, Math.round(input.bandwidthLimit ?? 0)),
    maxRetries,
    autoResume: Boolean(input.autoResume),
    theme,
    closeToTray: Boolean(input.closeToTray),
    notificationsEnabled: Boolean(input.notificationsEnabled),
    connectionsPerFile,
    libraryRoots,
    autoCheckUpdates: input.autoCheckUpdates ?? true,
    updateEndpoint:
      typeof input.updateEndpoint === 'string' ? input.updateEndpoint.trim() : '',
  }
}

export function createMockBridge(): MockBridge {
  const params = (() => {
    try {
      return new URLSearchParams(window.location.search)
    } catch {
      return new URLSearchParams()
    }
  })()
  // ?mock=1&empty=1 用于验证空状态（本地库为空、搜索无结果）。
  const emptyFixture = params.get('empty') === '1'
  // ?mock=1&fast=1 让进行中的下载在数秒内完成，用于验证完成 Toast / 状态栏播报。
  const fastFixture = params.get('fast') === '1'
  // ?mock=1&multiroot=1 模拟多扫描根：settings.libraryRoots 预置 2 个附加根 + 对应文件。
  const multiRootFixture = params.get('multiroot') === '1'
  // ?mock=1&refsFail=1 模拟 list_revisions 失败（验证「分支/标签加载失败仍可自定义」降级）。
  const revisionsFailFixture = params.get('refsFail') === '1'
  // ?mock=1&legacy=1 模拟旧版后端/旧数据：snapshot 任务缺 revision、settings 缺 v0.2 字段、
  // 库文件缺 rootDir（验证前端默认值与兼容显示，不崩溃）。
  const legacyFixture = params.get('legacy') === '1'
  // ?mock=1&update=1 v0.5.0 在线升级验收：模拟发现新版本（订阅后 ~4.5s 自动推送，
  // 同后端启动自动检查节奏；也可手动触发 mock:update-available）。
  const updateFixture = params.get('update') === '1'
  let modelJobs: ModelUpdate[] = []
  const libraryOrigins = new Map<string, import('../lib/libraryUpdates').Origin>()
  const digestNames = ['MTP/mtp-Qwen3.8-Flash-Next-shared-Q4_K_M.gguf', 'changed.gguf', 'masked.gguf']
  const fixtureShards = [1, 2, 3].map(i => `UD-IQ4_XS/model-0000${i}-of-00003.gguf`)

  const mockUpdateInfo = (): UpdateInfo => ({
    version: MOCK_UPDATE_VERSION,
    notes: MOCK_UPDATE_NOTES,
  })

  let settings: Settings = createMockSettings()
  if (multiRootFixture) {
    settings = {
      ...settings,
      libraryRoots: [MOCK_LIBRARY_ROOT_2, MOCK_LIBRARY_ROOT_3],
    }
  }
  let tasks: DownloadTask[] = createMockTasks(settings)
  let library: LocalFile[] = multiRootFixture
    ? [...createMockLibrary(settings), ...createMultiRootLibrary(settings)]
    : createMockLibrary(settings)
  if (params.has('verifyDigests')) {
    library = digestNames.map(remotePath => ({
      name: remotePath.split('/').pop()!, rootDir: settings.downloadDir,
      path: settings.downloadDir + '/org/digest/' + remotePath,
      size: 4, modifiedAt: Date.now(), kind: 'weight',
    }))
  }

  // ?mock=1&biglibrary=1 追加 500+ 文件压力数据，用于验证窗口化渲染。
  if (params.get('biglibrary') === '1') {
    library = [...library, ...createStressLibrary(settings)]
  }
  // ?mock=1&bigtasks=1 追加 320 条已完成任务，用于验证下载列表渲染上限。
  if (params.get('bigtasks') === '1') {
    tasks = [...tasks, ...createStressTasks(settings)]
  }

  let handlers: AppEventHandlers | null = null
  let timer: number | null = null
  let lastTick = Date.now()
  let directoryCalls = 0

  const speedSeeds = new Map<string, number>()
  for (const task of tasks) {
    speedSeeds.set(task.taskId, task.speed || Math.round(18 * MB + Math.random() * 30 * MB))
  }

  /* ------------------------------ 事件发送 ------------------------------ */

  function emitTask(task: DownloadTask): void {
    handlers?.onTaskUpdated(clone(task))
  }

  function emitProgress(task: DownloadTask): void {
    handlers?.onProgress({
      taskId: task.taskId,
      downloaded: task.downloaded,
      totalSize: task.totalSize,
      speed: task.speed,
    })
  }

  function emitRemoved(taskIds: string[]): void {
    if (taskIds.length > 0) handlers?.onTasksRemoved([...taskIds])
  }

  function emitSettings(): void {
    handlers?.onSettingsUpdated(clone(settings))
  }

  /* ------------------------------ 调度模拟 ------------------------------ */

  function appendLibraryEntry(task: DownloadTask): void {
    if (library.some((file) => file.path === task.savePath)) return
    const rootDir = settings.downloadDir.replace(/[\\/]+$/, '')
    const entry: LocalFile = {
      path: task.savePath,
      name: task.fileName,
      size: task.totalSize > 0 ? task.totalSize : task.downloaded,
      modifiedAt: Date.now(),
      source: task.source,
      repoId: task.repoId,
      kind: classifyRepoPath(task.savePath),
      rootDir,
    }
    library = [entry, ...library]
  }

  function completeTask(task: DownloadTask): void {
    task.status = 'completed'
    if (task.totalSize > 0) task.downloaded = task.totalSize
    task.speed = 0
    task.error = undefined
    task.completedAt = Date.now()
    emitProgress(task)
    emitTask(task)
    appendLibraryEntry(task)
  }

  function pickSpeed(task: DownloadTask): number {
    const seeded = speedSeeds.get(task.taskId)
    if (seeded) return seeded
    const next = Math.round((16 + Math.random() * 34) * MB)
    speedSeeds.set(task.taskId, next)
    return next
  }

  function pumpQueue(): void {
    if (!handlers) return
    const activeCount = tasks.filter(
      (task) => task.status === 'active' || task.status === 'pausing',
    ).length
    let slots = Math.max(0, settings.concurrency - activeCount)
    if (slots === 0) return
    const queued = tasks
      .filter((task) => task.status === 'queued')
      .sort((a, b) => a.addedAt - b.addedAt)
    for (const task of queued) {
      if (slots <= 0) break
      slots -= 1
      task.status = 'active'
      task.speed = pickSpeed(task)
      emitTask(task)
    }
  }

  function tick(): void {
    if (!handlers) return
    const now = Date.now()
    const seconds = Math.min(2, Math.max(0.2, (now - lastTick) / 1000))
    lastTick = now
    for (const task of tasks) {
      if (task.status !== 'active') continue
      const base = pickSpeed(task)
      task.speed = Math.round(base * (0.82 + Math.random() * 0.36))
      if (task.totalSize > 0) {
        // fast 模式（?fast=1）按比例推进，使任务在数次 tick 内完成，便于 UI 验收。
        const step = fastFixture
          ? Math.max(Math.round(task.totalSize * 0.34), Math.round(task.speed * seconds))
          : Math.round(task.speed * seconds)
        task.downloaded = Math.min(task.totalSize, task.downloaded + step)
        if (task.downloaded >= task.totalSize) {
          completeTask(task)
          continue
        }
      } else {
        task.downloaded += Math.round(task.speed * seconds)
      }
      emitProgress(task)
    }
    pumpQueue()
  }

  function ensureTimer(): void {
    if (timer != null) return
    lastTick = Date.now()
    timer = window.setInterval(tick, TICK_MS)
  }

  function stopTimer(): void {
    if (timer == null) return
    window.clearInterval(timer)
    timer = null
  }

  function schedulePause(task: DownloadTask): void {
    if (task.status !== 'active' && task.status !== 'pausing') return
    task.status = 'pausing'
    task.speed = 0
    emitTask(task)
    window.setTimeout(() => {
      if (task.status === 'pausing') {
        task.status = 'paused'
        emitTask(task)
      }
    }, 480)
  }

  function findTask(taskId: string): DownloadTask {
    const task = tasks.find((item) => item.taskId === taskId)
    if (!task) throw new Error('任务不存在或已被移除，请刷新后重试。')
    return task
  }

  /* ------------------------------- 命令实现 ----------------------------- */

  async function invoke<Result>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<Result> {
    recordMockCall(command, args)
    await delay(110 + Math.random() * 180)
    const result = (value: unknown): Result => value as Result

    switch (command) {
      case 'get_snapshot': {
        const snapshot: AppSnapshot = {
          tasks: clone(tasks),
          settings: clone(settings),
          appVersion: MOCK_APP_VERSION,
          dataDir: MOCK_DATA_DIR,
          defaultDownloadDir: MOCK_DEFAULT_DOWNLOAD_DIR,
        }
        if (legacyFixture) {
          // 模拟旧后端：任务缺 revision；settings 缺 v0.2 新字段（前端应回退默认值）。
          snapshot.tasks = snapshot.tasks.map((task) => {
            const legacyTask = { ...task } as Partial<DownloadTask>
            delete legacyTask.revision
            return legacyTask as DownloadTask
          })
          const legacySettings = { ...snapshot.settings } as Partial<Settings>
          delete legacySettings.connectionsPerFile
          delete legacySettings.libraryRoots
          // v0.5.0 兼容：旧 settings.json 也缺更新字段。
          delete legacySettings.autoCheckUpdates
          delete legacySettings.updateEndpoint
          snapshot.settings = legacySettings as Settings
        }
        return result(snapshot)
      }

      case 'search_repos': {
        if (emptyFixture) {
          return result({ items: [], hasMore: false } satisfies RepoSearchPage)
        }
        const { source, query, page = 1, limit = 20 } =
          args as unknown as SearchReposArgs
        const keyword = (query ?? '').trim().toLowerCase()
        const matched = MOCK_REPOS.filter((repo) => {
          if (repo.source !== source) return false
          if (!keyword) return true
          return (
            repo.id.toLowerCase().includes(keyword) ||
            repo.tags.some((tag) => tag.toLowerCase().includes(keyword)) ||
            (repo.pipelineTag ?? '').toLowerCase().includes(keyword)
          )
        }).sort((a, b) => b.downloads - a.downloads)
        const pageSize = Math.max(1, Math.min(50, Math.round(limit) || 20))
        const safePage = Math.max(1, Math.round(page) || 1)
        const start = (safePage - 1) * pageSize
        const items = matched.slice(start, start + pageSize)
        const hasMore = start + pageSize < matched.length
        const response: RepoSearchPage = {
          items: clone(items),
          hasMore,
          nextCursor:
            source === 'huggingface' && hasMore ? String(safePage + 1) : undefined,
        }
        return result(response)
      }

      case 'get_repo_detail': {
        const { source, repoId, revision } = args as unknown as GetRepoDetailArgs
        if (params.has('verifyDigests') && repoId === 'org/digest') {
          const files = digestNames.map((path, i) => ({
            path, name: path.split('/').pop(), kind: 'weight', size: 4,
            sha256: i === 2 ? null : 'a'.repeat(64),
          }))
          return result({ source, id: repoId, revision, files })
        }
        if (params.has('bulkOrigins') && ['org/demo','org/solo'].includes(repoId)) {
          if(repoId==='org/solo' && source==='modelscope')throw Error('HTTP 404')
          const files=(repoId==='org/demo'?['a.gguf','MTP/mmproj.gguf','older.gguf']:['solo.gguf']).map(path=>({
            path,name:path.split('/').pop(),kind:'weight',size:4,sha256:'a'.repeat(64),
          }))
          return result({...getMockRepoDetail('huggingface','Qwen/Qwen2.5-7B-Instruct','main'),source,id:repoId,revision,files})
        }
        return result(clone(getMockRepoDetail(source, repoId, revision)))
      }

      case 'library_update_inventory': {
        if (params.has('verifyDigests')) {
          if (!libraryOrigins.size) for (const remotePath of digestNames) {
            const path = settings.downloadDir + '/org/digest/' + remotePath
            libraryOrigins.set(path, { path, repoId: 'org/digest', source: 'huggingface', revision: 'weights-v2',
              remotePath, localSha: null, baselineSha: null, baselineSize: 4 })
          }
          return result([...libraryOrigins.values()].map(origin => ({
            path: origin.path, origin, size: 4, rootDir: settings.downloadDir, busy: false, localSha: origin.localSha,
          })))
        }
        if(params.get('checkLibrary') === '1' && !libraryOrigins.size) {
          const id='Qwen/Qwen2.5-7B-Instruct'; const listed=getMockRepoDetail('huggingface',id,'main').files.filter(f=>f.kind==='weight').slice(0,2)
          for(const f of listed){const path=settings.downloadDir+'/'+id+'/'+f.path;libraryOrigins.set(path,{path,source:'huggingface',repoId:id,revision:'main',remotePath:f.path,baselineSha:'old',baselineSize:1,localSha:'old'})}
        }
        const tracked=[...libraryOrigins.values()].map(origin=>({path:origin.path,rootDir:settings.downloadDir,size:1,busy:false,localSha:'old',origin}))
        if(params.has('bulkOrigins')) {
          const paths=['org/demo/a.gguf','org/demo/MTP/mmproj.gguf','org/demo/older.gguf','org/solo/solo.gguf'].map(p=>settings.downloadDir+'/'+p)
          return result([...tracked,...paths.filter(path=>!libraryOrigins.has(path)).map(path=>({path,rootDir:settings.downloadDir,busy:false,localSha:null,origin:null,size:path.endsWith('older.gguf')?3:4}))])
        }
        if (params.has('bindSubdir')) {
          const demo = ['loose.gguf', ...fixtureShards].map(p => settings.downloadDir+'/Qwen/Qwen2.5-7B-Instruct/'+p)
          return result([...tracked,...demo.filter(p=>!libraryOrigins.has(p)).map(path=>({path,size:1,rootDir:settings.downloadDir,busy:false,localSha:null,origin:null}))])
        }
        return result([...tracked,...library.filter(f=>f.kind==='weight' && !libraryOrigins.has(f.path)).map(f=>({path:f.path,size:f.size,rootDir:f.rootDir,busy:false,localSha:null,origin:null}))])
      }
      case 'verify_library_digests': {
        return result((args?.paths as string[]).map(path => {
          const origin = libraryOrigins.get(path)!
          const status = path.endsWith('masked.gguf') ? 'unavailable' : path.endsWith('changed.gguf') ? 'different' : 'matched'
          const remoteSha = status === 'unavailable' ? null : 'a'.repeat(64)
          origin.localSha = status === 'matched' ? remoteSha : 'b'.repeat(64)
          if (status === 'matched') origin.baselineSha = remoteSha
          origin.lastDigestCheck = { status, remoteSha, remoteSize: 4 }
          return { path, status }
        }))
      }
      case 'bind_library_source': {
        const {path,source,revision,repoId,remotePath}=args as {path:string;source:Source;revision:string;repoId:string;remotePath:string}
        const files = getMockRepoDetail(source,repoId,revision).files.filter(f => ['weight','mmproj','imatrix'].includes(f.kind))
        const paths = params.has('bindSubdir') ? ['MTP/model.gguf', 'other/model.gguf', 'MTP/shared.gguf', ...fixtureShards] : files.map(f => f.path)
        const requested = remotePath.trim().replace(/\\/g, '/')
        const qualified = Boolean(args?.exactPath) || requested.includes('/')
        const matches = paths.filter(p => p.split('/').pop() === requested.split('/').pop())
        const requestedLocals = args?.shardPaths as string[] | undefined
        if (params.has('regroup') && requestedLocals?.length === 3 && requested.includes('of-00003.gguf')) {
          const updated=[1,2,3,4].map(i=>`UD-IQ4_XS/model-0000${i}-of-00004.gguf`)
          if(JSON.stringify(updated)!==JSON.stringify(args?.approvedPaths))return result({status:'preview',paths:updated,regrouped:true})
          requestedLocals.forEach((f,i)=>libraryOrigins.set(f,{path:f,source,revision,repoId,remotePath:fixtureShards[i],baselineSha:null,baselineSize:null,localSha:'local'}))
          return result({status:'bound'})
        }
        const chosen = qualified ? paths.find(p => p === requested) : matches.length === 1 ? matches[0] : undefined
        if (!chosen) return result({status:'choose',message:'请选择仓库内的完整路径。',paths:matches.length ? matches : paths})
        const local = (args?.shardPaths as string[] | undefined) ?? [path]
        const resolved = local.length > 1 ? local.map(f => chosen.replace(/-\d+-of-\d+(?=\.)/, f.match(/-\d+-of-\d+(?=\.)/)![0])) : [chosen]
        if (local.length>1 && JSON.stringify(resolved)!==JSON.stringify(args?.approvedPaths)) return result({status:'preview', paths:resolved})
        local.forEach((f,i)=>libraryOrigins.set(f,{path:f,source,revision,repoId,remotePath:resolved[i],baselineSha:null,baselineSize:null,localSha:'local'}))
        return result({status:'bound'})
      }
      case 'bind_reviewed_origins': {
        const {source,repoId,groups}=args as {source:Source;repoId:string;groups:import('../lib/bulkOrigins').ReviewGroup[]}
        return result(groups.map(g=>{
          for(const f of g.files)libraryOrigins.set(f.path,{path:f.path,source,repoId,revision:source==='huggingface'?'main':'master',remotePath:f.remotePath,baselineSha:f.remoteSha,baselineSize:f.remoteSize,localSha:f.remoteSha})
          return {paths:g.files.map(f=>f.path),error:null}
        }))
      }
      case 'list_model_updates': return result(clone(modelJobs))
      case 'prepare_model_update': {
        const { source, repoId, revision, paths, saveDir } = args as { source: Source; repoId: string; revision: string; paths: string[]; saveDir: string }
        const detail = getMockRepoDetail(source, repoId, revision)
        const files = detail.files.filter(f => paths.includes(f.path)).map(f => ({ ...f, target: `${saveDir}/${repoId}/${f.path}`, oldSource: (params.get('modelCross') === '1' ? 'modelscope' : 'huggingface') as Source, oldSha256: 'old', sha256: 'new', remove: false, reuse: false }))
        const job: ModelUpdate = { id: 'model-update-fixture-'+(modelJobs.length+1), source, repoId, revision: revision || 'main', files, phase: 'planned', total: files.reduce((sum, f) => sum + f.size, 0), downloaded: 0, currentFile: '' }
        modelJobs = [...modelJobs.filter(j=>!['completed','cancelled'].includes(j.phase)),job]
        return result(clone(job))
      }
      case 'model_update_action': {
        const job = modelJobs.find(j=>j.id===args?.id)
        if (!job) throw new Error('更新任务不存在')
        if (args?.action === 'dismiss') modelJobs = modelJobs.filter(j=>j.id!==job.id)
        else if (args?.action === 'cancel') { job.phase = 'cancelled'; job.speed = 0 }
        else if (args?.action === 'pause') { job.phase = 'paused'; job.speed = 0 }
        else {
          job.phase = 'downloading'; job.speed = 8 * MB; job.currentFile = job.files[0]?.path ?? ''
          if (job.files[0]) { job.files[0].downloaded = Math.round(job.files[0].size / 4); job.downloaded = job.files[0].downloaded }
          if (params.get('holdModelUpdate') !== '1') window.setTimeout(() => { if (job.phase === 'downloading') { job.downloaded = job.total; job.speed = 0; job.phase = 'completed' } }, 4000)
        }
        return result(undefined)
      }
      case 'inspect_repo_files': {
        const { source, repoId, revision, saveDir, files } = args as unknown as GetRepoDetailArgs & { saveDir: string; files: RepoFile[] }
        if (params.get('modelUpdates') === '1') return result(files.filter(f => f.kind === 'weight').map(f => ({ path: f.path, status: 'different', source: params.get('modelCross') === '1' ? 'modelscope' : 'huggingface', revision: params.get('modelCross') === '1' ? 'master' : 'main' })))
        const matches: LocalRepoMatch[] = []
        for (const file of files) {
          const target = downloadPathKey(downloadFinalPath(saveDir, source, repoId, revision || defaultRevisionFor(source), file.path))
          const owner = tasks.find(task => downloadPathKey(task.savePath) === target)
          const diskFile = library.find(item => downloadPathKey(item.path) === target)
          let status: LocalRepoMatch['status']
          if (owner && owner.status !== 'completed') {
            if (owner.source === source && owner.remotePath === file.path) continue
            status = 'occupied'
          } else if (!diskFile) {
            if (!owner) continue
            status = 'missing'
          } else if (file.size > 0 && diskFile.size !== file.size) {
            status = 'different'
          } else if (file.sha256 && owner?.verifyStatus === 'verified' && owner.sha256) {
            status = file.sha256 === owner.sha256 ? 'verified' : 'different'
          } else {
            status = 'present'
          }
          matches.push({ path: file.path, status, source: owner?.source ?? null })
        }
        return result(matches)
      }

      case 'list_revisions': {
        const { source, repoId } = args as unknown as ListRevisionsArgs
        if (revisionsFailFixture) {
          throw new Error('无法获取分支/标签：HTTP 500（mock 故障注入）')
        }
        const revisions: RevisionList = getMockRevisions(source, repoId)
        return result(clone(revisions))
      }

      case 'start_downloads': {
        const { requests } = args as unknown as StartDownloadsArgs
        const created: DownloadTask[] = []
        const now = Date.now()
        for (const request of requests ?? []) {
          const savePath = downloadFinalPath(request.saveDir, request.source, request.repoId,
            request.revision?.trim() || defaultRevisionFor(request.source), request.remotePath)
          const duplicated = tasks.some(
            (task) =>
              task.source === request.source &&
              task.repoId === request.repoId &&
              task.remotePath === request.remotePath &&
              task.savePath === savePath,
          )
          if (duplicated) continue
          const task: DownloadTask = {
            taskId: `mock-new-${now.toString(36)}-${created.length}-${Math.random()
              .toString(36)
              .slice(2, 6)}`,
            source: request.source,
            repoId: request.repoId,
            remotePath: request.remotePath,
            fileName: request.remotePath.split('/').pop() ?? request.remotePath,
            savePath,
            tempPath: `${savePath}.part`,
            totalSize: request.size,
            downloaded: 0,
            status: 'queued',
            speed: 0,
            retries: 0,
            revision: request.revision?.trim() || defaultRevisionFor(request.source),
            addedAt: now + created.length,
            sha256: request.sha256,
            verifyStatus: request.sha256 ? 'pending' : 'unavailable',
          }
          tasks.push(task)
          created.push(task)
        }
        if (created.length > 0) {
          window.setTimeout(() => {
            for (const task of created) emitTask(task)
            pumpQueue()
          }, 120)
        }
        return result(clone(created))
      }

      case 'pause_download': {
        const { taskId } = args as unknown as TaskIdArgs
        const task = findTask(taskId)
        if (terminalTask(task)) throw new Error('该任务已结束，无法暂停。')
        if (task.status === 'queued') {
          task.status = 'paused'
          emitTask(task)
        } else {
          schedulePause(task)
        }
        return result(undefined)
      }

      case 'resume_download': {
        const { taskId } = args as unknown as TaskIdArgs
        const task = findTask(taskId)
        if (task.status === 'completed' || task.status === 'active') {
          throw new Error('该任务当前状态无需继续。')
        }
        task.status = 'queued'
        task.error = undefined
        task.speed = 0
        emitTask(task)
        return result(undefined)
      }

      case 'pause_all': {
        for (const task of tasks) {
          if (task.status === 'queued') {
            task.status = 'paused'
            emitTask(task)
          } else if (task.status === 'active' || task.status === 'pausing') {
            schedulePause(task)
          }
        }
        return result(undefined)
      }

      case 'resume_all': {
        for (const task of tasks) {
          if (
            task.status === 'paused' ||
            task.status === 'error' ||
            task.status === 'cancelled'
          ) {
            task.status = 'queued'
            task.error = undefined
            task.speed = 0
            emitTask(task)
          }
        }
        return result(undefined)
      }

      case 'cancel_download': {
        const { taskId, deletePartial } = args as unknown as CancelDownloadArgs
        const task = findTask(taskId)
        if (terminalTask(task)) throw new Error('该任务已结束，无法取消。')
        task.status = 'cancelled'
        task.speed = 0
        task.downloaded = deletePartial ? 0 : task.downloaded
        emitTask(task)
        return result(undefined)
      }

      case 'retry_download': {
        const { taskId } = args as unknown as TaskIdArgs
        const task = findTask(taskId)
        if (task.status !== 'error') throw new Error('只有失败的任务可以重试。')
        task.status = 'queued'
        task.error = undefined
        task.speed = 0
        emitTask(task)
        return result(undefined)
      }

      case 'remove_tasks': {
        const { taskIds } = args as unknown as RemoveTasksArgs
        const removable = new Set(
          tasks
            .filter((task) => taskIds?.includes(task.taskId) && terminalTask(task))
            .map((task) => task.taskId),
        )
        tasks = tasks.filter((task) => !removable.has(task.taskId))
        emitRemoved([...removable])
        return result(undefined)
      }

      case 'clear_finished': {
        const removed = tasks.filter(terminalTask).map((task) => task.taskId)
        tasks = tasks.filter((task) => !terminalTask(task))
        emitRemoved(removed)
        return result(undefined)
      }

      case 'get_settings':
        return result(clone(settings))

      case 'save_settings': {
        const { settings: incoming } = args as unknown as SaveSettingsArgs
        settings = normalizeSettings(incoming)
        emitSettings()
        return result(clone(settings))
      }

      case 'list_partials': {
        if (emptyFixture || library.length === 0) return result([])
        const sample = library[0]
        return result([
          {
            ...clone(sample),
            path: `${sample.path}.part`,
            name: `${sample.name}.part`,
            size: 4096,
            kind: 'other' as const,
          },
        ])
      }

      case 'scan_library': {
        if (emptyFixture) return result([])
        const sorted = [...library].sort((a, b) => b.modifiedAt - a.modifiedAt)
        const payload = legacyFixture
          ? sorted.map((file) => {
              const legacyFile = { ...file } as Partial<LocalFile>
              delete legacyFile.rootDir
              return legacyFile as LocalFile
            })
          : sorted
        return result(clone(payload))
      }

      case 'reveal_download': {
        const { taskId } = args as unknown as { taskId: string }
        if (!tasks.some(task => task.taskId === taskId)) throw new Error('下载任务不存在')
        return result(undefined)
      }
      case 'open_path': {
        const { path } = args as unknown as OpenPathArgs
        if (!path) throw new Error('路径为空，无法打开。')
        return result(undefined)
      }

      case 'delete_local_file': {
        const { path, removeTask } = args as unknown as DeleteLocalFileArgs
        const before = library.length
        library = library.filter((file) => file.path !== path)
        if (library.length === before) {
          throw new Error('文件不存在或已被删除，请刷新后重试。')
        }
        if (removeTask) {
          const removed = tasks
            .filter((task) => task.savePath === path)
            .map((task) => task.taskId)
          if (removed.length > 0) {
            tasks = tasks.filter((task) => !removed.includes(task.taskId))
            emitRemoved(removed)
          }
        }
        return result(undefined)
      }

      case 'test_connection': {
        const { source } = args as unknown as TestConnectionArgs
        await delay(600)
        if (source === 'huggingface') {
          if (!/^https?:\/\//.test(settings.hfEndpoint)) {
            throw new Error('连接失败：HuggingFace 端点 URL 无效，请填写 http(s) 地址。')
          }
          return result(
            `连接成功：${settings.hfEndpoint} 可用，测试仓库 Qwen/Qwen2.5-0.5B-Instruct 的文件列表已获取（共 14 个文件）。`,
          )
        }
        if (!/^https?:\/\//.test(settings.msEndpoint)) {
          throw new Error('连接失败：ModelScope 端点 URL 无效，请填写 http(s) 地址。')
        }
        return result(
          `连接成功：${settings.msEndpoint} 可用，测试仓库 Qwen/Qwen2.5-0.5B-Instruct 的文件列表已获取（共 14 个文件）。`,
        )
      }

      case 'get_default_download_dir':
        return result(MOCK_DEFAULT_DOWNLOAD_DIR)

      case 'open_data_dir':
        return result(undefined)

      case 'disk_space': {
        const path = String((args as { path?: string }).path ?? '')
        const drive = path.match(/^([A-Za-z]:)/)
        return result({
          freeBytes: 2_000_000_000_000,
          totalBytes: 4_000_000_000_000,
          volume: drive?.[1]?.toUpperCase() ?? path,
        })
      }

      case 'check_update': {
        if (updateFixture) return result(mockUpdateInfo())
        return result(null)
      }

      case 'install_update': {
        // 模拟 ~48MB 更新包下载：300ms tick 推进度，完成后发 update-installed。
        const total = 48 * MB
        let downloaded = 0
        await new Promise<void>((resolve) => {
          const stepper = window.setInterval(() => {
            downloaded = Math.min(total, downloaded + total * (0.12 + Math.random() * 0.12))
            handlers?.onUpdateProgress({ downloaded: Math.round(downloaded), total })
            if (downloaded >= total) {
              window.clearInterval(stepper)
              window.setTimeout(() => {
                handlers?.onUpdateInstalled()
                resolve()
              }, 250)
            }
          }, 300)
        })
        return result(undefined)
      }

      default:
        throw new Error(`mock 模式未实现的命令：${command}`)
    }
  }

  function terminalTask(task: DownloadTask): boolean {
    return TERMINAL.has(task.status)
  }

  async function subscribe(next: AppEventHandlers): Promise<() => void> {
    handlers = next
    ensureTimer()
    // 浏览器里无法真正“关闭窗口隐藏到托盘”，提供 mock 触发点供 UI/验收脚本验证 Toast：
    //   window.dispatchEvent(new CustomEvent('mock:window-hidden-to-tray'))
    const trayListener = () => {
      handlers?.onWindowHiddenToTray({})
    }
    window.addEventListener('mock:window-hidden-to-tray', trayListener)
    // v0.5.0：?mock=1&update=1 模拟启动自动检查（~4.5s 推送，同后端延迟）；
    // 验收脚本也可手动触发：window.dispatchEvent(new CustomEvent('mock:update-available'))
    let updateTimer: number | null = null
    if (updateFixture) {
      updateTimer = window.setTimeout(() => {
        handlers?.onUpdateAvailable(mockUpdateInfo())
      }, 4500)
    }
    const updateListener = () => {
      handlers?.onUpdateAvailable(mockUpdateInfo())
    }
    window.addEventListener('mock:update-available', updateListener)
    return () => {
      window.removeEventListener('mock:window-hidden-to-tray', trayListener)
      window.removeEventListener('mock:update-available', updateListener)
      if (updateTimer != null) window.clearTimeout(updateTimer)
      if (handlers === next) {
        handlers = null
        stopTimer()
      }
    }
  }

  async function pickDirectory(currentPath?: string): Promise<string | null> {
    await delay(320)
    const candidates = [
      'D:\\AI\\Models',
      MOCK_DEFAULT_DOWNLOAD_DIR,
      `${(currentPath ?? MOCK_DEFAULT_DOWNLOAD_DIR).replace(/[\\/]+$/, '')}\\Models-2`,
    ]
    const picked = candidates[directoryCalls % candidates.length]
    directoryCalls += 1
    return picked
  }

  return { invoke, subscribe, pickDirectory }
}
