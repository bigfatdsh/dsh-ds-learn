import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeHarness(handler, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-ai-min-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  if (options.dailyAiLimit !== undefined) store.updateSettings({ dailyAiLimit: options.dailyAiLimit })
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const resolveCalls = []
  const streamCalls = []
  const llm = {
    resolveCallConfig: async (config) => {
      resolveCalls.push({ ...config })
      return options.resolve ? await options.resolve(config, resolveCalls.length) : { ...config }
    },
    stream: async function* (streamOptions) {
      const index = streamCalls.push(streamOptions) - 1
      const produced = handler(streamOptions, index, resolveCalls)
      if (produced && typeof produced[Symbol.asyncIterator] === 'function') {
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
      if (name === 'attachments') {
        return { saveImages: async (items) => items.map((item, i) => ({ id: `att-${i}`, name: item.name })) }
      }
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

function questionJson(extra = {}) {
  return JSON.stringify({
    questions: [
      {
        content: '1+1=?', type: 'numeric', answer: { value: 2 }, answerText: '2', sourceNumber: '1',
        explanation: '不应保留的解析', tags: ['不应保留'], difficulty: 5,
        ...extra,
      },
    ],
  })
}

function* stopStream(text, usage) {
  yield { type: 'text-delta', text }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

test('questions uses call-level off and persists the last usage, reasoning count and finish metadata', async () => {
  const thought = '先审题再作答'
  const text = questionJson()
  const h = makeHarness(function* () {
    yield { type: 'reasoning-delta', text: thought }
    yield { type: 'text-delta', text: text.slice(0, 20) }
    yield { type: 'reasoning-delta', text: '。' }
    yield { type: 'text-delta', text: text.slice(20) }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    // The last usage before finish must win, and unknown keys must be dropped.
    yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 55, ignoredField: 999 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'math.txt', sourceKind: 'text', text: '1+1=?',
      stage: 'questions', batchId: 'batch-1', runId: 'run-1',
    })
    assert.equal(h.resolveCalls.length, 1)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.selection.reasoningEffort, 'max', 'call override must not mutate global selection')
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 16000)
    assert.match(h.streamCalls[0].system, /"questions"/)
    assert.equal(res.data.questions.length, 1)
    assert.equal(res.data.questions[0].aiGenerated, false, 'a question extracted from source material is not an AI-generated variant')
    assert.equal(res.data.questions[0].explanation, '', 'forbidden model field must be ignored')
    assert.deepEqual(res.data.questions[0].tags, [])
    assert.deepEqual(res.data.nodes, [])
    assert.deepEqual(res.data.edges, [])
    assert.deepEqual(res.data.answerKeys, [])
    assert.equal(res.data.transcript, '')
    assert.equal(res.data.summary, '已提取 1 道题')

    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    const job = jobs[0]
    assert.equal(res.jobId, job.id)
    assert.equal(job.status, 'done')
    assert.equal(job.model, 'deepseek-account/deepseek-flash')
    assert.equal(job.params.batchId, 'batch-1')
    assert.equal(job.params.runId, 'run-1')
    assert.equal(job.params.stage, 'questions')
    assert.equal(job.params.maxTokens, 16000)
    assert.equal(job.params.reasoningEffort, 'off')
    assert.equal(job.params.reasoningEffortRequested, 'off')
    assert.equal(job.params.reasoningEffortFallback, false)
    assert.ok(job.params.inputPreview.startsWith('来源：math.txt'))
    assert.equal(job.result.ok, true)
    assert.equal(job.result.code, 'OK')
    assert.equal(job.result.finishKind, 'stop')
    assert.equal(job.result.maxTokens, 16000)
    assert.equal(job.result.reasoningEffort, 'off')
    assert.equal(job.result.reasoningEffortRequested, 'off')
    assert.equal(job.result.reasoningEffortFallback, false)
    assert.equal(job.result.partialChars, text.length)
    assert.equal(job.result.reasoningChars, thought.length + 1)
    assert.deepEqual(job.result.usage, {
      inputTokens: 120, outputTokens: 80, totalTokens: 200,
      cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 55,
    })
    assert.equal(Object.hasOwn(job.result.usage, 'ignoredField'), false)
    assert.ok(!JSON.stringify(job).includes(thought), 'reasoning text must never be persisted')
    const exposed = h.store.getAiJob(res.jobId)
    assert.equal(exposed.model, 'deepseek-account/deepseek-flash')
    assert.equal(exposed.stage, 'questions')
    assert.equal(exposed.batchId, 'batch-1')
    assert.equal(exposed.maxTokens, 16000)
    assert.equal(exposed.reasoningEffort, 'off')
    assert.equal(exposed.finishKind, 'stop')
    assert.equal(exposed.partialChars, text.length)
    assert.equal(exposed.reasoningChars, thought.length + 1)
    assert.deepEqual(exposed.usage, job.result.usage)
  } finally {
    h.cleanup()
  }
})

test('questions on page images stays one visual request and clamps sourcePage to the page', async () => {
  const text = JSON.stringify({
    questions: [
      { content: '第一题', type: 'fill', answer: { accepted: ['x'] }, answerText: 'x' },
      { content: '第二题', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: { choice: 'A' }, answerText: 'A', sourcePage: 99 },
    ],
  })
  const h = makeHarness(function* () { yield* stopStream(text, { inputTokens: 10, outputTokens: 5 }) })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'B1.pdf', sourceKind: 'file', text: '',
      pages: [{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'page-3.png', pageNumber: 3 }],
      window: { index: 2, total: 6 }, chunk: { index: 2, total: 6 }, stage: 'questions', batchId: 'batch-img', runId: 'run-img',
    })
    assert.equal(h.streamCalls.length, 1, 'questions must not trigger a repair request')
    const content = h.streamCalls[0].messages[0].content
    assert.equal(content[0].type, 'text')
    assert.equal(content[1].type, 'image')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(res.data.questions.length, 2)
    assert.equal(res.data.questions[0].sourcePage, 3, 'single-page default')
    assert.equal(res.data.questions[1].sourcePage, 3, 'out-of-range model page is clamped')
    assert.equal(res.data.questions[0].source.chunkIndex, 2)
    assert.deepEqual(res.data.nodes, [])
    assert.equal(res.data.summary, '已提取 2 道题')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].params.batchId, 'batch-img')
    assert.equal(jobs[0].params.stage, 'questions')
  } finally {
    h.cleanup()
  }
})

