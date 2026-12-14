/**
 * plugin.test.mjs — 用假 cordis/Agent 验证宿主接线：项目开关、单 Router、
 * 工具与提示词注册、HTTP 端点、dispose 后的租约释放。
 *
 * 这不是 DSH 集成测试；真实宿主的行为由 runtime.test.mjs 的假 Agent 契约覆盖。
 * 这里抓的是“装没装、装到哪条 scope、关的时候有没有解绑”这类接线错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, name } from '../lib/index.js'
import { storePaths } from '../lib/store.js'

function project() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-super-agent-plugin-'))
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, '.dsh'))
  writeFileSync(join(root, '.dsh', 'super-agent.json'), JSON.stringify({
    version: 1,
    enabled: true,
    router: { batchDebounceMs: 3_600_000 },
  }))
  return root
}

function bareProject() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-super-agent-bare-'))
  mkdirSync(join(root, '.git'))
  return root
}

function fakeCordis() {
  const handlers = new Map()
  const agents = new Map()
  const routes = new Map()
  const effects = []
  /** 等待服务就绪的 inject 回调（模拟 cordis 的 provide 通知）。 */
  const pending = []
  const scoped = {
    agents: {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    },
    logger: {
      info: () => undefined,
      warn: () => undefined,
      debug: () => undefined,
      error: () => undefined,
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return async () => routes.delete(route.path)
        },
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(handler)
      return () => handlers.get(event)?.delete(handler)
    },
    get(name) {
      return scoped[name]
    },
    inject(names, callback) {
      // 与真 cordis 一致：依赖齐了就回调，否则等 provide 时再回调
      if (names.every((name) => scoped[name] !== undefined)) callback(scoped)
      else pending.push({ names, callback })
    },
    effect(factory) {
      const dispose = factory()
      effects.push(dispose)
      return dispose
    },
    provide() {},
  }
  const root = {
    inject(names, callback) {
      callback(scoped)
    },
  }
  return {
    root,
    scoped,
    agents,
    routes,
    effects,
    /**
     * 模拟某个插件注册服务（例如 awayNotify）：已有等待者时立刻回调它们，
     * 与 cordis 的 `provide` 通知语义一致。
     */
    provide(name, value) {
      scoped[name] = value
      for (const entry of [...pending]) {
        if (!entry.names.every((dependency) => scoped[dependency] !== undefined)) continue
        pending.splice(pending.indexOf(entry), 1)
        entry.callback(scoped)
      }
    },
    emit(event, ...payload) {
      return Promise.all([...(handlers.get(event) ?? [])].map((handler) => handler(...payload)))
    },
  }
}

function fakeAgent({ id, cwd, subagent = false, nativeGuard = false }) {
  const handlers = new Map()
  const tools = new Map()
  const sections = []
  const contexts = []
  const messages = []
  const toolGuards = new Set()
  const ctx = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(handler)
      return () => handlers.get(event)?.delete(handler)
    },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    results(event, ...args) {
      return [...(handlers.get(event) ?? [])].map((handler) => handler(...args))
    },
    count(event) {
      return handlers.get(event)?.size ?? 0
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'tools' && nativeGuard) return ctx.tools
    },
    inject(names, callback) {
      callback(ctx)
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(value) {
        sections.push(value)
        return () => undefined
      },
      context(value) {
        contexts.push(value)
        return () => undefined
      },
    },
  }
  if (nativeGuard) ctx.tools.guard = (guard) => {
    toolGuards.add(guard)
    return () => toolGuards.delete(guard)
  }
  const agent = {
    id,
    status: 'idle',
    ctx,
    session: { header: { id, cwd, ...(subagent ? { origin: 'subagent', delegationDepth: 1 } : {}) } },
    messages,
    tools,
    toolGuards,
    sections,
    contexts,
    followup(message) {
      messages.push(message)
      agent.status = 'running'
    },
  }
  return agent
}

const subagents = {
  getProvider: () => ({ name: 'spawn' }),
  startActivation: async () => {
    throw new Error('not used in this test')
  },
}

test('Router uses the host tool guard for apply_patch without blocking dispatch or ordinary agent edits', async () => {
  const root = project()
  const sys = fakeCordis()
  apply(sys.root)
  const router = fakeAgent({ id: 'native-router', cwd: root, nativeGuard: true })
  const ordinary = fakeAgent({ id: 'native-ordinary', cwd: bareProject(), nativeGuard: true })
  for (const agent of [router, ordinary]) {
    sys.agents.set(agent.id, agent)
    await sys.emit('agent/created', { agent })
  }
  assert.equal(router.ctx.count('tools/pre-execute'), 0)
  assert.ok([...router.toolGuards].some((guard) => /directly \(apply_patch\)/.test(guard({ tool: { name: 'apply_patch' } }) ?? '')))
  assert.ok([...router.toolGuards].every((guard) => guard({ tool: { name: 'superagent_dispatch' } }) === undefined))
  assert.equal(ordinary.toolGuards.size, 0)
  await Promise.all(sys.effects.map((dispose) => dispose()))
  assert.equal(router.toolGuards.size, 0)
})

