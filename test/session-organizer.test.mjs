import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { installAutoOrganizer } from '../src/host/index.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  assert.fail(message || 'timed out waiting for condition')
}

function makeHarness(analyze) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-organize-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  const calls = []
  if (analyze) {
    service.ai = {
      analyzeTurn: async (input) => {
        calls.push(input)
        return analyze(input, calls.length)
      },
    }
  }
  return {
    dir, store, space, service, calls,
    cleanup: () => {
      try { store.close() } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function analysis(nodes, edges = [], jobId = 'job_organize_fake') {
  return { data: { nodes, edges }, jobId, warnings: [] }
}

function makeEvents(turn, user = '请解释拉格朗日中值定理并给出条件和几何意义。', assistant = '拉格朗日中值定理说明区间内至少存在一点，使函数增量等于该点导数乘以区间长度。'.repeat(2)) {
  return [
    { type: 'turn/start', seq: 1, data: { turn } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: user } },
    { type: 'assistant/message', seq: 3, data: { message: { content: assistant } } },
    { type: 'turn/end', seq: 4, data: { turn, reason: { kind: 'completed' } } },
  ]
}

function makeOrganizerContext() {
  const listeners = []
  const logs = []
  const ctx = {
    on(event, listener) {
      assert.equal(event, 'session/event')
      listeners.push(listener)
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') return { presetForSession: session => session.preset }
      return undefined
    },
    logger: {
      info: message => logs.push(['info', String(message)]),
      warn: message => logs.push(['warn', String(message)]),
      error: message => logs.push(['error', String(message)]),
    },
  }
  return { ctx, listeners, logs }
}

test('sessions.organize accepts explicit text, counts implicit parents and reads session_meta titles', async () => {
  const h = makeHarness(() => analysis([
    { title: '拉格朗日中值定理', kind: 'concept', summary: '条件与结论', contentMarkdown: '内容', parentTitle: '微分中值定理' },
    { title: '辅助函数构造', kind: 'technique', summary: '构造方法', contentMarkdown: '' },
  ], [{ fromTitle: '辅助函数构造', toTitle: '拉格朗日中值定理', relation: 'related' }]))
  try {
    h.store.tagSession(h.space.id, 'sess-manual', ['数学'], '中值定理答疑')
    const result = await h.service.dispatch('sessions.organize', {
      spaceId: h.space.id, sessionId: 'sess-manual', turn: 7,
      text: '学生：请解释拉格朗日中值定理。\n导师：先验证闭区间连续、开区间可导。',
    })
    assert.equal(result.skipped, false)
    assert.equal(result.created, 3)
    assert.equal(result.sessionTitle, '中值定理答疑')
    assert.equal(result.turn, 7)
    assert.equal(result.jobId, 'job_organize_fake')
    assert.deepEqual(result.createdNodes.map(node => node.title), ['微分中值定理', '拉格朗日中值定理', '辅助函数构造'])
    assert.equal(result.createdNodes[0].implicit, true)
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].sessionTitle, '中值定理答疑')

    const nodes = h.store.listNodes(h.space.id, '')
    assert.equal(nodes.length, 3)
    const parent = h.store.findNodeByTitle(h.space.id, '微分中值定理', 'concept')
    const child = h.store.findNodeByTitle(h.space.id, '拉格朗日中值定理', 'concept')
    assert.ok(parent && child)
    assert.equal(child.parentId, parent.id)
    assert.equal(child.source?.sessionId, 'sess-manual')
    assert.equal(child.source?.sessionTitle, '中值定理答疑')
    assert.equal(child.source?.turn, 7)
    assert.equal(h.store.listEdges(h.space.id).length, 1)

    const audits = h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize')
    assert.equal(audits.length, 1)
    assert.match(audits[0].summary, /3 个/)
    assert.equal(audits[0].diff.created, 3)
    assert.deepEqual(audits[0].diff.nodes, ['微分中值定理', '拉格朗日中值定理', '辅助函数构造'])
    assert.deepEqual(audits[0].diff.implicitParents, ['微分中值定理'])
    assert.equal(audits[0].diff.source, 'manual')
    assert.equal(audits[0].diff.sessionTitle, '中值定理答疑')

    const repeated = await h.service.dispatch('sessions.organize', {
      spaceId: h.space.id, sessionId: 'sess-manual', turn: 7,
      text: '学生：换个写法的同一轮内容。\n导师：仍然只能整理一次。',
    })
    assert.equal(repeated.skipped, true)
    assert.equal(repeated.skippedReason, 'already-organized')
    assert.equal(repeated.created, 0)
    assert.deepEqual(repeated.createdNodes, [])
    assert.equal(repeated.auditId, result.auditId)
    assert.equal(h.calls.length, 1)
    assert.equal(h.store.listNodes(h.space.id, '').length, 3)
    assert.equal(h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize').length, 1)
  } finally {
    h.cleanup()
  }
})

