import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { AppSettings, Asset, DelegationEngineId } from '../shared/types.js'
import type { CollaborationOptions } from '../shared/collaboration.js'
import { Auth, loadToken } from './auth.js'
import { createEngines } from './engines.js'
import { HttpError, requiredString } from './errors.js'
import { EventHub } from './events.js'
import { containedPath, gitDiff, inside, listFiles, readTextFile, trustedRoot } from './files.js'
import { Scheduler } from './queue.js'
import { PersonalLibrary, handleLibraryRoute } from './library.js'
import { Schedules } from './schedules.js'
import { ManagedMcp } from './managed-mcp.js'
import { MemoryKnowledge } from './memory-knowledge.js'
import { handleMemoryKnowledgeRoute } from './memory-knowledge-routes.js'
import { Repository } from './repository.js'
import { ComparisonGrants } from './comparison-grants.js'
import { EvolutionService } from './evolution/service.js'
import { handleEvolutionRoute } from './evolution/routes.js'
import { CapabilityLeases, forgeGenerator, instrumentEvolution, startCapabilityBridge, verifiedQuickJsProvider } from './evolution-integration.js'
import { listenHttp } from './http-port.js'
import { parseAttachments, attachmentCapabilities } from './attachments.js'
import { localActionFor } from '../shared/local-action.js'
import { modelConnectionIdentity, modelConnectionKey } from '../shared/model-connection-status.js'
import { readModelConnectionStatuses, recordModelTestSuccess, recordConversationSuccess } from './model-connection-status.js'
import { isVerifiedQuickJs } from './tool-router.js'
import { isCollectedFile, readManagedAsset, moveManagedAsset } from './collected-files.js'
import type { AssetReference } from '../shared/attachments.js'
import { collectCompletedTurn, handleDocumentRoute, verifyAssetSnapshot } from './documents.js'
import { handleOfficeExportRoute, officeContentDisposition } from './office-export.js'
import { WorkflowService, handleWorkflowRoute } from './workflows.js'
import { GoalDesk } from './goal-desk.js'
import { WorkflowLearningService, handleWorkflowLearningRoute } from './workflow-learning.js'
import { codingResultDiff } from './coding-worktrees.js'
import { assertEngineTask, parseDelegationEngines, parseTaskKind, selectDelegationEngines } from './engine-policy.js'
import { Archivist } from './archivist/index.js'
import { ModelConfigStore } from './model-config.js'
import { handleModelConfigRoute } from './model-config-routes.js'
import { chooseDefaultEngine } from '../shared/default-engine.js'
import { hasFixedGeminiModel } from '../shared/native-models.js'
import { parseCompletionCriteria } from './repository.js'
import { checkRequiredFiles, validateAcceptanceRequest } from './task-acceptance.js'
import { isNativeEngineId } from './native-discovery.js'
import { checkNativeEngineVersion, type EngineDiagnosticSummary } from './engine-diagnostics.js'
import { allEngineEvidence, nativeEvidenceEngineIds, type NativeEngineId } from './engine-evidence.js'