test('enabled project installs tools, prompt and HTTP routes on exactly one root agent', async () => {
  const root = project()
  const sys = fakeCordis()
  apply(sys.root)

  const first = fakeAgent({ id: 'session-1', cwd: root })
  sys.agents.set(first.id, first)
  sys.emit('agent/created', { agent: first })

  assert.equal(name, 'super-agent')
  assert.deepEqual([...first.tools.keys()].sort(), [
    'superagent_agreement',
    'superagent_close',
    'superagent_dispatch',
    'superagent_goal',
    'superagent_models',
    'superagent_projects',
    'superagent_recall',
    'superagent_review',
    'superagent_schedule',
    'superagent_status',
    'superagent_steer',
    'superagent_tell',
  ])
  assert.equal(first.sections.length, 1)
  assert.equal(first.sections[0].name, 'super-agent:router')
  assert.match(first.sections[0].text, /two-layer super-agent/)
  assert.doesNotMatch(first.sections[0].text, /### Durable facts and topic progress/, 'legacy sessions must not be instructed to call unavailable topic tools')
  assert.equal(first.contexts.length, 1)
  // 两个 pre-execute 监听：confirmation 守卫 + 宿主 goal 工具拒绝（假宿主没有
  // tools.guard，因此走 pre-execute 兜底）。真实宿主优先用 tools.guard。
  assert.equal(first.ctx.count('tools/pre-execute'), 2)
  for (const call of [{ name: 'apply_patch' }, { tool: { name: 'apply_patch' } }, { toolName: 'apply_patch' }, { name: 'edit' }]) {
    const outcomes = first.ctx.results('tools/pre-execute', call, () => 'continued')
    assert.ok(outcomes.some((result) => result?.kind === 'deny' && /does not execute tasks directly/.test(result.reason)))
  }
  const dispatchOutcomes = first.ctx.results('tools/pre-execute', { tool: { name: 'superagent_dispatch' } }, () => 'continued')
  assert.deepEqual(dispatchOutcomes, ['continued', 'continued'])
  assert.ok(existsSync(join(root, '.dsh', 'super-agent', 'journal.jsonl')))
  assert.ok(existsSync(join(root, '.dsh', 'super-agent', 'owner.json')))
  assert.deepEqual([...sys.routes.keys()].sort(), [
    '/api/super-agent/ingest',
    '/api/super-agent/outbox',
    '/api/super-agent/status',
    '/api/super-agent/ui/activity',
    '/api/super-agent/ui/activity/dismiss',
    '/api/super-agent/ui/agreements',
    '/api/super-agent/ui/collaboration',
    '/api/super-agent/ui/ensure',
    '/api/super-agent/ui/focus',
    '/api/super-agent/ui/instances',
    '/api/super-agent/ui/instances/active',
    '/api/super-agent/ui/instances/rename',
    '/api/super-agent/ui/models',
    '/api/super-agent/ui/models/default',
    '/api/super-agent/ui/reset',
    '/api/super-agent/ui/schedules',
    '/api/super-agent/ui/schedules/cancel',
    '/api/super-agent/ui/schedules/run',
    '/api/super-agent/ui/state',
    '/api/super-agent/ui/task',
    '/api/super-agent/ui/task/steer',
    '/api/super-agent/ui/topics',
    '/api/super-agent/ui/topics/ensure',
  ])

  assert.ok(first.tools.get('superagent_dispatch').parameters.properties.reuse_task_id)
  const status = await first.tools.get('superagent_status').execute({}, {})
  assert.equal(status.ok, true)
  assert.match(status.summary, /super-agent/)

  // A second root session for the same project must not become a second router.
  const second = fakeAgent({ id: 'session-2', cwd: root })
  sys.agents.set(second.id, second)
  sys.emit('agent/created', { agent: second })
  assert.equal(second.tools.size, 0)

  // Workers never get router tools.
  const worker = fakeAgent({ id: 'worker-1', cwd: root, subagent: true })
  sys.agents.set(worker.id, worker)
  sys.emit('agent/created', { agent: worker })
  assert.equal(worker.tools.size, 0)

  sys.emit('agent/disposed', { agent: first })
  const owner = JSON.parse(readFileSync(storePaths(join(root, '.dsh', 'super-agent')).owner, 'utf8'))
  assert.ok(typeof owner.releasedAt === 'string')

  // The claim is released, so a later root session can take over.
  const third = fakeAgent({ id: 'session-3', cwd: root })
  sys.agents.set(third.id, third)
  sys.emit('agent/created', { agent: third })
  assert.equal(third.tools.size, 12)
  sys.emit('agent/disposed', { agent: third })
})

async function topicRig(home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-topic-host-')), persisted = new Map(), catalog, catalogService = 'session') {
  const sys = fakeCordis()
  const modelCalls = []
  sys.scoped.agentDefaultModel = { currentSelection: () => ({ provider: 'fixture', model: 'memory' }) }
  sys.scoped.llm = { async *stream(options) {
    const input = JSON.parse(options.messages[0].content[0].text)
    modelCalls.push({ provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort })
    yield { type: 'text-delta', text: JSON.stringify(input.proposal ? { decision: 'apply', text: input.proposal.text, reason: 'Fixture intent decision.' } : { operations: [], reason: 'Fixture no-op.' }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  let created = 0
  const activate = async (id) => {
    if (sys.agents.has(id)) return sys.agents.get(id)
    const header = persisted.get(id)
    if (!header) return undefined
    const agent = fakeAgent({ id, cwd: header.cwd })
    agent.session.deriveMessages = () => header.messages ?? []
    sys.agents.set(id, agent)
    await sys.emit('agent/created', { agent })
    return agent
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      created++
      persisted.set(sessionId, { cwd, messages: [] })
      await activate(sessionId)
      return { sessionId }
    },
    async resolveAgent(id) { return { agent: await activate(id) } },
    ...(catalog && catalogService === 'session' ? { async modelCatalog() { return catalog } } : {}),
    async rename() {},
    async prompt() {},
  }
  if (catalog && catalogService === 'model') sys.scoped.modelController = { async catalog() { return catalog } }
  apply(sys.root, { superAgentHome: home })
  const request = async (path, body, query = {}, expectedStatus = 200) => {
    const url = new URL(`http://127.0.0.1/api/super-agent/ui/${path}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const response = await sys.routes.get(url.pathname).fetch(new Request(url, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }))
    const value = await response.json()
    assert.equal(response.status, expectedStatus, JSON.stringify(value))
    return value
  }
  const close = async () => { for (const agent of [...sys.agents.values()]) await sys.emit('agent/disposed', { agent }) }
  return { sys, home, persisted, request, activate, close, modelCalls, created: () => created }
}

test('memory model settings persist per instance, validate against the host catalog and resolve independently of Worker dispatch', async () => {
  const catalog = { groups: [
    { id: 'fixture', models: [{ id: 'worker', reasoning: { efforts: [{ id: 'low' }], defaultEffort: 'low' } }] },
    { id: 'curator', models: [{ id: 'memory', reasoning: { efforts: [{ id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' } }] },
  ] }
  const rig = await topicRig(undefined, undefined, catalog)
  const overview = await rig.request('ensure', { instance_id: 'default' })
  const query = { instance_id: 'default' }
  const worker = { provider: 'fixture', model: 'worker' }
  const selected = { provider: 'curator', model: 'memory', reasoningEffort: 'high' }
  const organize = { action: 'memory_review', scope: 'topic', run: true }
  const configure = (selection) => ({ action: 'memory_model', selection })
  await rig.request('models', { allowed: [worker] }, query)
  assert.equal((await rig.request('topics', undefined, query)).memory.review.modelSelection, null)
  await rig.request('topics', organize, query)
  assert.deepEqual(rig.modelCalls.at(-1), { ...worker, reasoningEffort: 'low' })

  const options = await rig.request('topics', undefined, { ...query, memory_models: '1' })
  assert.deepEqual(options.models.map(({ provider, model }) => ({ provider, model })), [worker, { provider: 'curator', model: 'memory' }])
  assert.equal((await rig.request('topics', configure(selected), query)).memory.review.modelSelection.reasoningEffort, 'high')
  assert.match((await rig.request('topics', configure({ ...selected, reasoningEffort: 'low' }), query, 400)).error, /does not support/)
  assert.match((await rig.request('topics', configure(undefined), query, 400)).error, /provider and model/)
  assert.deepEqual((await rig.request('models', undefined, query)).models.map(({ model }) => model), ['worker'])
  await rig.request('topics', organize, query)
  assert.deepEqual(rig.modelCalls.at(-1), selected)

  const owner = rig.sys.agents.get(overview.sessionId)
  owner.ctx.emit('agent/pre-step', { agent: owner, messages: [{ id: 'fixture-human', role: 'user', content: 'Remember the release process.' }] }, () => undefined)
  await owner.tools.get('superagent_memory').execute({ action: 'save', key: 'release-process', text: 'Run validation before release.' }, {})
  assert.deepEqual(rig.modelCalls.at(-1), selected)

  const other = (await rig.request('instances', { name: 'Other memory settings' })).instance
  await rig.request('ensure', { instance_id: other.id })
  assert.equal((await rig.request('topics', undefined, { instance_id: other.id })).memory.review.modelSelection, null)
  await rig.close()

  const restored = await topicRig(rig.home, rig.persisted, catalog, 'model')
  await restored.request('ensure', { instance_id: 'default' })
  assert.deepEqual((await restored.request('topics', undefined, query)).memory.review.modelSelection, selected)
  const upgradedOptions = await restored.request('topics', undefined, { ...query, memory_models: '1' })
  assert.deepEqual(upgradedOptions.models.map(({ provider, model }) => ({ provider, model })), [worker, { provider: 'curator', model: 'memory' }])
  await restored.request('topics', configure({ provider: selected.provider, model: selected.model }), query)
  await restored.request('topics', organize, query)
  assert.deepEqual(restored.modelCalls.at(-1), { ...selected, reasoningEffort: 'medium' })

  catalog.groups.pop()
  const callCount = restored.modelCalls.length
  assert.match((await restored.request('topics', organize, query, 400)).error, /unavailable in DSH/)
  assert.equal(restored.modelCalls.length, callCount, 'an explicit unavailable choice must not send evidence through the Worker default')
  assert.equal((await restored.request('topics', configure(null), query)).memory.review.modelSelection, null)
  await restored.request('topics', organize, query)
  assert.deepEqual(restored.modelCalls.at(-1), { ...worker, reasoningEffort: 'low' })
  await restored.close()
})

test('topics keep native histories but share one owner; concurrent ensures and independent UI contexts', async () => {
  const rig = await topicRig()
  const main = await rig.request('ensure', { instance_id: 'default' })
  const a = (await rig.request('topics', { action: 'create', name: 'Writing fixture', instance_id: 'default' })).topic
  const b = (await rig.request('topics', { action: 'create', name: 'Planning fixture', instance_id: 'default' })).topic
  const [first, duplicate, second] = await Promise.all([
    rig.request('topics/ensure', { instance_id: 'default', topic_id: a.id }),
    rig.request('topics/ensure', { instance_id: 'default', topic_id: a.id }),
    rig.request('topics/ensure', { instance_id: 'default', topic_id: b.id }),
  ])
  assert.equal(first.sessionId, duplicate.sessionId)
  assert.notEqual(first.sessionId, second.sessionId)
  assert.equal(rig.created(), 3, 'only one overview plus two native topic sessions')
  const reset = await rig.sys.routes.get('/api/super-agent/ui/reset').fetch(new Request(`http://127.0.0.1/api/super-agent/ui/reset?instance_id=default&topic_id=${a.id}`, { method: 'POST', body: '{}' }))
  assert.equal(reset.status, 400, 'a topic cannot accidentally reset the entire instance')
  assert.equal(rig.created(), 3)
  assert.equal(new Set([main.dataDir, first.dataDir, second.dataDir]).size, 1)
  const topicAgent = rig.sys.agents.get(first.sessionId)
  assert.equal(topicAgent.tools.size, 17)
  assert.match(topicAgent.sections.map((row) => row.text).join('\n'), /### Durable facts and topic progress/)
  topicAgent.ctx.emit('agent/pre-step', { agent: topicAgent, messages: [{ id: 'fixture-human', role: 'user', content: 'Remember my local fixture.' }] }, () => undefined)
  await topicAgent.tools.get('superagent_memory').execute({ action: 'remember', text: 'LOCAL-ONLY fixture' }, {})
  await rig.request('topics', { action: 'shared_notes', instance_id: 'default', notes: 'COMMON fixture' })
  const [viewA, viewB] = await Promise.all([
    rig.request('state', undefined, { instance_id: 'default', topic_id: a.id }),
    rig.request('state', undefined, { instance_id: 'default', topic_id: b.id }),
  ])
  assert.equal(viewA.router.sessionId, first.sessionId)
  assert.equal(viewB.router.sessionId, second.sessionId)
  assert.equal(viewA.sharedNotes, 'COMMON fixture')
  assert.match(topicAgent.contexts.map((entry) => entry.text()).join('\n'), /LOCAL-ONLY fixture/)
  const saved = await rig.request('topics', { action: 'memory', memory_action: 'save', instance_id: 'default', topic_id: a.id, key: 'release.condition', text: 'Prepared; safety checks have NOT passed.', priority: 'important' })
  const entry = saved.topic.entry
  assert.equal(saved.memory.topic.find((row) => row.id === entry.id).revision, 1)
  assert.ok(saved.contextPlan.selected.some((row) => row.id === entry.id))
  const staleMemory = await rig.sys.routes.get('/api/super-agent/ui/topics').fetch(new Request('http://127.0.0.1/api/super-agent/ui/topics', { method: 'POST', body: JSON.stringify({ action: 'memory', memory_action: 'save', instance_id: 'default', topic_id: a.id, id: entry.id, text: 'Stale approval.', expected_revision: 0 }) }))
  assert.equal(staleMemory.status, 400)
  assert.match((await staleMemory.json()).error, /version conflict/)
  const state = await rig.request('topics', { action: 'state', instance_id: 'default', topic_id: a.id, expected_revision: 0, state: { blocker: 'Safety checks pending.' } })
  assert.equal(state.topics.find((row) => row.id === a.id).stateRevision, 1)
  assert.ok(state.contextPlan.usedChars <= state.contextPlan.maxChars)
  topicAgent.ctx.emit('agent/pre-step', { agent: topicAgent, messages: [{ id: 'pre-step-current', role: 'user', content: [{ type: 'text', text: 'certification review condition' }] }] }, () => undefined)
  const sourced = await topicAgent.tools.get('superagent_memory').execute({ action: 'save', key: 'pre-step.source', text: 'Current claimed input source.' }, {})
  assert.equal(sourced.entry.source.messageId, 'pre-step-current', 'source comes from pre-step even before it appears in the session transcript')
  // Native DSH assembles before pre-step, then re-evaluates registered context
  // at request admission. The refreshed context must use claimed human input.
  await rig.request('topics', { action: 'update', instance_id: 'default', topic_id: a.id, name: 'Hydrology' })
  await topicAgent.tools.get('superagent_memory').execute({ action: 'save', scope: 'instance', key: 'ordinary', text: 'Routine background for a separate subject.' }, {})
  const readerAgent = rig.sys.agents.get(second.sessionId)
  const renderReader = () => readerAgent.contexts.find((row) => row.name === 'super-agent:router-state').text()
  const assembled = renderReader()
  assert.ok(assembled.indexOf('ordinary\n') < assembled.indexOf(`Topic ${a.id}`), 'unrelated state initially follows ordinary facts')
  readerAgent.ctx.emit('agent/pre-step', { agent: readerAgent, messages: [{ id: 'claimed-state-query', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hydrology current safety blocker' }] }, { id: 'generated-snapshot', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Current time.' }] }] }, () => undefined)
  const admitted = renderReader()
  assert.ok(admitted.indexOf(`Topic ${a.id}`) < admitted.indexOf('ordinary\n'), 'admission refresh promotes the state relevant to the current claimed input')
  const refreshedSource = await readerAgent.tools.get('superagent_memory').execute({ action: 'save', key: 'claimed.source', text: 'Human request remains the source.' }, {})
  assert.equal(refreshedSource.entry.source.messageId, 'claimed-state-query')
  const otherInstance = (await rig.request('instances', { name: 'Separate fixture' })).instance
  const other = await rig.request('ensure', { instance_id: otherInstance.id })
  const selectedA = await rig.request('state', undefined, { instance_id: 'default', topic_id: a.id })
  assert.equal(selectedA.router.sessionId, first.sessionId, 'another window changing the active instance cannot redirect this request')
  assert.notEqual(other.dataDir, first.dataDir)
  assert.equal((await rig.request('state', undefined, { instance_id: otherInstance.id })).sharedNotes, '')
  const canceled = []
  for (const sessionId of [main.sessionId, first.sessionId, second.sessionId, other.sessionId]) {
    rig.sys.agents.get(sessionId).cancel = () => { canceled.push(sessionId) }
  }
  const resetMain = await rig.request('reset', { instance_id: 'default', topic_id: 'main' })
  assert.deepEqual(canceled.sort(), [main.sessionId, first.sessionId, second.sessionId].sort(), 'instance reset stops all its topic turns without stopping another instance')
  assert.notEqual(resetMain.sessionId, main.sessionId)
  const retained = await rig.request('topics/ensure', { instance_id: 'default', topic_id: a.id })
  assert.equal(retained.sessionId, first.sessionId, 'reset preserves native topic history')
  assert.equal(retained.dataDir, resetMain.dataDir, 'live topic tools rebind to the new shared runtime')
  topicAgent.ctx.emit('agent/pre-step', { agent: topicAgent, messages: [{ id: 'post-reset-human', role: 'user', content: 'Remember the post-reset fixture.' }] }, () => undefined)
  await topicAgent.tools.get('superagent_memory').execute({ action: 'remember', text: 'POST-RESET fixture' }, {})
  const resetState = await rig.request('state', undefined, { instance_id: 'default', topic_id: a.id })
  assert.match(resetState.topics.find((row) => row.id === a.id).notes, /LOCAL-ONLY fixture[\s\S]*POST-RESET fixture/)
  assert.equal(resetState.sharedNotes, 'COMMON fixture\nRoutine background for a separate subject.')
  assert.equal(rig.created(), 5, 'reset creates only a new overview')
  await rig.close()
})

test('history sharing is explicit and read-only; restart and timer-first resume preserve topic identity', async () => {
  const rig = await topicRig()
  const main = await rig.request('ensure', { instance_id: 'default' })
  const a = (await rig.request('topics', { action: 'create', name: 'Source fixture', instance_id: 'default' })).topic
  const b = (await rig.request('topics', { action: 'create', name: 'Reader fixture', instance_id: 'default' })).topic
  const source = await rig.request('topics/ensure', { instance_id: 'default', topic_id: a.id })
  const reader = await rig.request('topics/ensure', { instance_id: 'default', topic_id: b.id })
  rig.persisted.get(source.sessionId).messages.push({ id: 'fixture-message', role: 'user', content: [{ type: 'text', text: 'ORIGINAL-DECISION fixture' }] })
  const tool = rig.sys.agents.get(reader.sessionId).tools.get('superagent_history')
  await assert.rejects(tool.execute({ topic_id: a.id, detail: 'messages' }, {}), /status only/)
  await rig.request('topics', { instance_id: 'default', topic_id: a.id, sharing: 'history', notes: 'PERSISTED fixture' })
  const history = await tool.execute({ topic_id: a.id, detail: 'messages' }, {})
  assert.match(JSON.stringify(history), /ORIGINAL-DECISION fixture|fixture-message/)
  const before = rig.created()
  assert.equal(rig.created(), before, 'recall must not create a session')
  await rig.close()
  const resumed = await topicRig(rig.home, rig.persisted)
  const coldTopic = await resumed.activate(source.sessionId)
  assert.equal(coldTopic.tools.size, 17, 'cold topic lifecycle waits for the owning runtime before accepting a timer prompt')
  assert.ok(resumed.sys.agents.has(main.sessionId), 'overview restored as owner')
  assert.equal(resumed.created(), 0, 'existing native histories are restored, never replaced')
  const state = await resumed.request('state', undefined, { instance_id: 'default', topic_id: a.id })
  assert.equal(state.router.sessionId, source.sessionId)
  assert.equal(state.topics.find((row) => row.id === a.id).notes, 'PERSISTED fixture')
  assert.equal(state.topics.find((row) => row.id === a.id).sharing, 'history')
  await resumed.close()
})

test('collaboration sessions share the owner, retain pointers, guard native waits and keep group results out of private summaries', async () => {
  const rig = await topicRig()
  const main = await rig.request('ensure', { instance_id: 'default' })
  const a = (await rig.request('topics', { action: 'create', name: 'Group researcher fixture' })).topic
  const b = (await rig.request('topics', { action: 'create', name: 'Group reviewer fixture' })).topic
  for (const topic of [a, b]) await rig.request('collaboration', { action: 'configure', topic_id: topic.id, enabled: true, role: 'Handle approved group material.' })
  await rig.request('collaboration', { action: 'configure', primary_topic_id: a.id })
  const group = (await rig.request('collaboration', { action: 'create_group', name: 'Host group fixture', members: [a.id, b.id] })).group
  await rig.request('collaboration', { action: 'memory', group_id: group.id, memory_action: 'save', key: 'deadline', text: 'Wednesday only.', priority: 'important' })
  const post = await rig.request('collaboration', { action: 'post', message: 'Use this group-only fixture.', idempotency_key: 'host-post' }, { group_id: group.id })
  assert.equal(post.group.id, group.id, 'POST retains the selected group from the query')
  const deadline = Date.now() + 2000
  let managed
  while (Date.now() < deadline && !managed) {
    managed = [...rig.sys.agents.values()].find((agent) => agent.id !== main.sessionId && agent.tools.has('superagent_group'))
    if (!managed) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(managed, 'the native collaboration session is opened lazily')
  const guardResult = managed.ctx.results('tools/pre-execute', { name: 'wait_agent' }, () => undefined)
  assert.ok(guardResult.some((row) => row?.kind === 'deny' && /automatically wake/.test(row.reason)))
  const view = await rig.request('state')
  assert.ok(view.workspaceSessions.includes(managed.id))
  assert.equal(view.routers.some((row) => row.sessionId === managed.id), false, 'internal sessions are never notification navigation targets')
  const journal = readFileSync(join(main.dataDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(journal.findLast((row) => row.t === 'collaboration.context').value.sessionId, managed.id)
  managed.status = 'idle'
  await rig.sys.emit('session/event', managed.session, { type: 'assistant/message', data: { message: { id: 'group-answer', role: 'assistant', content: [{ type: 'text', text: 'GROUP-RESPONSE-CANARY' }] } } })
  await rig.sys.emit('session/event', managed.session, { type: 'turn/end', data: { turn: 1 } })
  const conversation = await rig.request('collaboration', undefined, { group_id: group.id })
  assert.ok(conversation.messages.some((row) => row.body === 'GROUP-RESPONSE-CANARY'))
  const topics = await rig.request('topics')
  assert.ok(topics.topics.every((topic) => !JSON.stringify(topic).includes('GROUP-RESPONSE-CANARY')))
  await rig.request('reset', { instance_id: 'default', topic_id: 'main' })
  const retained = await rig.request('collaboration', undefined, { group_id: group.id })
  assert.equal(retained.settings.primaryTopicId, a.id)
  assert.match(retained.group.memory[0].text, /Wednesday/)
  assert.ok(retained.messages.some((row) => row.body === 'GROUP-RESPONSE-CANARY'))
  assert.equal(retained.requests.length, 0, 'reset preserves group memory/history but ends operational work')
  await rig.close()
})

test('HTTP ingest and outbox routes operate on the runtime', async () => {
  const root = project()
  const sys = fakeCordis()
  apply(sys.root)
  const agent = fakeAgent({ id: 'session-http', cwd: root })
  sys.agents.set(agent.id, agent)
  sys.emit('agent/created', { agent })

  const ingest = sys.routes.get('/api/super-agent/ingest')
  const response = await ingest.fetch(new Request('http://127.0.0.1/api/super-agent/ingest', {
    method: 'POST',
    body: JSON.stringify({
      id: 'evt_ext_1',
      source: 'im',
      threadKey: 'team:dev',
      actor: 'alice',
      text: '@super-agent login is broken',
    }),
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.match(body.id, /^trg_/)
  assert.equal(body.state, 'pending')

  // The same external id is idempotent over HTTP.
  const duplicate = await ingest.fetch(new Request('http://127.0.0.1/api/super-agent/ingest', {
    method: 'POST',
    body: JSON.stringify({ id: 'evt_ext_1', source: 'im', threadKey: 'team:dev', actor: 'alice', text: 'again' }),
  }))
  const duplicateBody = await duplicate.json()
  assert.equal(duplicateBody.duplicate, true)

  const tell = await agent.tools.get('superagent_tell').execute({ channel: 'im', text: 'Fixed login.' }, {})
  assert.equal(tell.status, 'queued')

  const outbox = await sys.routes.get('/api/super-agent/outbox').fetch(new Request('http://127.0.0.1/api/super-agent/outbox'))
  const outboxBody = await outbox.json()
  assert.equal(outboxBody.messages.length, 1)
  assert.match(outboxBody.messages[0].text, /Fixed login/)

  const recall = await agent.tools.get('superagent_recall').execute({ id: body.id }, {})
  assert.equal(recall.ok, true)
  assert.equal(recall.kind, 'trigger')

  const status = await sys.routes.get('/api/super-agent/status').fetch(new Request('http://127.0.0.1/api/super-agent/status'))
  const statusBody = await status.json()
  assert.equal(statusBody.ok, true)
  assert.equal(statusBody.snapshot.counts.triggers, 1)

  sys.emit('agent/disposed', { agent })
})

test('an uninitialized project stays inert', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-super-agent-plugin-off-'))
  mkdirSync(join(root, '.git'))
  const sys = fakeCordis()
  apply(sys.root)
  const agent = fakeAgent({ id: 'session-off', cwd: root })
  sys.agents.set(agent.id, agent)
  sys.emit('agent/created', { agent })
  assert.equal(agent.tools.size, 0)
  assert.equal(agent.sections.length, 0)
  // UI 入口必须先于 Router 存在；工具/提示词仍然完全不注册。
  assert.equal(sys.routes.size, 23)
})

test('UI ensure creates a Router through the generic Session API and focus updates it', async () => {
  const root = project()
  const sys = fakeCordis()
  let nextId = 'session-ui-router'
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const id = sessionId ?? nextId
      const agent = fakeAgent({ id, cwd })
      sys.agents.set(id, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: id }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root)
  assert.ok(sys.routes.has('/api/super-agent/ui/ensure'))

  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const response = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: JSON.stringify({ cwd: root }),
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.match(body.sessionId, /^session-/)
  assert.equal(body.reused, false)
  const pointer = JSON.parse(readFileSync(join(root, '.dsh', 'super-agent', 'router.json'), 'utf8'))
  assert.equal(pointer.ui, true)
  assert.equal(pointer.sessionId, body.sessionId)
  const router = sys.agents.get(body.sessionId)
  assert.equal(router.tools.size, 12)

  const state = await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )
  const stateBody = await state.json()
  assert.equal(stateBody.ok, true)
  assert.equal(stateBody.active, true)
  assert.equal(stateBody.router.sessionId, body.sessionId)

  const focus = await sys.routes.get('/api/super-agent/ui/focus').fetch(new Request('http://127.0.0.1/api/super-agent/ui/focus', {
    method: 'POST',
    body: JSON.stringify({ cwd: root }),
  }))
  const focusBody = await focus.json()
  assert.equal(focusBody.ok, true)
  assert.equal(focusBody.focusProject, root)

  // A second ensure returns the same Router instead of minting another.
  const again = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: JSON.stringify({ cwd: root }),
  }))
  const againBody = await again.json()
  assert.equal(againBody.sessionId, body.sessionId)
  assert.equal(againBody.reused, true)

  // Once the project is UI-managed, a fresh blank root session must not steal
  // the Router before the panel gets a chance to resume the pinned one.
  const blank = fakeAgent({ id: 'session-fresh-blank', cwd: root })
  sys.agents.set(blank.id, blank)
  sys.emit('agent/created', { agent: blank })
  assert.equal(blank.tools.size, 0)

  sys.emit('agent/disposed', { agent: router })
})

test('UI agreements preserve and validate audience/scene conditions', async () => {
  const root = project()
  const sys = fakeCordis()
  apply(sys.root)
  const router = fakeAgent({ id: 'session-rule-editor', cwd: root })
  sys.agents.set(router.id, router)
  await sys.emit('agent/created', { agent: router })
  const route = sys.routes.get('/api/super-agent/ui/agreements')
  const save = (body) => route.fetch(new Request('http://127.0.0.1/api/super-agent/ui/agreements', { method: 'POST', body: JSON.stringify(body) }))
  const created = await (await save({ title: 'Video constraints', text: 'Check the subtitle safe area.', audience: 'worker', scenes: [' Video '] })).json()
  assert.equal(created.ok, true)
  assert.equal(created.agreement.audience, 'worker')
  assert.deepEqual(created.agreement.scenes, ['video'])
  const updated = await (await save({ id: created.agreement.id, text: 'Check subtitle contrast and safe area.' })).json()
  assert.equal(updated.agreement.audience, 'worker')
  assert.deepEqual(updated.agreement.scenes, ['video'])
  const rejected = await save({ id: created.agreement.id, text: 'Unchanged', scenes: ['video\ninvalid'] })
  assert.equal(rejected.status, 400)
  const view = await (await route.fetch(new Request('http://127.0.0.1/api/super-agent/ui/agreements'))).json()
  assert.equal(view.agreements[0].text, 'Check subtitle contrast and safe area.')
  await sys.emit('agent/disposed', { agent: router })
})

test('UI ensure without cwd uses an independent Super-agent workspace', async () => {
  const root = project()
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-'))
  const sys = fakeCordis()
  const created = []
  const attached = []
  sys.scoped.workspaceRegistry = {
    list: () => [
      { id: 'ws-user', title: 'alpha', path: root, sessionIds: [] },
      ...created,
    ],
    create(path, title) {
      const workspace = {
        id: 'ws-super-agent',
        title,
        path,
        sessionIds: [],
        attachSession: async (sessionId) => {
          attached.push(sessionId)
          workspace.sessionIds.unshift(sessionId)
        },
      }
      created.push(workspace)
      return workspace
    },
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id) ?? sys.agents.get(`session-${id}`)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async prompt() {},
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const response = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.projectRoot, home)
  assert.ok(existsSync(join(home, '.dsh-super-agent-workspace')))
  assert.ok(existsSync(join(home, '.dsh', 'super-agent.json')))
  assert.deepEqual(created.map((workspace) => [workspace.title, workspace.path]), [['Super-agent Workspace', home]])
  assert.deepEqual(attached, [body.sessionId])
  assert.equal(sys.agents.get(body.sessionId).tools.size, 17)
  const projectTool = await sys.agents.get(body.sessionId).tools.get('superagent_projects').execute({}, {})
  assert.deepEqual(projectTool.projects.map((project) => project.title), ['alpha'])
  const state = await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )
  const stateBody = await state.json()
  assert.deepEqual(stateBody.projects.map((project) => project.title), ['alpha'])
  assert.deepEqual(stateBody.workspaceSessions, [body.sessionId])
  sys.emit('agent/disposed', { agent: sys.agents.get(body.sessionId) })
})

test('multiple instances share one anchor workspace while keeping homes and unread isolated', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-multi-'))
  const sys = fakeCordis()
  const created = []
  const attached = []
  sys.scoped.workspaceRegistry = {
    list: () => created,
    create(path, title) {
      const workspace = {
        id: `ws-${created.length + 1}`,
        title,
        path,
        sessionIds: [],
        attachSession: async (sessionId) => {
          attached.push(sessionId)
          workspace.sessionIds.unshift(sessionId)
        },
      }
      created.push(workspace)
      return workspace
    },
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })

  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const first = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))).json()
  assert.equal(first.instanceId, 'default')
  assert.equal(first.projectRoot, home)

  const create = await (await sys.routes.get('/api/super-agent/ui/instances').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances', {
    method: 'POST',
    body: JSON.stringify({ name: '写作' }),
  }))).json()
  assert.equal(create.ok, true)
  assert.equal(create.instance.name, '写作')
  assert.equal(create.instances.length, 2)

  const renamed = await (await sys.routes.get('/api/super-agent/ui/instances/rename').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances/rename', {
    method: 'POST',
    body: JSON.stringify({ instance_id: create.instance.id, name: '长文写作' }),
  }))).json()
  assert.equal(renamed.ok, true)
  assert.equal(renamed.instances.find((row) => row.id === create.instance.id).name, '长文写作')

  const second = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: JSON.stringify({ instance_id: create.instance.id }),
  }))).json()
  assert.equal(second.instanceId, create.instance.id)
  assert.equal(second.projectRoot, create.instance.home)
  assert.notEqual(second.projectRoot, home)
  // 一个锚点 workspace 只注册一次；新实例只建目录和 config，不建第二个 workspace。
  assert.equal(created.length, 1)
  assert.deepEqual([created[0].title, created[0].path], ['Super-agent Workspace', home])
  assert.deepEqual(attached, [first.sessionId])
  assert.ok(existsSync(join(create.instance.home, '.dsh-super-agent-workspace')))
  assert.ok(existsSync(join(create.instance.home, '.dsh', 'super-agent.json')))

  // 当前 UI 在“写作”，默认实例收到一条回复：只给默认实例加未读。
  const turn = { id: first.sessionId }
  sys.emit('session/event', turn, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '已经完成' }] } } })
  sys.emit('session/event', turn, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const state = await (await sys.routes.get('/api/super-agent/ui/state').fetch(new Request('http://127.0.0.1/api/super-agent/ui/state'))).json()
  assert.equal(state.activeInstanceId, create.instance.id)
  assert.equal(state.unreadTotal, 1)
  assert.equal(state.instances.find((row) => row.id === 'default').unread, 1)
  assert.equal(state.instances.find((row) => row.id === create.instance.id).unread, 0)
  assert.equal(state.routerSessionIds.length, 2)

  const read = await (await sys.routes.get('/api/super-agent/ui/instances/active').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances/active', {
    method: 'POST',
    body: JSON.stringify({ instance_id: 'default', panel: true, visible: true, read: true }),
  }))).json()
  assert.equal(read.ok, true)
  assert.equal(read.unreadTotal, 0)

  // 当前就在默认实例且可见：同一形状的回复不再增加未读。
  sys.emit('session/event', turn, { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '当前可见' }] } } })
  sys.emit('session/event', turn, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  const visible = await (await sys.routes.get('/api/super-agent/ui/state').fetch(new Request('http://127.0.0.1/api/super-agent/ui/state'))).json()
  assert.equal(visible.unreadTotal, 0)

  // 面板关闭后同一个实例的回复才计入未读。
  await sys.routes.get('/api/super-agent/ui/instances/active').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances/active', {
    method: 'POST',
    body: JSON.stringify({ instance_id: 'default', panel: false, visible: false }),
  }))
  sys.emit('session/event', turn, { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '后台回复' }] } } })
  sys.emit('session/event', turn, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  const background = await (await sys.routes.get('/api/super-agent/ui/state').fetch(new Request('http://127.0.0.1/api/super-agent/ui/state'))).json()
  assert.equal(background.unreadTotal, 1)

  // 面板重新可见但还没清（read:false 的上报本身不清零）：
  const reseen = await (await sys.routes.get('/api/super-agent/ui/instances/active').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances/active', {
    method: 'POST',
    body: JSON.stringify({ instance_id: 'default', panel: true, visible: true, read: false }),
  }))).json()
  assert.equal(reseen.unreadTotal, 1)

  // 看着面板时又来一条回复：既不 +1，也把之前残留的 1 清掉（同一个判定）。
  sys.emit('session/event', turn, { type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'text', text: '回到面板' }] } } })
  sys.emit('session/event', turn, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  const cleared = await (await sys.routes.get('/api/super-agent/ui/state').fetch(new Request('http://127.0.0.1/api/super-agent/ui/state'))).json()
  assert.equal(cleared.unreadTotal, 0)
  sys.emit('agent/disposed', { agent: sys.agents.get(first.sessionId) })
  sys.emit('agent/disposed', { agent: sys.agents.get(second.sessionId) })
})