test('questions rejects a JSON object without questions and never repairs it', async () => {
  const bad = '{"summary":"没有题目数组"}'
  const h = makeHarness(function* () { yield* stopStream(bad, { inputTokens: 9 }) })
  try {
    let caught
    try {
      await h.ai.analyzeImport({
        spaceId: h.spaceId, sourceName: 'bad.txt', sourceKind: 'text', text: '不会成功',
        stage: 'questions', batchId: 'batch-bad', runId: 'run-bad',
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.match(caught.message, /questions/)
    assert.equal(h.streamCalls.length, 1, 'bad questions output must not be silently repaired')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(caught.details.jobId, jobs[0].id)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result.ok, false)
    assert.equal(jobs[0].result.code, 'AI_FAILED')
    assert.equal(jobs[0].result.finishKind, 'stop')
    assert.equal(jobs[0].result.partialChars, bad.length)
    assert.deepEqual(jobs[0].result.usage, { inputTokens: 9 })
    assert.equal(Object.hasOwn(jobs[0].result.usage, 'outputTokens'), false)
  } finally {
    h.cleanup()
  }
})

test('questions falls back to low only on explicit UNSUPPORTED_REASONING_EFFORT', async () => {
  const h = makeHarness(function* () {
    yield* stopStream(questionJson(), { inputTokens: 5 })
  }, {
    resolve: async (config) => {
      if (config.reasoningEffort === 'off') {
        const error = new Error('reasoning off is unsupported')
        error.code = 'UNSUPPORTED_REASONING_EFFORT'
        throw error
      }
      return { ...config }
    },
  })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'empty.txt', sourceKind: 'text', text: '没有题目',
      stage: 'questions', batchId: 'batch-low', runId: 'run-low',
    })
    assert.deepEqual(h.resolveCalls.map(call => call.reasoningEffort), ['off', 'low'])
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'low')
    assert.equal(res.data.questions.length, 1)
    assert.equal(res.data.summary, '已提取 1 道题')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].result.reasoningEffort, 'low')
    assert.equal(jobs[0].result.reasoningEffortRequested, 'off')
    assert.equal(jobs[0].result.reasoningEffortFallback, true)
    assert.equal(jobs[0].params.reasoningEffort, 'low')
    assert.equal(jobs[0].params.reasoningEffortFallback, true)
    assert.deepEqual(jobs[0].result.usage, { inputTokens: 5 })
    assert.equal(Object.hasOwn(jobs[0].result.usage, 'outputTokens'), false)
  } finally {
    h.cleanup()
  }
})

