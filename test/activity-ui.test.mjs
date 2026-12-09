/**
 * activity-ui.test.mjs — 活动栏的分页/计数/收起状态机。
 *
 * 浏览器半部不能跑完整 React 组件，所以把状态迁移抽成纯函数后用真实 bundle
 * 求值；这比断言源码里的正则更能保护行为。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadClientBundle } from './client-bundle.mjs'

const { __internals: internals } = loadClientBundle()
const {
  initialActivityList,
  activityListNext,
  activityListSummary,
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_DEFAULT_VISIBLE,
} = internals

test('activity UI defaults to six rows while the title counts the total', () => {
  assert.equal(ACTIVITY_PAGE_SIZE, 6)
  assert.equal(ACTIVITY_DEFAULT_VISIBLE, 6)
  const list = initialActivityList({ loaded: 6, total: 15 })
  const summary = activityListSummary(list)
  assert.equal(summary.total, 15)
  assert.equal(summary.shown, 6)
  assert.equal(summary.allLoaded, false)
  assert.equal(summary.canLoadMore, true)
  assert.equal(summary.collapsed, false)
})

test('show more appends a batch, shows loading, and ends at all loaded', () => {
  let list = initialActivityList({ loaded: 6, total: 15 })
  list = activityListNext(list, { type: 'more-start' })
  assert.equal(activityListSummary(list).loading, true)
  assert.equal(activityListSummary(list).canLoadMore, false, 'loading blocks a second click')

  list = activityListNext(list, { type: 'more-done', added: 6, loaded: 12, total: 15, hasMore: true })
  assert.equal(activityListSummary(list).shown, 12)
  assert.equal(activityListSummary(list).total, 15)
  assert.equal(activityListSummary(list).canLoadMore, true)

  list = activityListNext(list, { type: 'more-done', added: 3, loaded: 15, total: 15, hasMore: false })
  assert.equal(activityListSummary(list).shown, 15)
  assert.equal(activityListSummary(list).allLoaded, true)
  assert.equal(activityListSummary(list).canLoadMore, false)
  assert.equal(activityListSummary(list).total, 15)
})

test('collapse keeps the total and expand restores the default count, not all rows', () => {
  let list = initialActivityList({ loaded: 18, total: 126 })
  list = activityListNext(list, { type: 'more-done', added: 12, loaded: 18, total: 126, hasMore: true })
  assert.equal(activityListSummary(list).shown, 18)

  list = activityListNext(list, { type: 'collapse' })
  assert.equal(activityListSummary(list).collapsed, true)
  assert.equal(activityListSummary(list).total, 126)
  assert.equal(activityListSummary(list).canLoadMore, false)

  list = activityListNext(list, { type: 'expand' })
  const summary = activityListSummary(list)
  assert.equal(summary.collapsed, false)
  assert.equal(summary.total, 126)
  assert.equal(summary.shown, 6, 'expanding restores six rows instead of showing the entire cache')
  assert.equal(summary.canLoadMore, true)

  list = activityListNext(list, { type: 'more-start' })
  list = activityListNext(list, { type: 'more-fail' })
  assert.equal(activityListSummary(list).loading, false)
  assert.equal(activityListSummary(list).shown, 6)
})

test('a fully loaded list can reveal its cached rows again after collapse', () => {
  let list = initialActivityList({ loaded: 6, total: 15 })
  list = activityListNext(list, { type: 'more-done', added: 9, loaded: 15, total: 15, hasMore: false })
  assert.equal(activityListSummary(list).allLoaded, true)
  list = activityListNext(list, { type: 'collapse' })
  list = activityListNext(list, { type: 'expand' })
  assert.equal(activityListSummary(list).shown, 6)
  assert.equal(activityListSummary(list).canLoadMore, true)
  list = activityListNext(list, { type: 'reveal-more' })
  assert.equal(activityListSummary(list).shown, 12)
  list = activityListNext(list, { type: 'reveal-more' })
  assert.equal(activityListSummary(list).shown, 15)
  assert.equal(activityListSummary(list).allLoaded, true)
})

test('empty activity has no more button and a finished batch reports all loaded', () => {
  const empty = activityListSummary(initialActivityList({ loaded: 0, total: 0 }))
  assert.equal(empty.total, 0)
  assert.equal(empty.allLoaded, true)
  assert.equal(empty.canLoadMore, false)

  let list = initialActivityList({ loaded: 6, total: 6 })
  list = activityListNext(list, { type: 'more-done', added: 0, loaded: 6, total: 6, hasMore: false })
  assert.equal(activityListSummary(list).allLoaded, true)
  assert.equal(activityListSummary(list).canLoadMore, false)
})

test('activity summary lists only non-zero buckets in a stable order', () => {
  const { activitySummaryParts, DICT, format } = internals
  const t = (key) => DICT.zh[key] ?? key
  assert.deepEqual(activitySummaryParts({ total: 4, active: 1, approval: 1, attention: 0, done: 2 }, t), [
    format(t, 'activitySummaryActive', { n: 1 }),
    format(t, 'activitySummaryApproval', { n: 1 }),
    format(t, 'activitySummaryDone', { n: 2 }),
  ])
  assert.deepEqual(activitySummaryParts({ total: 0, active: 0, approval: 0, attention: 0, done: 0 }, t), [])
  assert.deepEqual(activitySummaryParts(undefined, t), [])
  assert.deepEqual(activitySummaryParts({ attention: 2 }, t), [format(t, 'activitySummaryAttention', { n: 2 })])
})

test('activity rows show the current step, approval reason and elapsed time only while live', () => {
  const { activityProgressLine, taskElapsedSeconds, formatElapsed, activityIsLive, DICT } = internals
  const t = (key) => DICT.zh[key] ?? key
  const working = { status: 'working', progress: { tool: 'bash', text: 'npm test' }, startedAt: 1_000 }
  assert.equal(activityProgressLine(working, t), 'bash: npm test')
  assert.equal(activityProgressLine({ status: 'starting', progress: { tool: 'read', text: 'src/app.js' } }, t), 'read: src/app.js')
  assert.equal(activityProgressLine({ status: 'idle', progress: { tool: 'bash', text: 'npm test' } }, t), '')
  assert.equal(activityProgressLine({ status: 'working' }, t), '')
  assert.equal(
    activityProgressLine({ status: 'blocked-approval', pendingApproval: { summary: 'npm publish' } }, t),
    '等待审批：npm publish',
  )

  assert.equal(activityIsLive('working'), true)
  assert.equal(activityIsLive('blocked-approval'), true)
  assert.equal(activityIsLive('idle'), false)

  assert.equal(taskElapsedSeconds({ startedAt: 1_000 }, 61_000), 60)
  assert.equal(taskElapsedSeconds({}, 61_000), undefined)
  assert.equal(taskElapsedSeconds({ startedAt: 'nope' }, 61_000), undefined)
  assert.equal(formatElapsed(9, t), '9 秒')
  assert.equal(formatElapsed(90, t), '1 分钟')
  assert.equal(formatElapsed(3_900, t), '1 小时 5 分')
})

test('the first-run starter is dismissed through storage and tolerates a blocked store', () => {
  const { starterDismissed, dismissStarter } = internals
  const data = new Map()
  const storage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
  }
  assert.equal(starterDismissed(storage), false)
  dismissStarter(storage)
  assert.equal(starterDismissed(storage), true)

  const blocked = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('blocked') },
  }
  assert.equal(starterDismissed(blocked), false)
  assert.doesNotThrow(() => dismissStarter(blocked))
})

test('the first-run starter only appears for a ready, empty, not-yet-used instance', () => {
  const { starterVisible } = internals
  const fresh = { ready: true, status: { activityTotal: 0, counts: { batches: 0 } }, error: '', hasSession: true, dismissed: false }
  assert.equal(starterVisible(fresh), true)
  assert.equal(starterVisible({ ...fresh, dismissed: true }), false)
  assert.equal(starterVisible({ ...fresh, hasSession: false }), false)
  assert.equal(starterVisible({ ...fresh, error: 'boom' }), false)
  assert.equal(starterVisible({ ...fresh, ready: false }), false)
  assert.equal(starterVisible({ ...fresh, status: undefined }), false)
  assert.equal(starterVisible({ ...fresh, status: { activityTotal: 2, counts: { batches: 0 } } }), false)
  assert.equal(starterVisible({ ...fresh, status: { activityTotal: 0, counts: { batches: 1 } } }), false)
  assert.equal(starterVisible({ ...fresh, status: {} }), true, 'missing counters default to zero')
})