export interface ServerOptions { dataDir?: string; port?: number; host?: string; staticDir?: string }
export function defaultDataDir() { return process.env.OMNIS_DATA_DIR || (process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OmnisAgent') : join(homedir(), '.local', 'share', 'omnis-agent')) }

async function acquireLock(dataDir: string): Promise<() => Promise<void>> {
  const filename = join(dataDir, 'daemon.lock'), marker = JSON.stringify({ pid: process.pid, nonce: randomUUID() })
  const claim = () => writeFile(filename, marker, { flag: 'wx', mode: 0o600 })
  const release = async () => { if (await readFile(filename, 'utf8').catch(() => '') === marker) await unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  try { await claim(); return release } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const ownerAlive = async () => {
    let pid: number
    try { pid = JSON.parse(await readFile(filename, 'utf8')).pid; if (!Number.isInteger(pid) || pid < 1) throw new Error() }
    catch { throw new Error('Data directory is locked; daemon.lock has no valid owner. Verify no daemon is running before removing the stale lock.') }
    try { process.kill(pid, 0); return true } catch (cause) { return (cause as NodeJS.ErrnoException).code !== 'ESRCH' }
  }
  if (await ownerAlive()) throw new Error('Another OmnisAgent daemon already owns this data directory')
  // Only one process may replace a dead owner's lock. A recovery lock left by a
  // crash is deliberately conservative: it requires local inspection, never guessing.
  const recovery = join(dataDir, 'daemon-recovery.lock')
  try { await writeFile(recovery, marker, { flag: 'wx', mode: 0o600 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Data directory recovery is locked; another recovery may be running'); throw error }
  try {
    if (await ownerAlive()) throw new Error('Another OmnisAgent daemon already owns this data directory')
    await unlink(filename)
    try { await claim() } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another OmnisAgent daemon already owns this data directory'); throw error }
    return release
  } finally { await unlink(recovery) }
}

const parsedBodies = new WeakMap<IncomingMessage, Record<string, unknown>>()
async function readBody(request: IncomingMessage, limit = 1048576): Promise<Record<string, unknown>> {
  const cached = parsedBodies.get(request)
  if (cached) return cached
  if (request.headers['content-type'] && !request.headers['content-type'].toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Expected application/json')
  if (Number(request.headers['content-length']) > limit) throw new HttpError(413, 'Request body limit exceeded')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'Request body limit exceeded')
    chunks.push(chunk)
  }
  if (!size) { const empty = {}; parsedBodies.set(request, empty); return empty }
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, 'Invalid JSON body') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'Expected a JSON object')
  parsedBodies.set(request, parsed as Record<string, unknown>)
  return parsed as Record<string, unknown>
}
function json(response: ServerResponse, body: unknown, status = 200) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)) }
function integer(value: unknown, name: string, min: number, max: number) { if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new HttpError(400, `${name} must be an integer from ${min} to ${max}`); return value }
function loopback(address: string | undefined) { return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' }

export async function startServer(options: ServerOptions = {}) {
  const requestedDataDir = resolve(options.dataDir ?? defaultDataDir())
  await mkdir(requestedDataDir, { recursive: true, mode: 0o700 })
  const dataDir = await realpath(requestedDataDir)
  const releaseLock = await acquireLock(dataDir)
  let repository: Repository | undefined
  let scheduler: Scheduler | undefined
  let library: PersonalLibrary | undefined
  let schedules: Schedules | undefined
  let workflows: WorkflowService | undefined
  let evolution: EvolutionService | undefined
  let archivist: Archivist | undefined
  const capabilityLeases = new CapabilityLeases()
  let capabilityBridge: Awaited<ReturnType<typeof startCapabilityBridge>> | undefined
  let archiveTimer: ReturnType<typeof setInterval> | undefined
  const events = new EventHub()
  const server = createServer()
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    if (archiveTimer) clearInterval(archiveTimer)
    // Stop accepting queue submissions before interrupting and draining engines.
    const stopped = server.listening ? new Promise<void>(resolveClose => server.close(() => resolveClose())) : Promise.resolve()
    schedules?.close()
    events.close()
    capabilityLeases.close()
    const failures: unknown[] = []
    const cleanup = async (operation: () => void | Promise<unknown>) => { try { await operation() } catch (error) { failures.push(error) } }
    await cleanup(() => workflows?.close())
    await cleanup(() => capabilityBridge?.close())
    await cleanup(() => scheduler?.close())
    await cleanup(() => archivist?.close())
    await cleanup(() => evolution?.close())
    server.closeAllConnections()
    await stopped
    await cleanup(() => library?.close())
    await cleanup(() => repository?.close())
    await cleanup(releaseLock)
    if (failures.length) throw failures[0]
  })()
  try {
    const token = await loadToken(dataDir)
    const host = options.host ?? process.env.OMNIS_HOST ?? '127.0.0.1'
    const configuredPort = options.port ?? Number(process.env.OMNIS_PORT ?? 4318)
    if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) throw new Error('OMNIS_PORT must be between 0 and 65535')
    const staticDir = resolve(options.staticDir ?? fileURLToPath(new URL('../../dist/ui/', import.meta.url)))
    // Source is src/server; compiled server is dist/server. Both share dist/ui.
    const compiledStaticDir = options.staticDir ? staticDir : fileURLToPath(new URL('../ui/', import.meta.url))
    const uiDir = await stat(join(staticDir, 'index.html')).then(() => staticDir).catch(() => compiledStaticDir)
    for (const folder of ['workspaces', 'vault', 'trash']) {
      const path = join(dataDir, folder); await mkdir(path, { recursive: true })
      if (!inside(await realpath(dataDir), await realpath(path))) throw new Error(`Managed ${folder} directory leaves the data directory`)
    }
    repository = new Repository(join(dataDir, 'state.sqlite'), events.publish)
    const db = repository
    const personalLibrary = library = new PersonalLibrary(dataDir)
    const modelStore = await ModelConfigStore.open(dataDir)
    const managedMcp = new ManagedMcp(db)
    const engines = await createEngines({ apiConfig: () => modelStore.active(), onApiGenerationSuccess: success => recordConversationSuccess(db, success), managedMcpArgs: () => managedMcp.codexArgs() })
    const versionChecks = new Map<NativeEngineId, Promise<EngineDiagnosticSummary>>()
    function checkVersion(id: NativeEngineId): Promise<EngineDiagnosticSummary> {
      const active = versionChecks.get(id)
      if (active) return active
      const check = checkNativeEngineVersion(id, { declaredCapabilities: engines.get(id)?.descriptor.capabilities ?? null })
        .then(summary => {
          const previous = db.setting<Record<string, EngineDiagnosticSummary>>('engineDiagnostics', {})
          db.setSetting('engineDiagnostics', { ...previous, [id]: summary })
          return summary
        }).finally(() => versionChecks.delete(id))
      versionChecks.set(id, check)
      return check
    }
    const redact = (text: string) => modelStore.redact(text).split(token).join('[redacted]')
    let auth: Auth
    let actualPort = configuredPort
    capabilityBridge = await startCapabilityBridge(capabilityLeases, redact)
    const comparisons = new ComparisonGrants(() => modelStore.active(), id => evolution!.get(id), receipt => {
      const previous = db.setting<unknown[]>('comparisonReceipts', [])
      db.setSetting('comparisonReceipts', [...previous.slice(-499), receipt])
    })
    evolution = await EvolutionService.open({ dataDir, emit: events.publish, redact,
      resolveUsageEvidence: (evidence, context) => {
        if (!context.turnId) return false
        try {
          const turn = db.getTurn(context.turnId)
          if (turn.status !== 'running' || db.session(turn.sessionId).workspaceId !== context.workspaceId) return false
          if (evidence.kind === 'step') return !!evolution?.hasSuccessfulStep(turn.id, evidence.id) || Boolean(turn.collaboration && db.collaboration(turn.id).stages.some(stage => stage.id === evidence.id && stage.status === 'completed'))
          const asset = db.getAsset(evidence.id)
          if (asset.status !== 'available' || asset.kind !== 'artifact' || asset.workspaceId !== context.workspaceId || asset.sessionId !== turn.sessionId) return false
          if (isCollectedFile(asset)) return asset.outputFile.turnId === turn.id
          const source = asset.sourceMessageId && db.getMessage(asset.sourceMessageId)
          return !!source && source.role === 'assistant' && source.turnId === turn.id && source.sessionId === turn.sessionId
        } catch { return false }
      },
      compareDirect: (input, context) => comparisons.execute(input, context),
      workspaceExists: id => db.workspaces().some(workspace => workspace.id === id),
      resolveTurn: id => { const turn = db.getTurn(id), session = db.session(turn.sessionId); return { turn, session, workspace: db.workspace(session.workspaceId) } },
      generate: forgeGenerator(dataDir, engines, db, () => modelStore.view().toolsmithModel), isIdle: () => !closing && Boolean(scheduler?.isIdle()) && !archivist?.busy,
    })
    const workshop = evolution
    const conversationEngine = engines.get('openai')!
    const generateMemory = (engine: typeof conversationEngine): NonNullable<Parameters<typeof Archivist.open>[0]['generate']> => request => engine.execute({ workspace: request.workspace, prompt: request.prompt, context: [], memory: '', signal: request.signal, timeoutMs: request.timeoutMs, codexModel: '', apiModel: request.model, maxOutputTokens: 6000, readOnly: true })
    archivist = await Archivist.open({ repository: db, emit: events.publish, redact,
      model: () => modelStore.view().archivistModel,
      isIdle: () => !closing && Boolean(scheduler?.isIdle()) && !workshop.isBusy(),
      available: () => ({ ready: conversationEngine.descriptor.ready, reason: conversationEngine.descriptor.reason }),
      generate: generateMemory(conversationEngine),
      captureGenerate: () => generateMemory(conversationEngine.snapshot?.() ?? conversationEngine),
    })
    const memories = archivist
    const knowledge = new MemoryKnowledge({ repository: db, invalidateSources: (workspaceId, ids, reason) => workshop.invalidateSources(workspaceId, ids, reason), createRecipe: draft => workshop.create(draft), emit: events.publish, redact })
    const learning = new WorkflowLearningService(db, workshop, events.publish, redact, { memoryEvidence: id => knowledge.evidence(id) })
    function captureEvidence(turnId: string) {
      try { learning.captureTurn(turnId) }
      catch { events.publish('task.issue', { turnId, message: '本次做法未能整理。可稍后在对话中重新提取。' }, db.getTurn(turnId).sessionId) }
    }
    const redactValue = (value: unknown): unknown => {
      if (typeof value === 'string') return redact(value)
      if (Array.isArray(value)) return value.map(redactValue)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]))
      return value
    }
    scheduler = new Scheduler(db, engines, redact, instrumentEvolution(workshop, db, capabilityLeases, () => capabilityBridge!.url, (type, payload, sessionId) => events.publish(type, redactValue(payload), sessionId), () => modelStore.active()?.model || 'unknown'), {
      publish: events.publish, secrets: () => [token, ...modelStore.secrets()],
      managedMcpArgs: () => managedMcp.codexArgs(),
      childAnalysisModel: () => modelStore.view().childAnalysisModel,
      taskRecall: (workspaceId, sessionId, turnId) => { knowledge.claimTaskRecall(workspaceId, sessionId, turnId) },
      memoryContext: (workspaceId, query, sessionId, turnId) => knowledge.context(workspaceId, query, sessionId, turnId),
      localReply(turn, workspace) {
        if (!turn.localAction) return
        const root = db.memoryTaskRoot(turn.id), requestId = root.turnId
        if (turn.localAction === 'method') {
          try { learning.rememberSession({ workspaceId: workspace.id, sessionId: root.sessionId, requestId }) }
          catch (error) {
            if (error instanceof HttpError && error.status === 409) return '没有可提取的做法。请先完成一项任务，或在任务中心核对来源是否已撤回。'
            throw error
          }
          return '已记录这次做法。可在任务中心查看来源和方法候选。'
        }
        const messageId = db.messageForTurn(root.sessionId, root.turnId, 'user')?.id
        const result = knowledge.executeDirective({ workspaceId: workspace.id, sessionId: root.sessionId, text: turn.prompt, requestId, messageId, turnId: turn.id })
        if (!result.handled) throw new HttpError(409, '记忆指令已变化，请核对原文后重新发送。')
        return result.feedback
      },
      async afterComplete(turn) {
        try { if (turn.status === 'completed') await collectCompletedTurn(db, dataDir, turn) }
        catch { events.publish('task.issue', { turnId: turn.id, message: '回复已保留，但自动保存成果失败。可在回复下重新保存。' }, turn.sessionId) }
        captureEvidence(turn.id)
      },
      authorizeSchedule: turn => { scheduleManager.authorizeTurn(turn) },
      verifiedTools: (turn, workspace, settings) => verifiedQuickJsProvider(workshop, {
        workspaceId: workspace.id, turnId: turn.id, engineId: turn.engineId,
        model: turn.engineId === 'codex' ? settings.codexModel || 'cli-default' : turn.engineId === 'openai' ? settings.apiModel || modelStore.active()?.model || 'unknown' : 'none',
      }),
      beforeTurn: async () => { await Promise.all([memories.preempt(), workshop.preemptAndDrain()]) },
    })
    const queue = scheduler
    const scheduleManager = schedules = new Schedules(db, engines, () => queue.notify(), {
      onEvent: event => events.publish(event.type, event.payload, event.sessionId),
      validateDependencies: item => {
        const allowed = item.dependencies?.filter(dep => dep.kind === 'capability')
        if (!allowed?.length) return null
        const workspaceId = db.session(item.sessionId).workspaceId
        return allowed.length <= 8 && allowed.every(dep => {
          const capability = workshop.get(dep.id)
          return String(capability.version) === dep.version && isVerifiedQuickJs(capability, workspaceId)
        })
          ? null : '计划使用的能力已变更或停用。请核对版本和授权后重新启用。'
      },
    })
    const goalDesk = new GoalDesk(db, events.publish)
    const workflowManager = workflows = new WorkflowService(db, queue, engines, (type, payload, sessionId) => {
      if (type === 'workflow.updated') goalDesk.invalidate()
      events.publish(type, payload, sessionId)
    })
    let preparingGeneral: Promise<ReturnType<Repository['workspace']>> | undefined
    async function generalWorkspace() {
      const existing = db.setting<string>('generalWorkspaceId', '')
      if (existing) return db.workspace(existing)
      if (!preparingGeneral) preparingGeneral = (async () => {
        const parent = await trustedRoot(join(dataDir, 'workspaces'))
        if (!inside(await trustedRoot(dataDir), parent)) throw new HttpError(403, 'Invalid managed workspace directory')
        const folder = join(parent, randomUUID())
        await mkdir(folder)
        const row = db.createWorkspace('通用空间', folder, false)
        db.setSetting('generalWorkspaceId', row.id)
        return row
      })().finally(() => { preparingGeneral = undefined })
      return preparingGeneral
    }
    const settings = (): AppSettings => {
      const selected = modelStore.view(), profile = selected.profiles.find(row => row.id === selected.activeProfileId)
      return { dataDir, maxParallel: db.setting('maxParallel', 8), autoArchiveDays: db.setting('autoArchiveDays', 7),
        codexModel: db.setting('codexModel', ''), claudeModel: db.setting('claudeModel', ''), geminiModel: db.setting('geminiModel', ''), deepseekModel: db.setting('deepseekModel', ''),
        delegationEngines: db.setting<DelegationEngineId[]>('delegationEngines', []), maxCollaborationTasks: db.setting('maxCollaborationTasks', 0), delegationTokenBudget: db.setting('delegationTokenBudget', 0),
        defaultEngineId: db.setting('defaultEngineId', 'auto'), defaultTimeoutSeconds: db.setting('defaultTimeoutSeconds', 600), openaiBaseUrl: profile?.baseUrl ?? '', openaiModel: profile?.model ?? '', apiKeyConfigured: profile?.apiKeyConfigured ?? false, host, port: actualPort }
    }
    const engineId = (value: unknown, fallback: string) => {
      const id = value === undefined ? fallback : requiredString(value, 'engineId', 100)
      if (!engines.has(id)) throw new HttpError(400, 'Unknown engine')
      return id
    }
    async function route(request: IncomingMessage, response: ServerResponse) {
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('X-Frame-Options', 'DENY')
      auth.checkHost(request)
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
      const path = url.pathname, method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') auth.checkOrigin(request)
      if (path === '/api/health' && method === 'GET') return json(response, { status: 'ok', version: '4.0.1', uptime: process.uptime(), requiresAuth: true })
      if (path === '/api/auth') {
        if (method === 'GET') return json(response, { authenticated: auth.authenticated(request) })
        if (method === 'POST') { const body = await readBody(request); auth.login(request, response, body.token); return json(response, { authenticated: true }) }
        if (method === 'DELETE') { await readBody(request); auth.logout(request, response); return json(response, { authenticated: false }) }
      }
      if (path.startsWith('/api/')) {
        if (!auth.authenticated(request)) throw new HttpError(401, 'Authentication required')
        if (closing) throw new HttpError(503, 'Daemon is shutting down')
        const mutation = method !== 'GET' && method !== 'HEAD'
        const body = mutation ? await readBody(request, (path.startsWith('/api/documents') || path === '/api/office/export') ? 4 * 1048576 :
          /^\/api\/sessions\/[^/]+\/turns$/.test(path) ? 3 * 1048576 : 1048576) : {}
        if (method === 'POST' && path === '/api/workspaces/general') return json(response, await generalWorkspace())
        if (method === 'GET' && path === '/api/attachments/capabilities') return json(response, attachmentCapabilities())
        if (path === '/api/library' || path.startsWith('/api/library/')) {
          const result = await handleLibraryRoute(personalLibrary, { method, path, query: url.searchParams, body })
          if (result && 'file' in result) {
            const { file } = result
            response.writeHead(result.status ?? 200, { 'Content-Type': file.mimeType, 'Content-Disposition': officeContentDisposition(file.filename),
              'Cache-Control': 'no-store', 'Content-Length': file.data.length })
            return response.end(file.data)
          }
          if (result) return json(response, result.body, result.status)
        }
        if (path.startsWith('/api/memory-knowledge')) {
          const result = await handleMemoryKnowledgeRoute(knowledge, { method, path, query: url.searchParams, body })
          if (result) return json(response, result.body, result.status)
        }
        if (path.startsWith('/api/workflow-learning')) {
          const result = await handleWorkflowLearningRoute(learning, { method, path, query: url.searchParams, body })
          if (result) return json(response, result.body, result.status)
        }
        if (path.startsWith('/api/workflow')) {
          const action = /^\/api\/workflows\/([^/]+)\/(acknowledge|archive)$/.exec(path)
          if (action && method === 'POST') {
            const run = workflowManager.getRun(action[1]!)
            if (action[2] === 'archive') return json(response, personalLibrary.archiveGoal(run))
            goalDesk.acknowledge(run.id, body.stamp)
            return json(response, { acknowledged: true })
          }
          const result = await handleWorkflowRoute(workflowManager, { method, path, query: url.searchParams, body })
          if (result) return json(response, result.body, result.status)
        }
        if (path === '/api/documents/export' || path === '/api/office/export') {
          const result = await handleOfficeExportRoute({ method, path, body })
          if (!result?.file) throw new HttpError(405, 'Method not allowed')
          const { file } = result
          response.writeHead(result.status, { 'Content-Type': file.mimeType, 'Content-Disposition': officeContentDisposition(file.filename),
            'Cache-Control': 'no-store', 'Content-Length': file.data.length })
          return response.end(file.data)
        }
        if (path.startsWith('/api/documents') || path.startsWith('/api/assets/')) {
          const result = await handleDocumentRoute(db, dataDir, { method, path, body })
          if (result) return json(response, result.body, result.status)
        }
        const missed = /^\/api\/schedules\/([^/]+)\/make-up$/.exec(path)
        if (method === 'POST' && missed) return json(response, await scheduleManager.makeUp(missed[1], body))
        const management = path.match(/^\/api\/(schedules|managed-mcp)(?:\/([^/]+))?$/)
        if (management) {
          const service = management[1] === 'schedules' ? scheduleManager : managedMcp
          const id = management[2]
          if (!id && method === 'GET') return json(response, service.list())
          if (!id && method === 'POST') return json(response, service.create(await readBody(request)), 201)
          if (id && method === 'PATCH') return json(response, service.update(id, await readBody(request)))
          if (id && method === 'DELETE') { service.remove(id); return json(response, { ok: true }) }
          throw new HttpError(405, 'Method not allowed')
        }
        if (path === '/api/model-config' || path.startsWith('/api/model-config/')) {
          const testing = method === 'POST' && (path === '/api/model-config/check-generation' || path === '/api/model-config/test-connection')
          const profile = testing && !Object.hasOwn(body, 'apiKey') ? modelStore.view().profiles.find(p => p.id === body.profileId) : null
          const saved = profile && modelConnectionIdentity({ ...profile, profileId: profile.id })
          const used = path.endsWith('/check-generation') ? saved : modelConnectionIdentity(body)
          const result = await handleModelConfigRoute(modelStore, { method, path, body })
          if (result) {
            const completedAt = testing && (result.body as { ok?: unknown }).ok === true ? new Date().toISOString() : undefined
            if (completedAt && used && saved && modelConnectionKey(used) === modelConnectionKey(saved)) recordModelTestSuccess(db, saved, completedAt)
            if (testing || (method === 'GET' && path === '/api/model-config')) return json(response, { ...result.body as object, completedAt, connectionStatus: readModelConnectionStatuses(db) }, result.status)
            return json(response, result.body, result.status)
          }
        }
        if (path === '/api/evolution/compare-authorizations' && method === 'POST') return json(response, comparisons.authorize(body), 201)
        if (path === '/api/evolution' || path.startsWith('/api/evolution/')) {
          const result = await handleEvolutionRoute(workshop, { method, path, query: url.searchParams, body: method === 'GET' || method === 'HEAD' ? {} : await readBody(request) })
          if (result) return json(response, result.body, result.status)
        }
        if (method === 'GET' && path === '/api/archivist') return json(response, memories.overview(url.searchParams.get('workspaceId') || undefined))
        if (method === 'PATCH' && path === '/api/archivist/settings') return json(response, memories.updateSettings(await readBody(request)))
        const memoryAction = path.match(/^\/api\/archivist\/jobs\/([^/]+)\/(cancel|retry)$/)
        if (memoryAction && method === 'POST') return json(response, memoryAction[2] === 'cancel' ? memories.cancel(memoryAction[1]) : memories.retry(memoryAction[1]))
        const remember = path.match(/^\/api\/sessions\/([^/]+)\/remember$/)
        if (remember && method === 'POST') return json(response, memories.remember(remember[1]), 202)
        if (method === 'GET' && path === '/api/bootstrap') return json(response, { goalNotices: goalDesk.notices(), workspaces: db.workspaces(), sessions: db.sessions(), sessionStates: db.sessionStates(), engines: [...engines.values()].map(e => e.descriptor), engineDiagnostics: db.setting<Record<string, EngineDiagnosticSummary>>('engineDiagnostics', {}), engineEvidence: allEngineEvidence(db), approvedMcpNames: managedMcp.list().filter(item => item.enabled && item.approvedVersion === item.version).map(item => item.name), settings: settings(), stats: db.stats() })
        if (method === 'POST' && path === '/api/engines/diagnostics') {
          if (Object.keys(body).length) throw new HttpError(400, 'Engine diagnostic body must be empty')
          const summaries = await Promise.all(nativeEvidenceEngineIds.map(checkVersion))
          return json(response, Object.fromEntries(summaries.map(summary => [summary.engineId, summary])))
        }
        const diagnosticRoute = path.match(/^\/api\/engines\/([^/]+)\/diagnostics$/)
        if (diagnosticRoute && method === 'POST') {
          if (Object.keys(body).length) throw new HttpError(400, 'Engine diagnostic body must be empty')
          const id = diagnosticRoute[1]!
          if (!isNativeEngineId(id)) throw new HttpError(404, 'Unknown native engine')
          return json(response, await checkVersion(id))
        }
        if (method === 'GET' && path === '/api/events') { auth.checkOrigin(request); return events.attach(request, response) }
        if (method === 'POST' && path === '/api/shutdown') {
          if (!loopback(request.socket.remoteAddress)) throw new HttpError(403, 'Shutdown is only available from this machine')
          json(response, { ok: true }); setImmediate(() => { void close().catch(() => { console.error('OmnisAgent shutdown reported a cleanup failure'); process.exitCode = 1 }) }); return
        }
        if (path === '/api/settings') {
          if (method === 'GET') return json(response, settings())
          if (method === 'PATCH') {
            const body = await readBody(request)
            if (body.maxParallel !== undefined) integer(body.maxParallel, 'maxParallel', 1, 16)
            if (body.maxCollaborationTasks !== undefined) integer(body.maxCollaborationTasks, 'maxCollaborationTasks', 0, Number.MAX_SAFE_INTEGER)
            if (body.delegationTokenBudget !== undefined) integer(body.delegationTokenBudget, 'delegationTokenBudget', 0, 10000000)
            if (body.delegationEngines !== undefined) parseDelegationEngines(body.delegationEngines)
            if (body.autoArchiveDays !== undefined) integer(body.autoArchiveDays, 'autoArchiveDays', 0, 365)
            if (body.defaultTimeoutSeconds !== undefined) integer(body.defaultTimeoutSeconds, 'defaultTimeoutSeconds', 1, 3600)
            if (body.defaultEngineId !== undefined && !['auto', 'local', 'codex', 'claude', 'gemini', 'deepseek', 'openai'].includes(body.defaultEngineId as string)) throw new HttpError(400, 'Invalid defaultEngineId')
            for (const key of ['codexModel', 'claudeModel', 'geminiModel', 'deepseekModel']) {
              const model = body[key]
              if (model !== undefined && (typeof model !== 'string' || model.length > 200 || /[\s\x00-\x1f\x7f-\x9f]/.test(model) || model.startsWith('-'))) throw new HttpError(400, 'Invalid ' + key)
            }
            for (const key of ['maxParallel', 'maxCollaborationTasks', 'delegationTokenBudget', 'delegationEngines', 'autoArchiveDays', 'codexModel', 'claudeModel', 'geminiModel', 'deepseekModel', 'defaultEngineId', 'defaultTimeoutSeconds']) if (body[key] !== undefined) db.setSetting(key, body[key])
            db.autoArchive(settings().autoArchiveDays); queue.notify(); return json(response, settings())
          }
        }
        if (method === 'POST' && path === '/api/workspaces') {
          const body = await readBody(request), name = requiredString(body.name, 'name', 200)
          let folder: string
          if (body.path === undefined || body.path === '') {
            const parent = await trustedRoot(join(dataDir, 'workspaces'))
            if (!inside(await trustedRoot(dataDir), parent)) throw new HttpError(403, 'Managed workspace directory leaves the data directory')
            folder = join(parent, randomUUID()); await mkdir(folder)
          }
          else folder = resolve(requiredString(body.path, 'path', 4096))
          let canonical: string
          try { canonical = await realpath(folder); if (!(await stat(canonical)).isDirectory()) throw new Error() } catch { throw new HttpError(400, 'Workspace must be an existing directory') }
          const isGit = await stat(join(canonical, '.git')).then(() => true).catch(() => false)
          return json(response, db.createWorkspace(name, canonical, isGit), 201)
        }
        let match = path.match(/^\/api\/workspaces\/([^/]+)$/)
        if (match && method === 'PATCH') {
          const body = await readBody(request)
          return json(response, db.updateWorkspace(match[1], { name: requiredString(body.name, 'name', 200) }))
        }
        match = path.match(/^\/api\/workspaces\/([^/]+)\/usage$/)
        if (match && method === 'GET') return json(response, db.usageSummary(match[1], url.searchParams.get('sessionId') || undefined, url.searchParams.get('turnId') || undefined))
        if (method === 'POST' && path === '/api/sessions') {
          const body = await readBody(request)
          return json(response, db.createSession(requiredString(body.workspaceId, 'workspaceId', 100), body.title === undefined ? 'New session' : requiredString(body.title, 'title', 200), engineId(body.engineId, chooseDefaultEngine([...engines.values()].map(engine => engine.descriptor), settings().defaultEngineId))), 201)
        }
        match = path.match(/^\/api\/sessions\/([^/]+)$/)
        if (match) {
          if (method === 'GET') return json(response, db.detail(match[1]))
          if (method === 'PATCH') {
            const body = await readBody(request), changes: { title?: string; archived?: boolean } = {}
            if (body.title !== undefined) changes.title = requiredString(body.title, 'title', 200)
            if (body.archived !== undefined) { if (typeof body.archived !== 'boolean') throw new HttpError(400, 'archived must be boolean'); changes.archived = body.archived }
            const updated = db.updateSession(match[1], changes)
            if (changes.archived) void memories.tick().catch(() => {})
            return json(response, updated)
          }
        }
        match = path.match(/^\/api\/sessions\/([^/]+)\/history$/)
        if (match && method === 'GET') {
          for (const key of ['before', 'after', 'anchor', 'limit']) if (url.searchParams.getAll(key).length > 1) throw new HttpError(400, `Repeated ${key} is not allowed`)
          const options: { before?: string; after?: string; anchor?: string; limit?: number } = {}
          for (const key of ['before', 'after', 'anchor'] as const) if (url.searchParams.has(key)) options[key] = requiredString(url.searchParams.get(key), key, 100)
          if (url.searchParams.has('limit')) options.limit = integer(Number(url.searchParams.get('limit')), 'limit', 1, 200)
          return json(response, db.sessionHistory(match[1], options))
        }
        match = path.match(/^\/api\/sessions\/([^/]+)\/turns$/)
        if (match && method === 'POST') {
          const body = await readBody(request), session = db.session(match[1])
          const requestId = requiredString(body.clientRequestId, 'clientRequestId', 200)
          const timeout = body.timeoutSeconds === undefined ? db.submissionTimeout(requestId) ?? settings().defaultTimeoutSeconds! : integer(body.timeoutSeconds, 'timeoutSeconds', 1, 3600)
          if (body.collaboration !== undefined && typeof body.collaboration !== 'boolean') throw new HttpError(400, 'collaboration must be boolean')
          if (body.autoDelegate !== undefined && typeof body.autoDelegate !== 'boolean') throw new HttpError(400, 'autoDelegate must be boolean')
          const autoDelegate = body.autoDelegate === true, manualCollaboration = body.collaboration === true, collaboration = autoDelegate || manualCollaboration
          const selectedId = engineId(body.engineId, session.engineId), kind = parseTaskKind(body.taskKind) ?? (autoDelegate ? 'conversation' : undefined)
          const { childEngineId, childModel, nestedAnalysis } = body
          if (nestedAnalysis !== undefined && typeof nestedAnalysis !== 'boolean') throw new HttpError(400, 'Invalid nestedAnalysis')
          if (autoDelegate && manualCollaboration) throw new HttpError(422, '自动委派与手工协作不能同时开启。')
          if (autoDelegate && kind !== 'conversation' && kind !== 'analysis' && kind !== 'coding') throw new HttpError(422, '自动委派仅支持对话、分析或编程任务。')
          if (autoDelegate && (childEngineId !== undefined || childModel !== undefined || nestedAnalysis)) throw new HttpError(422, '自动委派不能指定手工子引擎、子模型或二级追问。')
          if (manualCollaboration && kind !== 'analysis' && kind !== 'coding') throw new HttpError(422, 'Collaboration requires analysis or coding')
          if (manualCollaboration && kind === 'coding' && (selectedId !== 'codex' || !db.workspace(session.workspaceId).isGit)) {
            throw new HttpError(422, '协作编程需要 Codex 和已提交的 Git 项目根目录。')
          }
          if ((childEngineId !== undefined || childModel !== undefined || nestedAnalysis) && !(manualCollaboration && kind === 'analysis')) {
            throw new HttpError(422, '仅协作分析可以指定子引擎或子模型。')
          }
          if (childEngineId !== undefined && childEngineId !== 'openai' && childEngineId !== 'codex') throw new HttpError(400, 'Invalid childEngineId')
          if (childModel !== undefined && (typeof childModel !== 'string' || !childModel || childModel.length > 128 || /[\s\x00-\x1f\x7f-\x9f]/.test(childModel) || childModel.startsWith('-'))) throw new HttpError(400, 'Invalid childModel')
          const completionCriteria = body.completionCriteria === undefined ? undefined : parseCompletionCriteria(body.completionCriteria)
          if (body.delivery !== undefined && body.delivery !== 'document' && body.delivery !== 'answer') throw new HttpError(400, '无效的交付类型')
          const localAction = typeof body.prompt === 'string' ? localActionFor(body.prompt, { taskKind: kind, delivery: body.delivery, collaboration, attachments: body.attachments, completionCriteria }) : undefined
          if (!localAction) assertEngineTask(engines.get(selectedId)!.descriptor, kind)
          if (manualCollaboration && kind === 'analysis') assertEngineTask(engines.get((childEngineId as string | undefined) ?? selectedId)!.descriptor, 'analysis')
          const snapshots: { reference: AssetReference; content: string }[] = []
          const parsed = parseAttachments(body.prompt, body.attachments, (reference, content) => snapshots.push({ reference, content }))
          if (snapshots.length && db.submissionTimeout(requestId) === undefined) {
            for (const { reference, content } of snapshots) await verifyAssetSnapshot(db, dataDir, session.workspaceId, reference, content)
          }
          if (parsed.images.length && (selectedId !== 'openai' || collaboration || (kind !== undefined && kind !== 'conversation'))) throw new HttpError(422, '请在 API 对话中使用图片，并关闭协作。')
          const currentSettings = settings()
          if (selectedId === 'gemini' && kind === 'coding' && !hasFixedGeminiModel(currentSettings.geminiModel)) {
            throw new HttpError(422, '请先在设置中为 Gemini CLI 指定固定模型，不能使用自动路由。')
          }
          // A lost acknowledgement must reuse the accepted server-side policy. Dispatch still checks current authorization.
          const accepted = collaboration ? db.submissionCollaboration(requestId, session.id) : undefined
          const collaborationOptions: CollaborationOptions | undefined = collaboration ? { maxTasks: accepted?.maxTasks ?? currentSettings.maxCollaborationTasks! } : undefined
          if (autoDelegate) Object.assign(collaborationOptions!, { autoDelegate: true, delegationEngines: accepted?.delegationEngines ?? selectDelegationEngines(engines.get(selectedId)!.descriptor, [...engines.values()].map(engine => engine.descriptor), currentSettings.delegationEngines ?? []) })
          const turn = db.enqueue(session.id, parsed.prompt, selectedId, requestId, timeout, undefined, kind, collaboration, childEngineId, childModel, nestedAnalysis, parsed.images, collaborationOptions, completionCriteria, body.delivery, localAction, undefined, snapshots.map(item => item.reference), parsed.textAttachments.length || parsed.images.length ? { userPrompt: parsed.userPrompt, textAttachments: parsed.textAttachments } : undefined)
          queue.notify(); return json(response, turn, 202)
        }
        match = path.match(/^\/api\/turns\/([^/]+)\/acceptance(?:\/(check))?$/)
        if (match && method === 'POST') {
          const body = await readBody(request)
          const turn = db.getTurn(match[1])
          if (match[2] === 'check') {
            if (Object.keys(body).length) throw new HttpError(400, 'Acceptance check body must be empty')
            if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status)) throw new HttpError(409, 'Only finished turns can check acceptance files')
            if (!turn.completionCriteria) throw new HttpError(409, 'This turn has no completion criteria to check')
            const session = db.session(turn.sessionId), workspace = db.workspace(session.workspaceId)
            return json(response, db.recordFileChecks(turn.id, await checkRequiredFiles(workspace.path, turn.completionCriteria)))
          }
          const decision = validateAcceptanceRequest(body)
          if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status)) throw new HttpError(409, 'Only finished turns can be accepted')
          if (!turn.completionCriteria) throw new HttpError(409, 'This turn has no completion criteria to accept')
          const session = db.session(turn.sessionId), workspace = db.workspace(session.workspaceId)
          const fileChecks = await checkRequiredFiles(workspace.path, turn.completionCriteria)
          const checked = db.recordFileChecks(turn.id, fileChecks)
          if (decision.status === 'accepted' && fileChecks.some(check => check.status !== 'present')) return json(response, checked, 409)
          const decided = db.setAcceptance(turn.id, decision.status, decision.note, fileChecks)
          captureEvidence(turn.id)
          return json(response, decided)
        }
        match = path.match(/^\/api\/turns\/([^/]+)\/integration-diff$/)
        if (match && method === 'GET') {
          const turn = db.getTurn(match[1])
          if (!turn.collaboration || turn.taskKind !== 'coding' || turn.status !== 'completed') throw new HttpError(409, '该任务没有已完成的集成结果。')
          const stage = db.collaboration(turn.id).stages.find(item => item.kind === 'synthesis' && item.status === 'completed')
          if (!stage?.baseCommit || !stage.commit) throw new HttpError(409, '缺少集成提交记录。')
          const workspace = db.workspace(db.session(turn.sessionId).workspaceId)
          try { return json(response, { diff: redact(await codingResultDiff(workspace.path, stage.baseCommit, stage.commit)) }) }
          catch { throw new HttpError(422, '无法读取集成差异。请检查项目、提交是否存在或差异是否超过 512 KiB。') }
        }
        match = path.match(/^\/api\/turns\/([^/]+)\/collaboration$/)
        if (match && method === 'GET') return json(response, redactValue(db.collaboration(match[1])))
        match = path.match(/^\/api\/turns\/([^/]+)\/(cancel|retry)$/)
        if (match && method === 'POST') {
          if (match[2] === 'cancel') return json(response, await queue.cancel(match[1]))
          const previous = db.getTurn(match[1])
          const selected = engines.get(previous.engineId)
          if (!selected) throw new HttpError(422, 'The original engine is unavailable')
          assertEngineTask(selected.descriptor, previous.taskKind)
          const body = await readBody(request), requestId = requiredString(body.clientRequestId, 'clientRequestId', 200)
          if (previous.assetReferences?.length && db.submissionTimeout(requestId) === undefined) {
            const workspaceId = db.session(previous.sessionId).workspaceId
            for (const ref of previous.assetReferences) await verifyAssetSnapshot(db, dataDir, workspaceId, ref)
          }
          const turn = db.retry(match[1], requestId)
          queue.notify(); return json(response, turn, 202)
        }
        if (path === '/api/memories') {
          if (method === 'GET') {
            const workspaceId = url.searchParams.get('workspaceId') ?? undefined
            if (!url.searchParams.has('q')) return json(response, workspaceId ? knowledge.memories(workspaceId) : db.workspaces().flatMap(workspace => knowledge.memories(workspace.id)))
            const query = requiredString(url.searchParams.get('q'), 'q', 256)
            const project = db.workspace(requiredString(workspaceId, 'workspaceId', 100))
            return json(response, knowledge.search(project.id, query, 50))
          }
          if (method === 'POST') {
            const body = await readBody(request)
            return json(response, db.createMemory(requiredString(body.sessionId, 'sessionId', 100), requiredString(body.title, 'title', 200), requiredString(body.content, 'content', 12000), body.sourceMessageId == null ? null : requiredString(body.sourceMessageId, 'sourceMessageId', 100)), 201)
          }
        }
        match = path.match(/^\/api\/memories\/([^/]+)$/)
        if (match && method === 'PATCH') {
          const body = await readBody(request)
          if (!Object.keys(body).length || Object.keys(body).some(key => !['title', 'content'].includes(key))) throw new HttpError(400, 'Only memory title and content can be edited')
          const previous = db.getMemory(match[1])
          return json(response, knowledge.correct(previous.id, { workspaceId: previous.workspaceId, title: body.title ?? previous.title, content: body.content ?? previous.content }))
        }
        if (match && method === 'DELETE') { knowledge.forget(match[1], { workspaceId: db.getMemory(match[1]).workspaceId }); return json(response, { ok: true }) }
        if (path === '/api/assets' && method === 'GET') return json(response, db.assets(url.searchParams.get('workspaceId') ?? undefined))
        match = path.match(/^\/api\/sessions\/([^/]+)\/export$/)
        if (match && method === 'POST') {
          const session = db.session(match[1]), id = randomUUID(), folder = await realpath(join(dataDir, 'vault'))
          if (!inside(await realpath(dataDir), folder)) throw new HttpError(403, 'Vault leaves the data directory')
          const filename = join(folder, `${id}.md`)
          const handle = await open(filename, 'wx', 0o600)
          let sizeBytes = 0
          try {
            const write = async (part: string) => { sizeBytes += Buffer.byteLength(part); if (sizeBytes > 20971520) throw new HttpError(413, 'Conversation exceeds the 20 MiB export limit'); await handle.writeFile(part) }
            await write(`# ${session.title}\n\nExported ${new Date().toISOString()}\n\n`)
            for (const message of db.exportMessages(session.id)) await write(`## ${message.role} · ${message.createdAt}\n\n${message.content}\n\n`)
          } catch (error) { await handle.close(); await unlink(filename); throw error }
          await handle.close()
          const asset: Asset = { id, workspaceId: session.workspaceId, sessionId: session.id, name: `${session.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) || 'conversation'}.md`, path: filename, kind: 'artifact', sizeBytes, status: 'available', createdAt: new Date().toISOString() }
          return json(response, db.saveAsset(asset), 201)
        }
        match = path.match(/^\/api\/assets\/([^/]+)\/(trash|restore|download)$/)
        if (match) {
          const asset = db.getAsset(match[1])
          if (method === 'GET' && match[2] === 'download') {
            const { bytes, contentType } = await readManagedAsset(dataDir, asset)
            response.writeHead(200, { 'Content-Type': contentType, 'Content-Disposition': officeContentDisposition(asset.name), 'Content-Length': bytes.length, 'Cache-Control': 'no-store' })
            return response.end(bytes)
          }
          if (method === 'POST' && (match[2] === 'trash' || match[2] === 'restore')) {
            return json(response, await moveManagedAsset(db, dataDir, asset, match[2] === 'trash' ? 'trashed' : 'available'))
          }
        }
        match = path.match(/^\/api\/workspaces\/([^/]+)\/(files|file|diff)$/)
        if (match && method === 'GET') {
          const workspace = db.workspace(match[1]), relative = url.searchParams.get('path') ?? ''
          return json(response, match[2] === 'files' ? await listFiles(workspace.path, relative) : match[2] === 'file' ? await readTextFile(workspace.path, relative) : await gitDiff(workspace.path))
        }
        throw new HttpError(404, 'API route not found')
      }
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed')
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
      let filename: string
      try { filename = await containedPath(uiDir, decodeURIComponent(path).replace(/^\/+/, '') || 'index.html'); if (!(await stat(filename)).isFile()) throw new Error() }
      catch { try { filename = await containedPath(uiDir, 'index.html') } catch { response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('UI build is unavailable. Run npm run build.'); return } }
      const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
      response.writeHead(200, { 'Content-Type': types[extname(filename)] ?? 'application/octet-stream', 'Cache-Control': extname(filename) === '.html' ? 'no-cache' : 'public,max-age=3600' })
      if (method === 'HEAD') { response.end(); return }
      const stream = createReadStream(filename); stream.on('error', () => response.destroy()); response.on('close', () => stream.destroy()); stream.pipe(response)
    }
    server.requestTimeout = 30000
    server.headersTimeout = 15000
    server.keepAliveTimeout = 5000
    server.on('request', (request, response) => { void route(request, response).catch(error => {
      if (response.headersSent) { response.destroy(); return }
      const code = error instanceof HttpError ? error.status : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 500
      json(response, { error: code === 500 ? 'Internal server error' : redact(error instanceof Error ? error.message : 'Request failed') }, code)
    }) })
    actualPort = await listenHttp(server, configuredPort, host)
    auth = new Auth(token, host, actualPort)
    const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host}:${actualPort}`
    db.autoArchive(settings().autoArchiveDays)
    archiveTimer = setInterval(() => db.autoArchive(settings().autoArchiveDays), 3600000); archiveTimer.unref()
    await workflowManager.start()
    scheduleManager.start()
    queue.notify()
    return { server, url, dataDir, token, close }
  } catch (error) { await close(); throw error }
}