test('questions rejects empty or all-invalid normalized results as AI_EMPTY_QUESTIONS', async () => {
  const cases = [
    ['empty array', JSON.stringify({ questions: [] })],
    ['blank reason', JSON.stringify({ questions: [], noQuestionsReason: '   ' })],
    ['overlong reason', JSON.stringify({ questions: [], noQuestionsReason: '无'.repeat(201) })],
    ['all invalid', JSON.stringify({ questions: [
      { content: '', type: 'single' },
      { content: '只有一个选项', type: 'single', options: [{ key: 'A', text: '甲' }], answer: { choice: 'A' } },
    ] })],
  ]
  for (const [name, body] of cases) {
    const h = makeHarness(function* () { yield* stopStream(body, { inputTokens: 7 }) })
    try {
      let caught
      try {
        await h.ai.analyzeImport({
          spaceId: h.spaceId, sourceName: `${name}.txt`, sourceKind: 'text', text: '材料',
          stage: 'questions', batchId: 'batch-empty', runId: 'run-empty',
        })
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof LearnError, `${name}: should reject`)
      assert.equal(caught.code, 'AI_EMPTY_QUESTIONS')
      assert.match(caught.message, /没有从当前页\/块提取到可用题目/)
      assert.equal(h.streamCalls.length, 1, `${name}: must not be repaired`)
      const jobs = readJobs(h.store, h.spaceId)
      assert.equal(jobs.length, 1)
      assert.equal(caught.details.jobId, jobs[0].id)
      assert.equal(jobs[0].status, 'failed')
      assert.equal(jobs[0].result.ok, false)
      assert.equal(jobs[0].result.code, 'AI_EMPTY_QUESTIONS')
      assert.equal(jobs[0].result.finishKind, 'stop')
    } finally {
      h.cleanup()
    }
  }
})

test('questions accepts an explicit noQuestionsReason as a successful no-question page', async () => {
  const reason = '本页只有知识点目录与说明，没有题目。'
  const body = JSON.stringify({ questions: [], noQuestionsReason: reason })
  const h = makeHarness(function* () { yield* stopStream(body, { inputTokens: 8 }) })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'notes.txt', sourceKind: 'text', text: '本章要点：……',
      stage: 'questions', batchId: 'batch-none', runId: 'run-none',
    })
    assert.equal(h.streamCalls.length, 1, 'no-question page must not trigger a repair request')
    assert.match(h.streamCalls[0].system, /noQuestionsReason/)
    assert.match(h.streamCalls[0].messages[0].content[0].text, /noQuestionsReason/)
    assert.deepEqual(res.data.questions, [])
    assert.equal(res.data.summary, `本页未发现题目：${reason}`)
    assert.deepEqual(res.data.nodes, [])
    assert.deepEqual(res.data.edges, [])
    assert.deepEqual(res.data.answerKeys, [])
    assert.equal(res.data.transcript, '')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1, 'no-question page consumes exactly one model request')
    assert.equal(res.jobId, jobs[0].id)
    assert.equal(jobs[0].status, 'done')
    assert.equal(jobs[0].result.ok, true)
    assert.equal(jobs[0].result.code, 'OK')
    assert.equal(jobs[0].result.finishKind, 'stop')
  } finally {
    h.cleanup()
  }
})