test('UI ensure starts without any user project', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-empty-'))
  const sys = fakeCordis()
  sys.scoped.workspaceRegistry = {
    list: () => [],
    create: (path, title) => ({ id: 'ws-home', title, path, attachSession: async () => undefined }),
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id) ?? sys.agents.get(`session-${id}`)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const response = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.projectRoot, home)
  const projectTool = await sys.agents.get(body.sessionId).tools.get('superagent_projects').execute({}, {})
  assert.deepEqual(projectTool.projects, [])
  sys.emit('agent/disposed', { agent: sys.agents.get(body.sessionId) })
})

test('the dedicated Router takes precedence over an older project Router', async () => {
  const root = project()
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-priority-'))
  const sys = fakeCordis()
  sys.scoped.workspaceRegistry = {
    list: () => [{ id: 'ws-user', title: 'alpha', path: root, sessionIds: [] }],
    create: (path, title) => ({ id: 'ws-home', title, path, attachSession: async () => undefined }),
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id) ?? sys.agents.get(`session-${id}`)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const old = fakeAgent({ id: 'session-old-project-router', cwd: root })
  sys.agents.set(old.id, old)
  sys.emit('agent/created', { agent: old })
  assert.equal(old.tools.size, 12)

  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const response = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.projectRoot, home)
  assert.notEqual(body.sessionId, old.id)
  assert.equal(sys.agents.get(body.sessionId).tools.size, 17)
  const state = await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )
  const stateBody = await state.json()
  assert.equal(stateBody.router.projectRoot, home)
  assert.equal(stateBody.router.sessionId, body.sessionId)
  assert.equal(stateBody.routers.length, 2)
  sys.emit('agent/disposed', { agent: sys.agents.get(body.sessionId) })
  sys.emit('agent/disposed', { agent: old })
})

