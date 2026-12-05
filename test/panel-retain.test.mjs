/**
 * panel-retain.test.mjs — 面板渲染会话时的 retain 形状。
 *
 * DSH 0.2.3 起，官方会话装配是 retain 引用按需保留的 facet，没有引用声明
 * `conversation` 时宿主只发布空装配：面板里的消息区全空（issue #5），而
 * composer、状态栏和「在会话中打开」都正常。这里钉住两件事：
 *   1. 面板自己的 retain 必须声明 conversation facet；
 *   2. 只为归属/通知的常驻 retain 不应声明它（否则每条 Router 会话都会一直折叠装配）。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClientBundle } from './client-bundle.mjs'

test('面板 retain 声明 conversation facet，来源仍是 PANEL_SOURCE', () => {
  const { __internals: internals } = loadClientBundle()
  const calls = []
  const reference = { release() {} }
  const sessions = {
    retain(sessionId, options) {
      calls.push({ sessionId, options })
      return reference
    },
  }

  assert.equal(internals.retainPanelSession(sessions, 'session-router'), reference)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'session-router')
  assert.equal(calls[0].options.source, 'superAgentUi')
  assert.deepEqual(calls[0].options.facets, { conversation: true })
})

test('旧宿主忽略 facets：同一调用在他们那里仍然是「来源 + 引用」', () => {
  const { __internals: internals } = loadClientBundle()
  // 0.2.2 及更早的 retain 只解构 source/signal，多传字段没有副作用。
  const legacyRetain = (sessionId, { source }) => ({ source, sessionId, release() {} })

  const reference = internals.retainPanelSession({ retain: legacyRetain }, 'session-legacy')
  assert.equal(reference.source, 'superAgentUi')
  assert.equal(reference.sessionId, 'session-legacy')
})

test('常驻 Router retain 只声明归属，不保留 conversation facet', () => {
  const { __internals: internals } = loadClientBundle()
  const calls = []
  internals.setRetainSessionsService({
    retain(sessionId, options) {
      calls.push({ sessionId, options })
      return { release() {} }
    },
  })

  internals.syncRouterRetains([{ sessionId: 'session-default-router', instanceId: 'default' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.source, 'superAgentUi')
  assert.equal(calls[0].options.facets, undefined, '常驻 retain 不渲染会话，不该一直折叠消息装配')
  internals.releaseAllRouterRetains()
})