test('questions rejects an all-invalid raw array even when noQuestionsReason is present', async () => {
  const body = JSON.stringify({
    questions: [
      { content: '', type: 'single' },
      { content: '只有一个选项', type: 'single', options: [{ key: 'A', text: '甲' }], answer: { choice: 'A' } },
    ],
    noQuestionsReason: '模型声称本页没有题目',
  })
  const h = makeHarness(function* () { yield* stopStream(body, { inputTokens: 8 }) })
  try {
    let caught
    try {
      await h.ai.analyzeImport({
        spaceId: h.spaceId, sourceName: 'invalid-with-reason.txt', sourceKind: 'text', text: '材料',
        stage: 'questions', batchId: 'batch-invalid-reason', runId: 'run-invalid-reason',
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_EMPTY_QUESTIONS')
    assert.equal(h.streamCalls.length, 1, 'all-invalid output must not be repaired')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(caught.details.jobId, jobs[0].id)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result.ok, false)
    assert.equal(jobs[0].result.code, 'AI_EMPTY_QUESTIONS')
  } finally {
    h.cleanup()
  }
})

test('questions falls back to the effort-free route default when low is also unsupported', async () => {
  const h = makeHarness(function* () {
    yield* stopStream(questionJson(), { inputTokens: 6 })
  }, {
    resolve: async (config) => {
      if (config.reasoningEffort === 'off' || config.reasoningEffort === 'low') {
        const error = new Error('reasoning is unsupported by this model')
        error.code = 'UNSUPPORTED_REASONING_EFFORT'
        throw error
      }
      assert.equal(Object.hasOwn(config, 'reasoningEffort'), false)
      return { ...config }
    },
  })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'plain.txt', sourceKind: 'text', text: '1+1=?',
      stage: 'questions', batchId: 'batch-default', runId: 'run-default',
    })
    assert.equal(h.resolveCalls.length, 3)
    assert.deepEqual(h.resolveCalls.map(call => call.reasoningEffort), ['off', 'low', undefined])
    assert.equal(Object.hasOwn(h.resolveCalls[2], 'reasoningEffort'), false)
    assert.equal(h.streamCalls.length, 1)
    assert.equal(Object.hasOwn(h.streamCalls[0], 'reasoningEffort'), false)
    assert.equal(res.data.questions.length, 1)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'done')
    assert.equal(jobs[0].result.reasoningEffort, undefined)
    assert.equal(jobs[0].result.reasoningEffortRequested, 'off')
    assert.equal(jobs[0].result.reasoningEffortFallback, true)
    assert.equal(jobs[0].params.reasoningEffortFallback, true)
    assert.equal(h.store.getAiJob(res.jobId).reasoningEffort, undefined)
  } finally {
    h.cleanup()
  }
})

test('non-UNSUPPORTED config errors do not trigger the effort fallback chain', async () => {
  const h = makeHarness(function* () {
    yield* stopStream(questionJson(), { inputTokens: 6 })
  }, {
    resolve: async () => { throw new Error('config service unavailable') },
  })
  try {
    let caught
    try {
      await h.ai.analyzeImport({
        spaceId: h.spaceId, sourceName: 'no-model.txt', sourceKind: 'text', text: '材料',
        stage: 'questions',
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_UNAVAILABLE')
    assert.equal(h.resolveCalls.length, 1)
    assert.equal(h.streamCalls.length, 0)
    assert.equal(readJobs(h.store, h.spaceId).length, 0)
  } finally {
    h.cleanup()
  }
})

test('explicit maxTokens is capped by resolved cfg.maxTokens for questions retries', async () => {
  const h = makeHarness(function* () {
    yield* stopStream(questionJson(), { inputTokens: 6 })
  }, {
    resolve: async config => ({ ...config, maxTokens: 8192 }),
  })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: 'dense.txt', sourceKind: 'text', text: '1+1=?',
      stage: 'questions', batchId: 'batch-cap', runId: 'run-cap', maxTokens: 32000,
    })
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].maxTokens, 8192, 'requested 32k must be capped by route limit')
    const job = readJobs(h.store, h.spaceId)[0]
    assert.equal(job.params.maxTokens, 8192)
    assert.equal(job.result.maxTokens, 8192)
    assert.equal(h.store.getAiJob(res.jobId).maxTokens, 8192)
  } finally {
    h.cleanup()
  }
})