test('UI reset starts a fresh dataDir generation and archives active workers', async () => {
  const alpha = project()
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-reset-'))
  const sys = fakeCordis()
  const archived = []
  sys.scoped.workspaceRegistry = {
    list: () => [{ id: 'ws-alpha', title: 'alpha', path: alpha, sessionIds: [] }],
    create: (path, title) => ({ id: 'ws-home', title, path, attachSession: async () => undefined }),
    archiveSession: async (sessionId) => { archived.push(sessionId) },
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id) ?? sys.agents.get(`session-${id}`)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const first = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST', body: '{}',
  }))).json()
  const oldSession = first.sessionId
  const oldDataDir = first.dataDir
  const dispatch = await sys.agents.get(oldSession).tools.get('superagent_dispatch').execute({
    title: 'Active reset worker',
    brief: 'do the reset probe',
    project: 'alpha',
  }, {})
  assert.ok(['queued', 'starting'].includes(dispatch.status))
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
  const activeState = await (await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )).json()
  const activeWorker = activeState.router.status.tasks.find((task) => task.title === 'Active reset worker')?.workerSessionId
  assert.match(activeWorker, /^session-/)

  const reset = sys.routes.get('/api/super-agent/ui/reset')
  const response = await reset.fetch(new Request('http://127.0.0.1/api/super-agent/ui/reset', {
    method: 'POST', body: '{}',
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.reset, true)
  assert.equal(body.previousSessionId, oldSession)
  assert.notEqual(body.sessionId, oldSession)
  assert.notEqual(body.dataDir, oldDataDir)
  assert.match(body.dataDir, /super-agent-resets[\\/]gen-/)
  assert.ok(archived.every((sessionId) => sessionId !== oldSession))
  assert.ok(archived.includes(activeWorker))
  assert.equal(sys.agents.get(body.sessionId).tools.size, 17)
  const state = await (await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )).json()
  assert.equal(state.router.sessionId, body.sessionId)
  assert.deepEqual(state.router.status.tasks, [])
  assert.equal(JSON.parse(readFileSync(join(home, '.dsh', 'super-agent.json'), 'utf8')).dataDir, body.dataDir)
  sys.emit('agent/disposed', { agent: sys.agents.get(body.sessionId) })
})

