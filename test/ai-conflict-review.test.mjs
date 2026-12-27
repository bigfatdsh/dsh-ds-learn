import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeHarness(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-conflict-review-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const resolveCalls = []
  const streamCalls = []
  const llm = {
    resolveCallConfig: async (config) => {
      resolveCalls.push({ ...config })
      return { ...config }
    },
    stream: async function* (options) {
      const index = streamCalls.push(options) - 1
      const produced = handler(options, index)
      if (typeof produced === 'string') {
        yield { type: 'text-delta', text: produced }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else if (produced && typeof produced[Symbol.asyncIterator] === 'function') {
        for await (const chunk of produced) yield chunk
      } else if (produced && typeof produced[Symbol.iterator] === 'function') {
        for (const chunk of produced) yield chunk
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      if (name === 'llm') return llm
      return undefined
    },
  }
  return {
    ai: new LearnAI(ctx, store, dir), store, spaceId: space.id, selection, resolveCalls, streamCalls,
    cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function readJobs(store, spaceId) {
  return store.db.prepare('SELECT rowid AS seq, * FROM ai_jobs WHERE space_id=? ORDER BY rowid ASC').all(spaceId).map(row => ({
    ...row,
    params: row.params ? JSON.parse(row.params) : {},
    result: row.result ? JSON.parse(row.result) : null,
  }))
}

test('reviewConflictingAnswers resolves valid answers, clears rejected attempts and attributes its job', async () => {
  const payload = JSON.stringify({
    resolutions: [
      {
        id: 'q1', resolved: true, answer: { choice: 'B' }, answerText: 'B',
        explanation: '复核后选 B', confidence: 1.3, reason: 'B 满足条件',
      },
      {
        id: 'q2', resolved: true, answer: { value: 42 },
        explanation: '计算得 42', confidence: 0.6,
      },
      {
        id: 'q3', resolved: false, answer: { reference: '不应保留' }, answerText: '不应保留',
        explanation: '仍不能确定', confidence: -2, reason: '缺少必要前提',
      },
      {
        id: 'q4', resolved: true, answer: { rubric: '关键步骤给分' }, answerText: '评分要点：关键步骤',
        explanation: '按评分要点给出', confidence: 0.9, reason: '参考旧评分要点',
      },
      { id: 'ghost', resolved: true, answer: { choice: 'A' }, answerText: 'A', confidence: 0.9 },
      { id: 'q1', resolved: false, reason: '重复 id 必须忽略', confidence: 0.1 },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.reviewConflictingAnswers({
      spaceId: h.spaceId,
      sourceName: '期中试卷.pdf',
      batchId: 'batch-conflict', runId: 'run-conflict',
      items: [
        {
          id: 'q1', content: '选择正确答案', type: 'single',
          options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }],
          subject: '数学',
          first: { answer: { choice: 'A' }, answerText: 'A', confidence: 0.9, reasoning: '候选 A 的推理', evidence: '证据 A' },
          second: { answer: { choice: 'B' }, answerText: 'B', confidence: 0.8, reasoning: '候选 B 的推理', evidence: '证据 B' },
          judgeReason: '裁判认为两份冲突',
        },
        {
          id: 'q2', content: '求数值', type: 'numeric', options: [], subject: '数学',
          first: { answer: { value: 40 }, answerText: '40', confidence: 0.7 },
          second: { answer: { value: 42 }, answerText: '42', confidence: 0.6 },
        },
        {
          id: 'q3', content: '证明结论', type: 'essay', options: [], subject: '数学',
          first: { answer: { reference: '证明一' }, answerText: '证明一', confidence: 0.8 },
          second: { answer: { reference: '证明二' }, answerText: '证明二', confidence: 0.8 },
        },
        {
          id: 'q4', content: '计算题', type: 'calculation', options: [], subject: '数学',
          first: { answer: { reference: '解一' }, answerText: '解一' },
          second: { answer: { reference: '解二' }, answerText: '解二' },
        },
      ],
    })
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.selection.reasoningEffort, 'max', 'conflict review must not mutate the user selection')
    assert.equal(h.streamCalls[0].maxTokens, 6000)

    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /judgeReason/)
    assert.match(prompt, /候选 A 的推理/)
    assert.match(h.streamCalls[0].system, /不得盲从任一候选/)
    assert.match(h.streamCalls[0].system, /两份候选都可能错误/)
    assert.match(h.streamCalls[0].system, /\$LaTeX\$/)
    assert.match(h.streamCalls[0].system, /resolved:false/)

    assert.deepEqual(res.data.map(row => row.id), ['q1', 'q2', 'q3', 'q4'])
    const [q1, q2, q3, q4] = res.data
    assert.equal(q1.resolved, true)
    assert.equal(q1.confidence, 1, 'confidence above 1 is clamped')
    assert.equal(q1.answer.choice, 'B')
    assert.equal(q1.answer.type, 'single')
    assert.equal(q1.answerText, 'B')
    assert.equal(q1.explanation, '复核后选 B')
    assert.equal(q1.reason, 'B 满足条件')

    assert.equal(q2.resolved, true, 'AI layer keeps sub-0.85 confidence for the service threshold')
    assert.equal(q2.confidence, 0.6)
    assert.equal(q2.answer.value, 42)
    assert.equal(q2.answerText, '42', 'missing answerText falls back to the normalized answer')
    assert.equal(q2.explanation, '计算得 42')

    assert.equal(q3.resolved, false)
    assert.equal(q3.confidence, 0, 'negative confidence is clamped')
    assert.equal(q3.answer, undefined)
    assert.equal(q3.answerText, undefined)
    assert.equal(q3.reason, '缺少必要前提')
    assert.equal(q3.explanation, '仍不能确定')

    assert.equal(q4.resolved, true)
    assert.equal(q4.answer.reference, '关键步骤给分')
    assert.equal(q4.answerText, '评分要点：关键步骤')
    assert.equal(q4.explanation, '按评分要点给出')

    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'question.conflict_review')
    assert.match(jobs[0].summary, /AI 复核答案冲突/)
    assert.equal(jobs[0].batch_id, 'batch-conflict')
    assert.equal(jobs[0].run_id, 'run-conflict')
    assert.equal(jobs[0].status, 'done')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
    assert.equal(jobs[0].params.maxTokens, 6000)
    assert.equal(res.jobId, jobs[0].id)
  } finally {
    h.cleanup()
  }
})

test('reviewConflictingAnswers filters unknown inputs, duplicate ids and invalid true resolutions', async () => {
  const payload = JSON.stringify({
    resolutions: [
      { id: 'q1', resolved: true, answer: { choice: 'B' }, answerText: 'B', explanation: '有效', confidence: 0.9 },
      { id: 'q2', resolved: true, answer: { accepted: [] }, answerText: '空答案', explanation: '无效', confidence: 0.9 },
      { id: 'q3', resolved: true, answer: { value: 'not-a-number' }, answerText: '无效数值', explanation: '无效', confidence: 0.9 },
      { id: 'qBad', resolved: true, answer: { reference: '未知题型答案' }, answerText: '未知题型答案', explanation: '无效', confidence: 0.9 },
      { id: 'ghost', resolved: false, reason: '未知 id', confidence: 0.2 },
      { id: 'q1', resolved: true, answer: { choice: 'C' }, answerText: 'C', explanation: '重复', confidence: 0.9 },
      { resolved: true, answer: { choice: 'A' }, confidence: 0.9 },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.reviewConflictingAnswers({
      spaceId: h.spaceId,
      items: [
        { id: 'q1', content: '选择', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] },
        { id: 'q2', content: '填空', type: 'fill', options: [] },
        { id: 'q3', content: '数值', type: 'numeric', options: [] },
        { id: 'qBad', content: '未知题型', type: 'proof', options: [] },
      ],
    })
    assert.deepEqual(res.data.map(row => row.id), ['q1'])
    assert.equal(res.data[0].answer.choice, 'B')
    assert.equal(h.streamCalls.length, 1)
    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /"id":"q1"/)
    assert.doesNotMatch(prompt, /"id":"qBad"/, 'unknown input type must not be sent or resolved')
  } finally {
    h.cleanup()
  }
})

test('reviewConflictingAnswers throws AI_FAILED when no returned resolution is valid and never retries', async () => {
  const payload = JSON.stringify({
    resolutions: [
      { id: 'q1', resolved: true, answer: { choice: 'Z' }, answerText: 'Z', explanation: '非法选项', confidence: 0.9 },
      { id: 'ghost', resolved: true, answer: { choice: 'A' }, answerText: 'A', confidence: 0.9 },
      { id: 'q1', resolved: 'yes', answer: { choice: 'A' }, answerText: 'A', confidence: 0.9 },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    let caught
    try {
      await h.ai.reviewConflictingAnswers({
        spaceId: h.spaceId,
        batchId: 'batch-invalid', runId: 'run-invalid',
        items: [{ id: 'q1', content: '选择', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(h.streamCalls.length, 1, 'invalid review output fails without a repair call')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].batch_id, 'batch-invalid')
    assert.equal(jobs[0].run_id, 'run-invalid')
    assert.match(jobs[0].summary, /AI 复核答案冲突/)
    assert.equal(jobs[0].result?.ok, false)
  } finally {
    h.cleanup()
  }
})

test('reviewConflictingAnswers scales maxTokens for six conflicts and accepts a bare resolutions array', async () => {
  const payload = JSON.stringify([
    { id: 'q1', resolved: false, reason: '缺少条件无法确定', confidence: 0.2 },
  ])
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.reviewConflictingAnswers({
      spaceId: h.spaceId,
      items: Array.from({ length: 6 }, (_, i) => ({
        id: `q${i + 1}`, content: `题目 ${i + 1}`, type: 'numeric', options: [],
      })),
    })
    assert.equal(res.data.length, 1)
    assert.equal(res.data[0].resolved, false)
    assert.equal(res.data[0].confidence, 0.2)
    assert.equal(res.data[0].answer, undefined)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 8400)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs[0].params.maxTokens, 8400)
    assert.equal(jobs[0].batch_id, null)
    assert.equal(jobs[0].run_id, null)
  } finally {
    h.cleanup()
  }
})