test('questions truncation error carries usage, finishKind, partialText, reasoningChars and jobId', async () => {
  const partial = '{"questions":[{"content":"半截'
  const thought = '先看题'
  const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningTokens: 20 }
  const h = makeHarness(function* () {
    yield { type: 'reasoning-delta', text: thought }
    yield { type: 'text-delta', text: partial }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
    yield { type: 'usage', usage }
  })
  try {
    let caught
    try {
      await h.ai.analyzeImport({
        spaceId: h.spaceId, sourceName: 'truncated.txt', sourceKind: 'text', text: '材料',
        stage: 'questions', batchId: 'batch-trunc', runId: 'run-trunc', maxTokens: 1234,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].maxTokens, 1234)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(caught.details.jobId, jobs[0].id)
    assert.equal(caught.details.finishKind, 'max-tokens')
    assert.equal(caught.details.maxTokens, 1234)
    assert.equal(caught.details.partialText, partial)
    assert.equal(caught.details.reasoningChars, thought.length)
    assert.deepEqual(caught.details.usage, usage)
    assert.equal(caught.details.jobId, jobs[0].id)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result.ok, false)
    assert.equal(jobs[0].result.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(jobs[0].result.finishKind, 'max-tokens')
    assert.equal(jobs[0].result.maxTokens, 1234)
    assert.equal(jobs[0].result.reasoningEffort, 'off')
    assert.equal(jobs[0].result.partialChars, partial.length)
    assert.equal(jobs[0].result.partialText, partial)
    assert.equal(jobs[0].result.reasoningChars, thought.length)
    assert.deepEqual(jobs[0].result.usage, usage)
    assert.equal(jobs[0].params.batchId, 'batch-trunc')
    assert.equal(jobs[0].params.maxTokens, 1234)
    const exposed = h.store.getAiJob(jobs[0].id)
    assert.equal(exposed.finishKind, 'max-tokens')
    assert.equal(exposed.maxTokens, 1234)
    assert.equal(exposed.reasoningEffort, 'off')
    assert.equal(exposed.partialChars, partial.length)
    assert.equal(exposed.reasoningChars, thought.length)
    assert.deepEqual(exposed.usage, usage)
  } finally {
    h.cleanup()
  }
})

test('ordinary non-stop failure also persists finish metadata and usage', async () => {
  const h = makeHarness(function* () {
    yield { type: 'reasoning-delta', text: '想一想' }
    yield { type: 'text-delta', text: 'partial' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM', message: 'boom' } } }
  })
  try {
    let caught
    try {
      await h.ai.analyzeImport({ spaceId: h.spaceId, sourceName: 'fail.txt', sourceKind: 'text', text: '材料', stage: 'questions' })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].result.ok, false)
    assert.equal(jobs[0].result.code, 'AI_FAILED')
    assert.equal(jobs[0].result.finishKind, 'error')
    assert.deepEqual(jobs[0].result.usage, { inputTokens: 10, outputTokens: 5 })
    assert.equal(jobs[0].result.partialChars, 'partial'.length)
    assert.equal(jobs[0].result.reasoningChars, '想一想'.length)
    assert.equal(caught.details.jobId, jobs[0].id)
  } finally {
    h.cleanup()
  }
})

test('JSON repair is a second budgeted request with its own job, and success returns the last jobId', async () => {
  const longMarkdown = '# 讲义\n\n' + '有效内容。'.repeat(100)
  const h = makeHarness(function* (options, index) {
    if (index === 0) {
      yield* stopStream(JSON.stringify({ title: '短讲义', markdown: '太短' }), { inputTokens: 11, outputTokens: 2 })
      return
    }
    const assistant = options.messages.find(message => message.role === 'assistant')
    assert.ok(assistant)
    assert.ok(assistant.id, 'repair assistant message must carry a durable id')
    assert.deepEqual(assistant.source, {
      kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash',
    })
    assert.equal(assistant.content[0].type, 'text')
    assert.ok(String(assistant.content[0].text).length > 0)
    assert.ok(options.messages.some(message => message.role === 'user' && String(message.content[0].text).includes('输出不合格')))
    yield* stopStream(JSON.stringify({ title: '完整讲义', markdown: longMarkdown }), { inputTokens: 12, outputTokens: 100 })
  })
  try {
    const res = await h.ai.generateHandout({ spaceId: h.spaceId, title: '讲义', tag: '', corpus: '材料' })
    assert.equal(h.streamCalls.length, 2)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 2, 'each real model request must occupy its own ai_jobs row')
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result.code, 'AI_FAILED')
    assert.deepEqual(jobs[0].result.usage, { inputTokens: 11, outputTokens: 2 })
    assert.equal(jobs[1].status, 'done')
    assert.equal(jobs[1].result.ok, true)
    assert.deepEqual(jobs[1].result.usage, { inputTokens: 12, outputTokens: 100 })
    assert.equal(res.jobId, jobs[1].id, 'the returned jobId must be the last successful request')
  } finally {
    h.cleanup()
  }
})