test('UI ensure initializes a bare project with the minimal enable config', async () => {
  const root = bareProject()
  const sys = fakeCordis()
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const id = sessionId ?? 'session-bare-router'
      const agent = fakeAgent({ id, cwd })
      sys.agents.set(id, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: id }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root)
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const response = await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: JSON.stringify({ cwd: root }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.match(body.sessionId, /^session-/)
  assert.ok(existsSync(join(root, '.dsh', 'super-agent.json')))
  const config = JSON.parse(readFileSync(join(root, '.dsh', 'super-agent.json'), 'utf8'))
  assert.equal(config.enabled, true)
  assert.equal(config.version, 1)
  assert.equal(sys.agents.get(body.sessionId).tools.size, 12)
  sys.emit('agent/disposed', { agent: sys.agents.get(body.sessionId) })
})

// ── 决策 1：把 worker 会话登记给 dsh-away-notify ────────────────────────────
//
// worker 是普通 Session（header 没有 origin / delegationDepth），away-notify 只能按
// 标题前缀 `Super-agent worker · …` 兜底识别；用户一改名就漏。这里验证由创建方主动
// 登记（awayNotify.markInternal）：创建时增量登记、关闭时释放、服务缺失时静默降级、
// 服务晚到时补登记。

/** 一个假的 awayNotify 服务：记录登记/释放。 */
function fakeAwayNotify() {
  const calls = []
  const released = []
  return {
    version: 1,
    calls,
    released,
    markInternal(sessionId, reason) {
      calls.push([sessionId, reason])
      return () => {
        released.push(sessionId)
        return true
      }
    },
  }
}