test('sessions.organize requires explicit text and supports omitted ids and explicit title overrides', async () => {
  const h = makeHarness(() => analysis([]))
  try {
    await assert.rejects(
      () => h.service.dispatch('sessions.organize', { spaceId: h.space.id, sessionId: 'sess-no-text' }),
      error => error?.code === 'MISSING_SESSION_TEXT' && /text/.test(error.message),
    )
    assert.equal(h.calls.length, 0)

    const anonymous = await h.service.dispatch('sessions.organize', {
      spaceId: h.space.id, text: '学生：没有会话 id 的手动整理。\n导师：仍然可以整理。',
    })
    assert.equal(anonymous.skipped, false)
    assert.match(anonymous.sessionId, /^manual_[a-f0-9]{16}$/)
    assert.equal(anonymous.sessionTitle, '学习会话')
    assert.equal(anonymous.created, 0)
    assert.equal(h.calls.length, 1)

    h.store.tagSession(h.space.id, 'sess-title', [], '资料库中的真实标题')
    const overridden = await h.service.dispatch('sessions.organize', {
      spaceId: h.space.id, sessionId: 'sess-title', title: '本次手动标题', turn: 2,
      text: '学生：使用显式标题。\n导师：标题应该覆盖会话元数据。',
    })
    assert.equal(overridden.sessionTitle, '本次手动标题')
    assert.equal(h.calls[1].sessionTitle, '本次手动标题')
    assert.equal(
      h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize' && audit.diff.created === 0).length,
      2,
    )
  } finally {
    h.cleanup()
  }
})

test('concurrent manual organize calls for the same turn share one model call and one write', async () => {
  const h = makeHarness(async () => {
    await sleep(15)
    return analysis([
      { title: '并发整理子节点', kind: 'concept', summary: '', contentMarkdown: '', parentTitle: '并发整理父节点' },
    ])
  })
  try {
    const params = {
      spaceId: h.space.id, sessionId: 'sess-concurrent', turn: 3,
      text: '学生：同一轮并发提交。\n导师：只能整理一次。',
    }
    const [first, second] = await Promise.all([
      h.service.dispatch('sessions.organize', params),
      h.service.dispatch('sessions.organize', params),
    ])
    assert.equal(h.calls.length, 1)
    assert.equal(first.created, 2)
    assert.equal(second.created, 2)
    assert.equal(first.auditId, second.auditId)
    assert.equal(h.store.listNodes(h.space.id, '').length, 2)
    assert.equal(h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize').length, 1)
  } finally {
    h.cleanup()
  }
})

test('auto organizer retries transient failures, uses session_meta title, and does not rewrite a settled turn', async () => {
  let attempt = 0
  const h = makeHarness(() => {
    attempt += 1
    if (attempt < 3) throw new LearnError('AI_FAILED', `临时失败 ${attempt}`)
    return analysis([{ title: '自动整理知识点', kind: 'concept', summary: '由自动整理创建', contentMarkdown: '' }])
  })
  const { ctx, listeners, logs } = makeOrganizerContext()
  h.store.tagSession(h.space.id, 'sess-auto', [], '会话元数据标题')
  const events = makeEvents(5)
  const session = {
    id: 'sess-auto', preset: 'ds-learn-tutor',
    title: '不应优先使用的旧标题', header: { cwd: '', title: '不应优先使用的旧标题' },
    snapshotEvents: () => events,
  }
  const dispose = installAutoOrganizer(ctx, h.service, { debounceMs: 1, retryDelaysMs: [1, 2] })
  try {
    listeners[0](session, events.at(-1))
    await waitFor(
      () => h.calls.length >= 3 && logs.some(([, message]) => message.includes('auto organizer completed')),
      'auto organizer did not succeed after retries',
    )
    assert.equal(h.calls.length, 3)
    assert.equal(h.calls[0].sessionTitle, '会话元数据标题')
    assert.equal(h.calls[0].sessionId, 'sess-auto')
    assert.equal(h.calls[0].turn, 5)
    assert.ok(logs.some(([, message]) => message.includes('attempt 1/3 failed')))
    assert.ok(logs.some(([, message]) => message.includes('attempt 2/3 failed')))
    assert.ok(logs.some(([level, message]) => level === 'info' && message.includes('auto organizer completed')))
    const nodes = h.store.listNodes(h.space.id, '')
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].title, '自动整理知识点')
    assert.equal(nodes[0].source?.sessionTitle, '会话元数据标题')
    assert.equal(nodes[0].source?.turn, 5)
    const successAudits = h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize')
    assert.equal(successAudits.length, 1)
    assert.equal(successAudits[0].diff.sessionTitle, '会话元数据标题')

    listeners[0]({ ...session, snapshotEvents: () => [...events, { type: 'turn/end', seq: 20, data: { turn: 5, reason: { kind: 'completed' } } }] },
      { type: 'turn/end', seq: 20, data: { turn: 5, reason: { kind: 'completed' } } })
    await sleep(25)
    assert.equal(h.calls.length, 3, 'a duplicate turn-end event must not invoke the model again')
    assert.equal(h.store.listNodes(h.space.id, '').length, 1)
    assert.equal(h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize').length, 1)
  } finally {
    dispose()
    h.cleanup()
  }
})