test('a failed validation still starts a repair request even when dailyAiLimit is consumed', async () => {
  const h = makeHarness(function* () {
    yield* stopStream(JSON.stringify({ title: '短讲义', markdown: '太短' }), { inputTokens: 3, outputTokens: 1 })
  }, { dailyAiLimit: 1 })
  try {
    let caught
    try {
      await h.ai.generateHandout({ spaceId: h.spaceId, title: '讲义', tag: '', corpus: '材料' })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(h.streamCalls.length, 2)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 2, 'repair is an independent request and is not capped by dailyAiLimit')
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[1].status, 'failed')
    assert.equal(caught.details.jobId, jobs[1].id)
  } finally {
    h.cleanup()
  }
})

test('resolved cfg reasoningEffort stays authoritative over the inherited route value', async () => {
  const longMarkdown = '# 讲义\n\n' + '有效内容。'.repeat(100)
  const h = makeHarness(function* () {
    yield* stopStream(JSON.stringify({ title: '完整讲义', markdown: longMarkdown }), { inputTokens: 4, outputTokens: 8 })
  }, { resolve: async config => ({ ...config, reasoningEffort: 'low' }) })
  try {
    await h.ai.generateHandout({ spaceId: h.spaceId, title: '讲义', tag: '', corpus: '材料' })
    assert.equal(h.resolveCalls[0].reasoningEffort, 'max', 'no call-level override was supplied')
    assert.equal(h.streamCalls[0].reasoningEffort, 'low', 'route.reasoningEffort must not overwrite resolved cfg')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].params.reasoningEffort, 'low')
    assert.equal(jobs[0].result.reasoningEffort, 'low')
  } finally {
    h.cleanup()
  }
})

test('questions normalizes linear/plain math and bare LaTeX into renderable Markdown before persistence', async () => {
  const payload = JSON.stringify({
    questions: [
      {
        content: 'lim(x→0)(sin2x/(3x)+x sin(1/(3x)))=______。',
        type: 'fill',
        options: [{ key: 'A', text: String.raw`\frac{d}{dx}\int f(x)\mathrm{d}x=f(x)` }],
        answer: { accepted: ['2/3'] },
        answerText: '2/3，1/3',
        sourceNumber: '1',
      },
    ],
  })
  const h = makeHarness(function* () { yield* stopStream(payload, { inputTokens: 20, outputTokens: 20 }) })
  try {
    const res = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: '公式.pdf', sourceKind: 'file',
      text: '', chunk: { index: 0, total: 1 }, stage: 'questions', batchId: 'batch-math', runId: 'run-math',
    })
    const q = res.data.questions[0]
    assert.match(q.content, /^\$\\lim_\{x\\to 0\}/)
    assert.match(q.content, /\\underline\{\\qquad\}/)
    assert.equal(q.options?.[0]?.text, String.raw`$\frac{d}{dx}\int f(x)\mathrm{d}x=f(x)$`)
    assert.equal(q.answerText, '$2/3$，$1/3$')
    assert.deepEqual(q.answer?.accepted, ['2/3'], 'structured answer values used for grading must stay untouched')
    assert.equal(h.streamCalls.length, 1)
  } finally {
    h.cleanup()
  }
})

test('callJson ignores the legacy daily limit at dailyAiLimit=0 and around 454/500 historical job counts', async () => {
  for (const scenario of [{ limit: 0, preload: 0 }, { limit: 500, preload: 454 }]) {
    const h = makeHarness(function* () {
      yield* stopStream(questionJson(), { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    }, { dailyAiLimit: scenario.limit })
    try {
      for (let i = 0; i < scenario.preload; i++) {
        const job = h.store.createAiJob({ spaceId: h.spaceId, kind: 'legacy.preload', summary: `preload ${i}` })
        h.store.updateAiJob(job.id, { status: 'done' })
      }
      assert.equal(h.store.countAiJobsToday(), scenario.preload)
      const res = await h.ai.analyzeImport({
        spaceId: h.spaceId, sourceName: 'no-limit.txt', sourceKind: 'text', text: '1+1=?',
        stage: 'questions', batchId: `batch-no-limit-${scenario.limit}`, runId: 'run-no-limit',
      })
      assert.equal(res.data.questions.length, 1)
      assert.equal(h.streamCalls.length, 1)
      assert.equal(h.store.countAiJobsToday(), scenario.preload + 1)
    } finally {
      h.cleanup()
    }
  }
})