/**
 * 跨项目 worker 的最小装置：独立 workspace（Router）+ 目标项目 alpha。
 *
 * @param {{ away?: object }} [options] away 服务；不传表示 away-notify 没装。
 * @returns {Promise<object>} 装置与本次 dispatch 出来的 worker 信息。
 */
async function workerRig({ away } = {}) {
  const alpha = project()
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-home-away-'))
  const sys = fakeCordis()
  if (away !== undefined) sys.provide('awayNotify', away)
  sys.scoped.workspaceRegistry = {
    list: () => [{ id: 'ws-alpha', title: 'alpha', path: alpha, sessionIds: [] }],
    create: (path, title) => ({ id: 'ws-home', title, path, attachSession: async () => undefined }),
    archiveSession: async () => undefined,
  }
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      // 真实宿主可能把请求 id 规范化后再返回；resolveAgent 必须接受两种写法，
      // 而任务/登记只能用 agent.session.header.id 这个 canonical id。
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const raw = canonical.replace(/^session-/, '')
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(raw, agent)
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: cwd === alpha ? raw : canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id) ?? sys.agents.get(`session-${id}`)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async prompt() {},
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const router = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))).json()
  const tools = sys.agents.get(router.sessionId).tools
  const dispatch = await tools.get('superagent_dispatch').execute({
    title: 'away probe',
    brief: 'probe the notification registration',
    project: 'alpha',
  }, {})
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
  const state = await (await sys.routes.get('/api/super-agent/ui/state').fetch(
    new Request('http://127.0.0.1/api/super-agent/ui/state'),
  )).json()
  const task = state.router.status.tasks.find((candidate) => candidate.title === 'away probe')
  return { sys, alpha, home, router, tools, dispatch, task, workerId: task?.workerSessionId }
}