test('auto organizer stops at two retries and writes one explicit failure audit for the turn', async () => {
  const h = makeHarness(() => {
    throw new LearnError('AI_FAILED', '固定失败')
  })
  const { ctx, listeners, logs } = makeOrganizerContext()
  h.store.tagSession(h.space.id, 'sess-fail', [], '失败会话')
  const events = makeEvents(9)
  const session = { id: 'sess-fail', preset: 'ds-learn-tutor', snapshotEvents: () => events }
  const dispose = installAutoOrganizer(ctx, h.service, { debounceMs: 1, retryDelaysMs: [1, 2] })
  try {
    listeners[0](session, events.at(-1))
    await waitFor(
      () => logs.some(([, message]) => message.includes('auto organizer failed after 3 attempts')),
      'auto organizer did not exhaust retries',
    )
    assert.equal(h.calls.length, 3)
    const audits = h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize.failed')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].diff.attempts, 3)
    assert.equal(audits[0].diff.errorCode, 'AI_FAILED')
    assert.match(audits[0].diff.error, /固定失败/)
    assert.equal(audits[0].diff.turn, 9)
    assert.equal(audits[0].diff.sessionTitle, '失败会话')
    assert.equal(audits[0].diff.source, 'auto')
    assert.equal(h.store.listNodes(h.space.id, '').length, 0)
    assert.equal(h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize').length, 0)
    assert.equal(logs.filter(([level]) => level === 'error').length, 1)

    listeners[0](session, { type: 'turn/end', seq: 30, data: { turn: 9, reason: { kind: 'completed' } } })
    await sleep(25)
    assert.equal(h.calls.length, 3, 'duplicate failed-turn events must not restart automatic retries')
    assert.equal(h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize.failed').length, 1)
  } finally {
    dispose()
    h.cleanup()
  }
})

test('auto organizer serializes different turns of the same session', async () => {
  let active = 0
  let maxActive = 0
  const h = makeHarness(async (input) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await sleep(15)
    active -= 1
    return analysis([{ title: `串行知识点 ${input.turn}`, kind: 'concept', summary: '', contentMarkdown: '' }])
  })
  const { ctx, listeners } = makeOrganizerContext()
  const dispose = installAutoOrganizer(ctx, h.service, { debounceMs: 1, retryDelaysMs: [] })
  try {
    const first = makeEvents(1)
    const second = makeEvents(2)
    listeners[0]({ id: 'sess-serial', preset: 'ds-learn-tutor', snapshotEvents: () => first }, first.at(-1))
    listeners[0]({ id: 'sess-serial', preset: 'ds-learn-tutor', snapshotEvents: () => second }, second.at(-1))
    await waitFor(() => h.store.listAudit(h.space.id, 100).filter(audit => audit.kind === 'ai.organize').length === 2, 'two turns were not organized')
    assert.equal(h.calls.length, 2)
    assert.equal(maxActive, 1)
    assert.equal(h.store.listNodes(h.space.id, '').length, 2)
  } finally {
    dispose()
    h.cleanup()
  }
})