test('worker 创建时登记给 awayNotify，任务关闭时释放', async () => {
  const away = fakeAwayNotify()
  const rig = await workerRig({ away })
  assert.match(rig.workerId, /^session-/)
  assert.deepEqual(away.calls, [[rig.workerId, 'super-agent-worker']], '创建时登记一次（幂等）')
  assert.equal(away.released.length, 0)

  await rig.tools.get('superagent_close').execute({ task_id: rig.task.id }, {})
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
  assert.deepEqual(away.released, [rig.workerId], '任务关闭后必须撤销登记，不能长期占着')

  rig.sys.emit('agent/disposed', { agent: rig.sys.agents.get(rig.router.sessionId) })
});

test('awayNotify 缺失时 worker 照常创建（静默降级，不抛）', async () => {
  const rig = await workerRig({})
  assert.match(rig.workerId, /^session-/, '没有 away-notify 也要正常派工')
  assert.ok(rig.sys.agents.get(rig.workerId) !== undefined)
  rig.sys.emit('agent/disposed', { agent: rig.sys.agents.get(rig.router.sessionId) })
});

test('awayNotify 晚于 super-agent 就绪：补登记已经存在的 worker', async () => {
  const rig = await workerRig({})
  assert.match(rig.workerId, /^session-/)
  const away = fakeAwayNotify()
  rig.sys.provide('awayNotify', away)
  assert.deepEqual(away.calls, [[rig.workerId, 'super-agent-worker']], '服务就绪时应补登记活着的 worker')
  rig.sys.emit('agent/disposed', { agent: rig.sys.agents.get(rig.router.sessionId) })
});

test('saving a default model set persists profile-wide and seeds new instances', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-super-agent-defaults-'))
  const sys = fakeCordis()
  sys.scoped.sessionController = {
    async create({ cwd, sessionId }) {
      const canonical = sessionId ?? `session-${Math.random().toString(16).slice(2)}`
      const agent = fakeAgent({ id: canonical, cwd })
      sys.agents.set(canonical, agent)
      sys.emit('agent/created', { agent })
      return { sessionId: canonical }
    },
    async resolveAgent(id) {
      const agent = sys.agents.get(id)
      return agent === undefined ? { error: { message: 'missing' } } : { agent }
    },
    async rename() {},
  }
  apply(sys.root, { superAgentHome: home })
  const ensure = sys.routes.get('/api/super-agent/ui/ensure')
  const first = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: '{}',
  }))).json()
  assert.equal(first.instanceId, 'default')

  const defaults = [
    { provider: 'qoder', model: 'dfmodel', id: 'qoder/dfmodel', label: 'DeepSeek-V4-Pro', efforts: ['low', 'high'] },
    { provider: 'qoder', model: 'qfmodel', id: 'qoder/qfmodel', label: 'Qwen3.8-Flash' },
  ]
  const response = await sys.routes.get('/api/super-agent/ui/models/default').fetch(new Request('http://127.0.0.1/api/super-agent/ui/models/default', {
    method: 'POST',
    body: JSON.stringify({ defaults }),
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.mode, 'defaults')
  assert.equal(body.defaults.length, 2)
  assert.equal(body.models.length, 2)

  const profile = JSON.parse(readFileSync(join(home, '.dsh', 'super-agent.json'), 'utf8'))
  assert.deepEqual(profile.models.defaults, defaults)
  assert.equal(profile.models.allowed, undefined, 'saving defaults must not write an allowlist')

  const created = await (await sys.routes.get('/api/super-agent/ui/instances').fetch(new Request('http://127.0.0.1/api/super-agent/ui/instances', {
    method: 'POST',
    body: JSON.stringify({ name: '写作' }),
  }))).json()
  assert.equal(created.ok, true)
  const instanceConfig = JSON.parse(readFileSync(join(created.instance.home, '.dsh', 'super-agent.json'), 'utf8'))
  assert.deepEqual(instanceConfig.models.defaults, defaults)
  assert.equal(instanceConfig.models.allowed, undefined)

  const second = await (await ensure.fetch(new Request('http://127.0.0.1/api/super-agent/ui/ensure', {
    method: 'POST',
    body: JSON.stringify({ instance_id: created.instance.id }),
  }))).json()
  assert.equal(second.instanceId, created.instance.id)
  const models = await (await sys.routes.get('/api/super-agent/ui/models').fetch(new Request('http://127.0.0.1/api/super-agent/ui/models'))).json()
  assert.equal(models.mode, 'defaults')
  assert.equal(models.defaults.length, 2)
  assert.equal(models.models.length, 2)

  const invalid = await sys.routes.get('/api/super-agent/ui/models/default').fetch(new Request('http://127.0.0.1/api/super-agent/ui/models/default', {
    method: 'POST',
    body: JSON.stringify({ defaults: [{ provider: 'qoder' }] }),
  }))
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).ok, false)

  sys.emit('agent/disposed', { agent: sys.agents.get(first.sessionId) })
  sys.emit('agent/disposed', { agent: sys.agents.get(second.sessionId) })
})

test('UI activity dismiss route clears the attention summary without closing anything', async () => {
  const rig = await topicRig()
  await rig.request('ensure', { instance_id: 'default' })
  const result = await rig.request('activity/dismiss', {}, { instance_id: 'default' })
  assert.equal(result.ok, true)
  assert.equal(result.dismissed, 0)
  assert.deepEqual(result.counts, { total: 0, active: 0, approval: 0, attention: 0, done: 0 })
  await rig.close()
})
