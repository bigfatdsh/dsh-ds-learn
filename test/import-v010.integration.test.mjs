import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'
import { chunkSourceText } from '../src/host/chunking.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const b1Dir = path.join(here, 'fixtures', 'b1-pages')
const b1Manifest = JSON.parse(fs.readFileSync(path.join(b1Dir, 'manifest.json'), 'utf8'))
const b1Replay = JSON.parse(fs.readFileSync(path.join(b1Dir, 'protocol-replay.json'), 'utf8'))
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')
const TERMINAL = new Set(['preview_ready', 'preview', 'committed', 'undone', 'partial', 'blocked', 'failed', 'cancelled'])

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v010-integration-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, service,
    cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function longText() {
  return Array.from({ length: 18 }, (_, i) => `## 第 ${i + 1} 节\n\n` + `知识内容第 ${i + 1} 段。`.repeat(32)).join('\n\n')
}

function shortText() {
  return '## 单一分块\n\n' + '用于验证题目优先导入的分块文本。'.repeat(30)
}

function fakeQuestion(input, index) {
  const pageNumber = Number(input.pages?.[0]?.pageNumber)
  const label = Number.isFinite(pageNumber) ? `page-${pageNumber}` : `chunk-${index + 1}`
  const content = `v010-fake-${label}-q1`
  const question = {
    key: 'qAI1', spaceId: input.spaceId, content, type: 'short', options: [],
    answer: { type: 'short', reference: '测试用模拟参考答案' }, answerText: '测试用模拟参考答案',
    explanation: '', difficulty: 1, subject: '测试', tags: [], knowledgeTitles: [], knowledgeNodeIds: [],
    aiGenerated: true, selected: true, status: 'active', answerSource: 'material', answerStatus: 'ready',
    source: { kind: input.sourceKind ?? 'file', fileName: input.sourceName, chunkIndex: index, note: 'v0.10 fake questions' },
  }
  if (Number.isFinite(pageNumber)) {
    question.sourcePage = pageNumber
    question.source.page = pageNumber
  }
  return question
}

/**
 * Fake at the LearnAI boundary. It records one AI job row per attempted call so the
 * service's batch-call cap (which reads ai_jobs by batch_id) sees realistic accounting.
 * A global AI_BUDGET_EXCEEDED failure happens before a job would be created, like callJson.
 */
function makeQuestionsAi(store, options = {}) {
  const calls = []
  const forbidden = []
  let seq = 0
  const ai = {
    status: async () => ({ available: true, models: ['fake/provider'] }),
    analyzeImport: async (input) => {
      const index = input.chunk?.index ?? input.window?.index ?? 0
      const pages = input.pages ?? []
      const record = {
        seq: calls.length + 1,
        index,
        stage: input.stage,
        reasoningEffort: input.reasoningEffort,
        batchId: input.batchId,
        maxTokens: input.maxTokens,
        retryCount: input.retryCount,
        pages: pages.length,
        pageNumbers: pages.map(page => page.pageNumber),
        textLength: String(input.text ?? '').length,
      }
      calls.push(record)
      if (options.onCall) await options.onCall(record, input)
      const failure = options.failure ? options.failure(record, input) : null
      const budgetFailure = failure?.code === 'AI_BUDGET_EXCEEDED'
      if (store && input.batchId && !budgetFailure) {
        const job = store.createAiJob({
          spaceId: input.spaceId, kind: 'import.analyze', summary: `fake questions job ${record.seq}`,
          batchId: input.batchId, stage: input.stage,
        })
        store.updateAiJob(job.id, { status: failure ? 'failed' : 'done', error: failure?.message })
      }
      if (failure) throw failure
      const questions = options.questions ? options.questions(record, input) : [fakeQuestion(input, index)]
      record.questionContents = questions.map(q => q.content)
      seq += 1
      return {
        jobId: `fake-questions-job-${seq}`,
        data: { summary: `fake questions ${seq}`, nodes: [], edges: [], questions, answerKeys: [], transcript: '' },
      }
    },
  }
  for (const name of ['classifyDocument', 'answerQuestions', 'judgeAnswerAgreement', 'matchAnswerKeys', 'matchKnowledgeAnswers']) {
    ai[name] = async () => {
      forbidden.push(name)
      throw new Error(`v0.10 questions path must not call ${name}`)
    }
  }
  return { ai, calls, forbidden }
}

function queryImport(service, spaceId, jobId) {
  return service.dispatch('imports.job', { spaceId, jobId })
}

async function waitForJob(service, spaceId, jobId, predicate, timeoutMs = 10000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await queryImport(service, spaceId, jobId)
    if (predicate(last)) return last
    await sleep(10)
  }
  throw new Error(`import job timeout: ${JSON.stringify(last?.job ?? last)}`)
}

function waitForTerminal(service, spaceId, jobId) {
  return waitForJob(service, spaceId, jobId, state => TERMINAL.has(state.job?.status))
}

async function startText(service, spaceId, text, fileName = 'v010-text.md') {
  return service.dispatch('imports.start', { spaceId, text, fileName })
}

async function startPageImage(service, spaceId, fileName = 'page-0001.png') {
  const base64 = fs.readFileSync(path.join(b1Dir, fileName)).toString('base64')
  return service.dispatch('imports.start', { spaceId, fileName, mime: 'image/png', base64 })
}

async function retryWhenIdle(service, spaceId, jobId, timeoutMs = 4000) {
  const started = Date.now()
  while (true) {
    try {
      return await service.dispatch('imports.control', { spaceId, jobId, action: 'retry' })
    } catch (error) {
      if (error?.code === 'IMPORT_BUSY' && Date.now() - started < timeoutMs) {
        await sleep(10)
        continue
      }
      throw error
    }
  }
}

async function waitForRetryableReason(service, spaceId, jobId, reasonPattern, timeoutMs = 4000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await queryImport(service, spaceId, jobId)
    if (last.job.retryable === false && reasonPattern.test(String(last.job.retryReason ?? ''))) return last
    await sleep(10)
  }
  throw new Error(`retry blocker did not settle: ${JSON.stringify(last?.job)}`)
}

function makeAiHarness(responder) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v010-ai-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const streamCalls = []
  const savedImages = []
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model', reasoningEffort: 'high' }) }
      }
      if (name === 'llm') {
        return {
          resolveCallConfig: async (route) => ({
            ...route,
            ...(route.reasoningEffort === undefined ? { reasoningEffort: 'high' } : {}),
            maxTokens: 32000,
          }),
          stream: async function* (options) {
            streamCalls.push(options)
            for (const event of responder(options, streamCalls.length)) yield event
          },
        }
      }
      if (name === 'attachments') {
        return {
          saveImages: async (images) => {
            savedImages.push(images.map(image => ({ name: image.name, bytes: image.data.length, sha256: sha256(image.data) })))
            return images.map((image, index) => ({ id: `fake-att-${savedImages.length}-${index}`, name: image.name, mediaType: image.mediaType }))
          },
        }
      }
      return undefined
    },
  }
  const ai = new LearnAI(ctx, store, dir)
  const service = new LearnService(ctx, store, dir)
  service.ai = ai
  return {
    dir, store, ctx, ai, service, streamCalls, savedImages,
    cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

test('v0.10 questions-only pipeline: page and text imports each call analyzeImport once per chunk and persist done chunks', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const pageFake = makeQuestionsAi(store)
    service.ai = pageFake.ai
    const pageStart = await startPageImage(service, space.id)
    const pageDone = await waitForTerminal(service, space.id, pageStart.job.id)
    assert.equal(pageDone.job.status, 'preview_ready', JSON.stringify(pageDone.job))
    assert.equal(pageDone.job.inputMode, 'pages')
    assert.equal(pageFake.calls.length, 1)
    assert.equal(pageFake.calls[0].stage, 'questions')
    assert.equal(pageFake.calls[0].reasoningEffort, 'off')
    assert.equal(pageFake.calls[0].batchId, pageStart.job.id)
    assert.equal(pageFake.calls[0].pages, 1)
    assert.deepEqual(pageFake.calls[0].pageNumbers, [1])
    assert.deepEqual(pageFake.forbidden, [])
    assert.deepEqual(pageDone.preview.coverage, { totalChunks: 1, analyzedChunks: 1, failedChunks: [] })
    assert.equal(pageDone.job.progress.analyzedChunks, 1)
    assert.deepEqual(pageDone.job.progress.failedChunks, [])
    assert.deepEqual(pageDone.job.progress.blockedChunks, [])
    const pageRows = store.listImportChunks(pageStart.job.id)
    assert.equal(pageRows.length, 1)
    assert.equal(pageRows[0].status, 'done')
    assert.ok(pageRows[0].analysis)
    assert.ok(pageRows[0].analysis.includes('v010-fake-page-1-q1'))
    assert.deepEqual(pageDone.preview.questions.map(q => q.content), pageFake.calls[0].questionContents)

    const text = longText()
    const chunkCount = chunkSourceText(text).length
    assert.ok(chunkCount >= 3, 'fixture must yield multiple text chunks')
    const textFake = makeQuestionsAi(store)
    service.ai = textFake.ai
    const textStart = await startText(service, space.id, text)
    const textDone = await waitForTerminal(service, space.id, textStart.job.id)
    assert.equal(textDone.job.status, 'preview_ready', JSON.stringify(textDone.job))
    assert.equal(textFake.calls.length, chunkCount)
    assert.deepEqual(textFake.calls.map(call => call.index), Array.from({ length: chunkCount }, (_, i) => i))
    for (const call of textFake.calls) {
      assert.equal(call.stage, 'questions')
      assert.equal(call.reasoningEffort, 'off')
      assert.equal(call.batchId, textStart.job.id)
      assert.equal(call.maxTokens, 16000)
      assert.ok(call.textLength > 0)
      assert.equal(call.pages, 0)
    }
    assert.deepEqual(textFake.forbidden, [])
    assert.deepEqual(textDone.preview.coverage, { totalChunks: chunkCount, analyzedChunks: chunkCount, failedChunks: [] })
    assert.equal(textDone.preview.questions.length, chunkCount)
    assert.deepEqual(textDone.job.progress.failedChunks, [])
    assert.deepEqual(textDone.job.progress.blockedChunks, [])
    assert.equal(textDone.job.progress.callsUsed, chunkCount)
    const textRows = store.listImportChunks(textStart.job.id)
    assert.equal(textRows.length, chunkCount)
    assert.ok(textRows.every(row => row.status === 'done' && row.analysis))
    assert.deepEqual(textRows.map(row => row.status), Array.from({ length: chunkCount }, () => 'done'))
  } finally { cleanup() }
})

test('v0.10 partial import keeps successful questions, exposes failed/blocked chunk failures, and requires allowPartial to commit', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    assert.ok(chunkCount >= 3)
    const fake = makeQuestionsAi(store, {
      failure: (call) => {
        if (call.index === 1) return new LearnError('AI_OUTPUT_TRUNCATED', '模拟题目输出截断')
        if (call.index >= 2) return new LearnError('AI_FAILED', '模拟普通失败')
        return null
      },
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-partial.md')
    const partial = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(partial.job.status, 'partial', JSON.stringify(partial.job))
    assert.notEqual(partial.job.status, 'preview_ready')
    assert.ok(partial.preview, 'partial job must expose preview')
    assert.equal(fake.calls.length, chunkCount)
    assert.deepEqual(fake.forbidden, [])
    assert.deepEqual(partial.preview.questions.map(q => q.content), [fake.calls[0].questionContents[0]])
    assert.deepEqual(partial.preview.coverage, { totalChunks: chunkCount, analyzedChunks: 1, failedChunks: Array.from({ length: chunkCount - 1 }, (_, i) => i + 1) })
    const progress = partial.job.progress
    assert.equal(progress.analyzedChunks, 1)
    assert.deepEqual(progress.failedChunks, Array.from({ length: chunkCount - 1 }, (_, i) => i + 1))
    assert.ok(Array.isArray(progress.blockedChunks))
    const failureIndexes = [...new Set([
      ...(progress.failedChunks ?? []), ...(progress.blockedChunks ?? []),
      ...(progress.chunkFailures ?? []).map(f => f.index),
    ])].sort((a, b) => a - b)
    assert.deepEqual(failureIndexes, Array.from({ length: chunkCount - 1 }, (_, i) => i + 1))
    const byIndex = new Map((progress.chunkFailures ?? []).map(f => [f.index, f]))
    assert.equal(byIndex.get(1)?.code, 'AI_OUTPUT_TRUNCATED')
    assert.match(String(byIndex.get(1)?.message), /截断/)
    assert.equal(byIndex.get(2)?.code, 'AI_FAILED')
    assert.match(String(byIndex.get(2)?.message), /普通失败/)
    for (let i = 1; i < chunkCount; i++) {
      const row = store.listImportChunks(started.job.id).find(c => c.index === i)
      assert.notEqual(row?.status, 'done')
      assert.ok(['failed', 'blocked'].includes(row?.status), `unexpected failed row status: ${row?.status}`)
    }

    const fetched = await queryImport(service, space.id, started.job.id)
    assert.equal(fetched.job.status, 'partial')
    assert.ok(fetched.preview, 'imports.job must include preview for partial state')
    assert.equal(fetched.preview.questions.length, 1)

    const questionKeys = fetched.preview.questions.map(q => q.key)
    await assert.rejects(
      () => service.dispatch('imports.commit', { spaceId: space.id, batchId: started.job.id, selected: { questions: questionKeys, nodes: [], edges: [] } }),
      (error) => {
        assert.equal(error.code, 'IMPORT_INCOMPLETE')
        return true
      },
    )
    assert.equal(store.listQuestions(space.id).total, 0, 'rejected commit must not persist questions')

    const committed = await service.dispatch('imports.commit', {
      spaceId: space.id, batchId: started.job.id, allowPartial: true,
      selected: { questions: questionKeys, nodes: [], edges: [] },
    })
    assert.equal(committed.batch.status, 'committed')
    assert.equal(committed.created.questions.length, 1)
    const listed = store.listQuestions(space.id)
    assert.equal(listed.total, 1)
    assert.equal(listed.items[0].content, fake.calls[0].questionContents[0])
  } finally { cleanup() }
})

test('v0.10 global AI_BUDGET_EXCEEDED blocks a zero-success import and stops issuing chunk calls', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    const fake = makeQuestionsAi(store, {
      failure: () => new LearnError('AI_BUDGET_EXCEEDED', '模拟今日全局额度耗尽'),
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-budget-blocked.md')
    const finished = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(finished.job.status, 'blocked', JSON.stringify(finished.job))
    assert.ok(fake.calls.length <= chunkCount, 'must not retry or keep calling after budget exhaustion')
    assert.equal(fake.calls.length, 1, 'the budget failure must stop the loop before the next chunk')
    assert.equal(finished.job.progress.analyzedChunks, 0)
    assert.equal(finished.job.progress.budgetBlocked, true)
    assert.equal(finished.job.progress.budgetLimit, Math.max(3, chunkCount * 3))
    const blocked = finished.job.progress.blockedChunks ?? []
    assert.deepEqual(blocked, Array.from({ length: chunkCount }, (_, i) => i))
    const rows = store.listImportChunks(started.job.id)
    assert.ok(rows.every(row => row.status === 'blocked'), 'all unprocessed chunks should be marked blocked')
    assert.ok((finished.job.progress.chunkFailures ?? []).length >= 1)
    assert.ok((finished.job.progress.chunkFailures ?? []).some(f => /额度/.test(f.message)))
    assert.ok(finished.preview)
    assert.equal(finished.preview.coverage?.analyzedChunks, 0)
    await assert.rejects(
      () => service.dispatch('imports.commit', { spaceId: space.id, batchId: started.job.id }),
      error => ['IMPORT_NO_SUCCESS', 'IMPORT_INCOMPLETE'].includes(error.code),
    )
  } finally { cleanup() }
})

test('v0.10 global AI_BUDGET_EXCEEDED after a successful chunk ends in partial and preserves the successful question', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    const fake = makeQuestionsAi(store, {
      failure: (call) => call.index === 1 ? new LearnError('AI_BUDGET_EXCEEDED', '模拟全局额度耗尽') : null,
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-budget-partial.md')
    const finished = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(finished.job.status, 'partial', JSON.stringify(finished.job))
    assert.equal(fake.calls.length, 2, 'budget exhaustion at chunk 2 must stop before remaining chunks')
    assert.deepEqual(fake.calls.map(c => c.index), [0, 1])
    assert.equal(finished.job.progress.analyzedChunks, 1)
    assert.equal(finished.job.progress.budgetBlocked, true)
    assert.deepEqual(finished.job.progress.failedChunks, [])
    assert.deepEqual(finished.job.progress.blockedChunks, Array.from({ length: chunkCount - 1 }, (_, i) => i + 1))
    assert.ok(finished.preview)
    assert.deepEqual(finished.preview.questions.map(q => q.content), [fake.calls[0].questionContents[0]])
    assert.deepEqual(finished.preview.coverage, { totalChunks: chunkCount, analyzedChunks: 1, failedChunks: [] })
    const rows = store.listImportChunks(started.job.id)
    assert.equal(rows.find(row => row.index === 0)?.status, 'done')
    assert.ok(rows.filter(row => row.index >= 1).every(row => row.status === 'blocked'))
    const fetched = await queryImport(service, space.id, started.job.id)
    assert.equal(fetched.job.status, 'partial')
    assert.ok(fetched.preview)
  } finally { cleanup() }
})

test('v0.10 per-batch AI call cap max(3, chunks*3) stops repeated retries at 3n calls', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    const cap = Math.max(3, chunkCount * 3)
    assert.equal(cap, chunkCount * 3)
    const fake = makeQuestionsAi(store, {
      failure: () => new LearnError('AI_OUTPUT_TRUNCATED', '模拟每次都被截断'),
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-call-cap.md')
    const first = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'failed' && state.job.progress?.retryCount === 0)
    assert.equal(first.job.status, 'failed')
    assert.equal(first.job.progress.budgetLimit, cap)
    assert.equal(first.job.progress.callsUsed, chunkCount)
    assert.equal(fake.calls.length, chunkCount)
    assert.ok(fake.calls.every(call => call.maxTokens === 16000))
    assert.equal(first.job.retryable, true)

    await retryWhenIdle(service, space.id, started.job.id)
    const second = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'failed' && state.job.progress?.retryCount === 1)
    assert.equal(second.job.progress.callsUsed, chunkCount * 2)
    assert.equal(fake.calls.length, chunkCount * 2)
    assert.ok(fake.calls.slice(chunkCount, chunkCount * 2).every(call => call.maxTokens === 24000))
    assert.equal(second.job.retryable, true)

    await retryWhenIdle(service, space.id, started.job.id)
    const third = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'failed' && state.job.progress?.retryCount === 2)
    assert.equal(third.job.progress.budgetLimit, cap)
    assert.equal(third.job.progress.callsUsed, cap)
    assert.equal(third.job.progress.retryCount, 2, 'retryCount must never exceed 2')
    assert.equal(fake.calls.length, cap, `calls must stop exactly at the cap ${cap}`)
    assert.deepEqual(fake.calls.map(call => call.maxTokens), [
      ...Array.from({ length: chunkCount }, () => 16000),
      ...Array.from({ length: chunkCount }, () => 24000),
      ...Array.from({ length: chunkCount }, () => 32000),
    ])
    assert.equal(third.job.status, 'failed')
    assert.equal(third.job.retryable, false)
    assert.ok(String(third.job.retryReason).includes(`本批 AI 调用已达上限（已用 ${cap}/${cap} 次）`))
    assert.match(String(third.job.retryReason), /三档重试策略|16000\/24000\/32000/)

    const before = fake.calls.length
    const callsUsedAtCap = third.job.progress.callsUsed
    const retryCountAtCap = third.job.progress.retryCount
    await assert.rejects(
      () => retryWhenIdle(service, space.id, started.job.id),
      (error) => {
        assert.equal(error?.code, 'IMPORT_NOT_RETRYABLE')
        assert.ok(String(error.message).includes(`本批 AI 调用已达上限（已用 ${cap}/${cap} 次）`))
        assert.match(String(error.message), /三档重试策略|16000\/24000\/32000/)
        return true
      },
    )
    const after = await queryImport(service, space.id, started.job.id)
    assert.equal(fake.calls.length, before, 'retrying a capped batch must not make another AI call')
    assert.equal(after.job.status, 'failed')
    assert.equal(after.job.progress.callsUsed, callsUsedAtCap)
    assert.equal(after.job.progress.retryCount, retryCountAtCap)
    assert.equal(after.job.progress.retryCount, 2)
    assert.equal(after.job.retryable, false)
  } finally { cleanup() }
})

test('v0.10 dailyAiLimit=0 rejects start and retry as AI_DISABLED before any AI call', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    let fake = makeQuestionsAi(store)
    service.ai = fake.ai
    store.updateSettings({ dailyAiLimit: 0 })
    await assert.rejects(
      () => startText(service, space.id, shortText(), 'v010-zero-budget-start.md'),
      error => error?.code === 'AI_DISABLED' && /每日上限为 0/.test(String(error.message)),
    )
    assert.equal(fake.calls.length, 0, 'start must fail before calling analyzeImport')
    assert.equal(store.listAiJobs(space.id).length, 0)

    store.updateSettings({ dailyAiLimit: 30 })
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    fake = makeQuestionsAi(store, {
      failure: (call) => call.index >= 1 ? new LearnError('AI_OUTPUT_TRUNCATED', '模拟首轮失败') : null,
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-zero-budget-retry.md')
    const partial = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(partial.job.status, 'partial')
    const beforeCalls = fake.calls.length
    const beforeStatuses = store.listImportChunks(started.job.id).map(row => [row.index, row.status])
    store.updateSettings({ dailyAiLimit: 0 })
    const blockedView = await waitForRetryableReason(service, space.id, started.job.id, /每日上限|关闭|额度|预算/)
    assert.equal(blockedView.job.retryable, false)
    await assert.rejects(
      () => service.dispatch('imports.control', { spaceId: space.id, jobId: started.job.id, action: 'retry' }),
      error => error?.code === 'AI_DISABLED' && /每日上限为 0|关闭/.test(String(error.message)),
    )
    assert.equal(fake.calls.length, beforeCalls, 'retry must be rejected before consuming any AI call')
    assert.deepEqual(store.listImportChunks(started.job.id).map(row => [row.index, row.status]), beforeStatuses)
    assert.equal((await queryImport(service, space.id, started.job.id)).job.status, 'partial')
  } finally { cleanup() }
})

test('v0.10 dailyAiLimit>0 with all quota used rejects start and retry as AI_BUDGET_EXCEEDED without AI calls', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    store.updateSettings({ dailyAiLimit: 30 })
    const fake = makeQuestionsAi(store, {
      failure: (call) => call.index >= 1 ? new LearnError('AI_OUTPUT_TRUNCATED', '模拟首轮失败') : null,
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-exhausted-quota-partial.md')
    const partial = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(partial.job.status, 'partial')
    const used = store.getAiBudgetInfo(30).usedToday
    assert.ok(used > 0)
    assert.equal(used, chunkCount, 'every attempted fake chunk job counts toward today usage')
    store.updateSettings({ dailyAiLimit: used })
    const beforeCalls = fake.calls.length
    const beforeStatuses = store.listImportChunks(started.job.id).map(row => [row.index, row.status])
    const batchesBefore = store.listImportBatches(space.id).length

    await assert.rejects(
      () => startText(service, space.id, shortText(), 'v010-exhausted-quota-start.md'),
      error => error?.code === 'AI_BUDGET_EXCEEDED' && /已使用/.test(String(error.message)),
    )
    assert.equal(fake.calls.length, beforeCalls, 'start must fail before consuming an AI call')
    assert.equal(store.listImportBatches(space.id).length, batchesBefore, 'rejected start must not create a batch')

    const blockedView = await waitForRetryableReason(service, space.id, started.job.id, /已使用|额度|预算/)
    assert.equal(blockedView.job.retryable, false)
    await assert.rejects(
      () => service.dispatch('imports.control', { spaceId: space.id, jobId: started.job.id, action: 'retry' }),
      error => error?.code === 'AI_BUDGET_EXCEEDED' && /已使用/.test(String(error.message)),
    )
    assert.equal(fake.calls.length, beforeCalls, 'retry must be rejected before consuming any AI call')
    assert.deepEqual(store.listImportChunks(started.job.id).map(row => [row.index, row.status]), beforeStatuses)
    assert.equal((await queryImport(service, space.id, started.job.id)).job.status, 'partial')
  } finally { cleanup() }
})

test('v0.10 retry with a live handle rejects as IMPORT_BUSY without restarting work', async () => {
  const { store, service, cleanup } = makeEnv()
  let jobId
  let release = () => {}
  try {
    const space = store.ensureDefaultSpace()
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeQuestionsAi(store, {
      onCall: async () => { reachedResolve(); await gate },
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, shortText(), 'v010-busy.md')
    jobId = started.job.id
    await Promise.race([
      reached,
      sleep(3000).then(() => { throw new Error('fake analyzeImport was never reached') }),
    ])
    await assert.rejects(
      () => service.dispatch('imports.control', { spaceId: space.id, jobId, action: 'retry' }),
      error => {
        assert.equal(error?.code, 'IMPORT_BUSY')
        return true
      },
    )
    assert.equal(fake.calls.length, 1)
    release()
    const finished = await waitForTerminal(service, space.id, jobId)
    assert.equal(finished.job.status, 'preview_ready', JSON.stringify(finished.job))
    assert.equal(finished.job.progress.retryCount, 0)
    assert.equal(fake.calls.length, 1)
  } finally {
    release()
    if (jobId) await waitForTerminal(service, store.ensureDefaultSpace().id, jobId).catch(() => {})
    cleanup()
  }
})

test('v0.10 retry reruns only failed and blocked chunks, skips done, raises strategy maxTokens, and reaches preview_ready', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    const failedOnce = new Set()
    const fake = makeQuestionsAi(store, {
      failure: (call) => {
        if (call.index === 0 || failedOnce.has(call.index)) return null
        failedOnce.add(call.index)
        if (call.index === 1) return new LearnError('AI_OUTPUT_TRUNCATED', '模拟首次输出截断')
        if (call.index === 2) return new LearnError('AI_BUDGET_EXCEEDED', '模拟本轮后段额度耗尽')
        return null
      },
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-retry.md')
    const partial = await waitForTerminal(service, space.id, started.job.id)
    assert.equal(partial.job.status, 'partial')
    const firstAttempt = fake.calls.slice()
    assert.equal(firstAttempt.length, 3, 'budget exhaustion at chunk 3 must stop the first pass')
    assert.deepEqual(firstAttempt.map(c => c.index), [0, 1, 2])
    assert.ok(firstAttempt.every(c => c.maxTokens === 16000 && c.stage === 'questions' && c.reasoningEffort === 'off'))
    assert.equal(partial.job.progress.retryCount, 0)
    assert.equal(partial.job.progress.analyzedChunks, 1)
    assert.deepEqual(partial.job.progress.failedChunks, [1])
    assert.deepEqual(partial.job.progress.blockedChunks, Array.from({ length: chunkCount - 2 }, (_, i) => i + 2))
    assert.equal(partial.job.progress.budgetBlocked, true)

    await retryWhenIdle(service, space.id, started.job.id)
    const ready = await waitForJob(service, space.id, started.job.id, state => ['preview_ready', 'failed', 'blocked'].includes(state.job.status))
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job))
    const retried = fake.calls.slice(firstAttempt.length)
    assert.deepEqual(retried.map(c => c.index), Array.from({ length: chunkCount - 1 }, (_, i) => i + 1), 'done chunk 0 must not rerun')
    assert.ok(retried.every(c => c.maxTokens > firstAttempt[0].maxTokens), 'retry must escalate strategy maxTokens')
    assert.ok(retried.every(c => c.maxTokens === 24000 && c.stage === 'questions' && c.reasoningEffort === 'off'))
    assert.equal(ready.job.progress.retryCount, 1)
    assert.equal(ready.job.progress.analyzedChunks, chunkCount)
    assert.deepEqual(ready.job.progress.failedChunks, [])
    assert.deepEqual(ready.job.progress.blockedChunks, [])
    assert.deepEqual(ready.preview.coverage, { totalChunks: chunkCount, analyzedChunks: chunkCount, failedChunks: [] })
    assert.equal(ready.preview.questions.length, chunkCount)
    assert.equal(ready.preview.questions[0].content, firstAttempt[0].questionContents[0])
    assert.ok(store.listImportChunks(started.job.id).every(row => row.status === 'done'))
    assert.equal(ready.job.progress.callsUsed, firstAttempt.length + retried.length, 'attempt accounting includes the budget-blocked initial call')
  } finally { cleanup() }
})

test('v0.10 retry strategy ladder is 16000 -> 24000 -> 32000 and retryCount=2 refuses another retry', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const text = longText()
    const chunkCount = chunkSourceText(text).length
    assert.ok(chunkCount >= 2, 'ladder fixture needs a done chunk so the per-batch cap is not hit first')
    const fake = makeQuestionsAi(store, {
      failure: (call) => call.index === 1 ? new LearnError('AI_OUTPUT_TRUNCATED', '模拟只有第 2 块在三次策略中都失败') : null,
    })
    service.ai = fake.ai
    const started = await startText(service, space.id, text, 'v010-retry-ladder.md')
    const first = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'partial' && state.job.progress?.retryCount === 0)
    assert.equal(first.job.status, 'partial')
    assert.equal(first.job.retryable, true)
    assert.equal(fake.calls.length, chunkCount)
    assert.ok(fake.calls.every(call => call.maxTokens === 16000))
    assert.deepEqual(fake.calls.map(call => call.index), Array.from({ length: chunkCount }, (_, i) => i))

    await retryWhenIdle(service, space.id, started.job.id)
    const second = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'partial' && state.job.progress?.retryCount === 1)
    assert.equal(second.job.progress.retryCount, 1)
    assert.equal(second.job.retryable, true)
    assert.equal(fake.calls.length, chunkCount + 1)
    assert.deepEqual(fake.calls.slice(chunkCount).map(call => [call.index, call.maxTokens]), [[1, 24000]])

    await retryWhenIdle(service, space.id, started.job.id)
    const third = await waitForJob(service, space.id, started.job.id, state => state.job.status === 'partial' && state.job.progress?.retryCount === 2)
    assert.equal(third.job.progress.retryCount, 2)
    assert.equal(fake.calls.length, chunkCount + 2)
    assert.deepEqual(fake.calls.slice(chunkCount + 1).map(call => [call.index, call.maxTokens]), [[1, 32000]])
    assert.deepEqual(fake.calls.map(call => call.maxTokens), [
      ...Array.from({ length: chunkCount }, () => 16000), 24000, 32000,
    ])
    assert.equal(third.job.status, 'partial')
    assert.equal(third.job.retryable, false)
    assert.match(String(third.job.retryReason), /三档重试策略|16000\/24000\/32000/)
    assert.ok(!String(third.job.retryReason).includes('本批 AI 调用已达上限'), 'tier guard must reject before the cap is exhausted')
    const callsUsed = third.job.progress.callsUsed
    assert.equal(callsUsed, chunkCount + 2)
    assert.ok(callsUsed < third.job.progress.budgetLimit)
    assert.equal(third.job.progress.budgetLimit, Math.max(3, chunkCount * 3))

    await assert.rejects(
      () => retryWhenIdle(service, space.id, started.job.id),
      (error) => {
        assert.equal(error?.code, 'IMPORT_NOT_RETRYABLE')
        assert.match(String(error.message), /三档重试策略|16000\/24000\/32000/)
        return true
      },
    )
    const after = await queryImport(service, space.id, started.job.id)
    assert.equal(fake.calls.length, chunkCount + 2, 'retryCount=2 must not spend another AI call')
    assert.equal(after.job.progress.callsUsed, callsUsed)
    assert.equal(after.job.progress.retryCount, 2)
    assert.equal(after.job.retryable, false)
    assert.equal(after.job.status, 'partial')
  } finally { cleanup() }
})

test('v0.10 legacy preview_ready with failed chunks is exposed as partial, blocked from default commit, and legacy source-less failures are not retryable', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const fake = makeQuestionsAi(store)
    service.ai = fake.ai
    const oldQuestion = fakeQuestion({ spaceId: space.id, sourceName: '旧批次.pdf', sourceKind: 'file' }, 0)
    oldQuestion.key = 'q1'
    const legacy = store.createImportPreview(space.id, {
      batchId: 'imp_legacy_partial_v010', sourceName: '旧批次.pdf', sourceKind: 'file',
      textPreview: '旧预览', summary: '旧预览', engine: 'ai', warnings: [],
      questions: [oldQuestion], nodes: [], edges: [],
      coverage: { totalChunks: 3, analyzedChunks: 1, failedChunks: [1, 2] },
    })
    store.updateImportJob(space.id, legacy.batchId, {
      status: 'preview_ready', stage: 'ready',
      progress: { totalChunks: 3, analyzedChunks: 1, failedChunks: [1, 2] },
      error: null,
    })

    const read = await queryImport(service, space.id, legacy.batchId)
    assert.equal(read.job.status, 'partial', 'legacy preview_ready with failed chunks must not read as complete')
    assert.notEqual(read.job.status, 'preview_ready')
    assert.equal(read.job.retryable, false)
    assert.match(String(read.job.retryReason), /分块|重试/)
    assert.ok(read.preview)
    assert.equal(read.preview.questions.length, 1)
    await assert.rejects(
      () => service.dispatch('imports.control', { spaceId: space.id, jobId: legacy.batchId, action: 'retry' }),
      error => error?.code === 'IMPORT_NOT_RETRYABLE',
    )
    assert.equal(fake.calls.length, 0)
    await assert.rejects(
      () => service.dispatch('imports.commit', { spaceId: space.id, batchId: legacy.batchId }),
      (error) => {
        assert.equal(error.code, 'IMPORT_INCOMPLETE')
        return true
      },
    )
    assert.equal(store.listQuestions(space.id).total, 0, 'legacy incomplete import must not be committed by default')
    const allowed = await service.dispatch('imports.commit', { spaceId: space.id, batchId: legacy.batchId, allowPartial: true })
    assert.equal(allowed.batch.status, 'committed')
    assert.equal(allowed.created.questions.length, 1)

    const legacyFailed = store.createImportPreview(space.id, {
      batchId: 'imp_legacy_nosource_v010', sourceName: '旧失败.pdf', sourceKind: 'file',
      textPreview: '', summary: '旧失败', engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
    })
    const now = new Date().toISOString()
    store.db.prepare(`INSERT INTO import_chunks(id, batch_id, chunk_index, start_offset, end_offset, text_hash, status, analysis, error, updated_at, kind, attachments)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'ic_legacy_nosource_v010', legacyFailed.batchId, 0, 0, 10, 'legacy-hash', 'failed', null,
      'AI_OUTPUT_TRUNCATED: 旧失败', now, 'text', '[]',
    )
    store.updateImportJob(space.id, legacyFailed.batchId, {
      status: 'failed', stage: 'failed',
      progress: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] },
      error: '旧批次失败',
    })
    const noSource = await queryImport(service, space.id, legacyFailed.batchId)
    assert.equal(noSource.job.retryable, false)
    assert.match(String(noSource.job.retryReason), /原文/)
    await assert.rejects(
      () => service.dispatch('imports.control', { spaceId: space.id, jobId: legacyFailed.batchId, action: 'retry' }),
      (error) => {
        assert.equal(error.code, 'IMPORT_NOT_RETRYABLE')
        assert.match(error.message, /原文/)
        return true
      },
    )
    assert.equal(fake.calls.length, 0)
  } finally { cleanup() }
})

test('v0.10 commit rejects an empty preview_ready batch with no selection, document text, or documentPlan as IMPORT_EMPTY', async () => {
  const { store, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const preview = store.createImportPreview(space.id, {
      batchId: 'imp_empty_commit_v010', sourceName: 'empty.txt', sourceKind: 'text',
      textPreview: '', summary: '空批次', engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
    })
    store.updateImportJob(space.id, preview.batchId, { status: 'preview_ready', error: null })
    await assert.rejects(
      () => service.dispatch('imports.commit', { spaceId: space.id, batchId: preview.batchId }),
      (error) => {
        assert.equal(error?.code, 'IMPORT_EMPTY')
        assert.match(String(error.message), /空批次/)
        return true
      },
    )
    assert.equal(store.getImportBatch(space.id, preview.batchId).status, 'preview_ready', 'rejected empty commit must leave the batch intact')
  } finally { cleanup() }
})

test('v0.10 real LearnAI questions call makes one request without repair and exposes effort, usage, reasoning chars and finish on AIJob', async () => {
  const questionPayload = {
    questions: [{
      content: 'v010 one-shot LearnAI test question', type: 'short', options: [],
      answer: { type: 'short', reference: 'placeholder reference' }, answerText: 'placeholder reference',
    }],
  }
  const payloadText = JSON.stringify(questionPayload)
  const reasoningText = 'synthetic reasoning trace for telemetry only'
  const usage = { inputTokens: 101, outputTokens: 55, totalTokens: 156, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 12 }
  const h = makeAiHarness(() => [
    { type: 'reasoning-delta', index: 0, text: reasoningText },
    { type: 'text-delta', index: 0, text: payloadText },
    { type: 'usage', usage },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  try {
    const space = h.store.ensureDefaultSpace()
    const result = await h.ai.analyzeImport({
      spaceId: space.id, sourceName: 'v010-fake-text.txt', sourceKind: 'text', text: 'v010 minimal prompt',
      chunk: { index: 0, total: 1 }, stage: 'questions', batchId: 'imp_llm_min_v010', runId: 'run_v010_min',
      reasoningEffort: 'off', maxTokens: 16000,
    })
    assert.equal(result.data.questions.length, 1)
    assert.equal(result.data.questions[0].content, questionPayload.questions[0].content)
    assert.equal(h.streamCalls.length, 1, 'a valid first response must not trigger a repair call')
    const request = h.streamCalls[0]
    assert.equal(request.reasoningEffort, 'off')
    assert.equal(request.maxTokens, 16000)
    assert.equal(request.model, 'fake-model')
    assert.equal(request.messages.length, 1)

    const job = h.store.getAiJob(result.jobId)
    assert.equal(job.status, 'done')
    assert.equal(job.stage, 'questions')
    assert.equal(job.batchId, 'imp_llm_min_v010')
    assert.equal(job.model, 'fake-provider/fake-model')
    assert.equal(job.reasoningEffort, 'off')
    assert.equal(job.maxTokens, 16000)
    assert.equal(job.finishKind, 'stop')
    assert.deepEqual(job.usage, usage)
    assert.equal(job.partialChars, payloadText.length)
    assert.equal(job.reasoningChars, reasoningText.length)

    const listed = await h.service.dispatch('ai.jobs', { spaceId: space.id })
    const apiJob = listed.find(item => item.id === result.jobId)
    assert.ok(apiJob, 'ai.jobs must return the questions AIJob')
    assert.equal(apiJob.reasoningEffort, 'off')
    assert.equal(apiJob.finishKind, 'stop')
    assert.deepEqual(apiJob.usage, usage)
  } finally { h.cleanup() }
})

test('v0.10 real LearnAI questions truncation records telemetry and partial length without issuing a repair call', async () => {
  const partialText = '{"questions":[{"content":"truncated synthetic payload'
  const reasoningText = 'synthetic reasoning before truncation'
  const usage = { inputTokens: 77, outputTokens: 33, totalTokens: 110, reasoningTokens: 9 }
  const h = makeAiHarness(() => [
    { type: 'reasoning-delta', index: 0, text: reasoningText },
    { type: 'text-delta', index: 0, text: partialText },
    { type: 'usage', usage },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  try {
    const space = h.store.ensureDefaultSpace()
    let caught
    try {
      await h.ai.analyzeImport({
        spaceId: space.id, sourceName: 'v010-truncated.txt', sourceKind: 'text', text: 'v010 truncation prompt',
        chunk: { index: 0, total: 1 }, stage: 'questions', batchId: 'imp_llm_truncated_v010',
        reasoningEffort: 'off', maxTokens: 16000,
      })
    } catch (error) { caught = error }
    assert.ok(caught, 'max-tokens response must reject')
    assert.equal(caught.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(h.streamCalls.length, 1, 'a max-tokens answer must never be repaired by another request')
    const jobs = await h.service.dispatch('ai.jobs', { spaceId: space.id })
    const job = jobs.find(item => item.batchId === 'imp_llm_truncated_v010')
    assert.ok(job, 'failed truncated AIJob must remain readable')
    assert.equal(job.status, 'failed')
    assert.equal(job.finishKind, 'max-tokens')
    assert.equal(job.reasoningEffort, 'off')
    assert.equal(job.maxTokens, 16000)
    assert.equal(job.partialChars, partialText.length)
    assert.equal(job.reasoningChars, reasoningText.length)
    assert.deepEqual(job.usage, usage)
  } finally { h.cleanup() }
})

test('v0.10 real service + LearnAI fails zero-valid-question pages as AI_EMPTY_QUESTIONS and never preview_ready', async () => {
  const cases = [
    ['empty questions', { questions: [] }],
    ['all invalid questions', { questions: [{ content: '', type: 'single', options: [] }, { content: 'single without options', type: 'single', options: [] }] }],
  ]
  for (const [label, payload] of cases) {
    const h = makeAiHarness(() => [
      { type: 'text-delta', index: 0, text: JSON.stringify(payload) },
      { type: 'usage', usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    try {
      const space = h.store.ensureDefaultSpace()
      const started = await startPageImage(h.service, space.id, 'page-0001.png')
      const finished = await waitForJob(h.service, space.id, started.job.id, state => TERMINAL.has(state.job.status), 15000)
      assert.equal(finished.job.status, 'failed', `${label}: ${JSON.stringify(finished.job)}`)
      assert.notEqual(finished.job.status, 'preview_ready', `${label}: zero valid questions must never look complete`)
      assert.equal(finished.job.progress.analyzedChunks, 0)
      assert.deepEqual(finished.job.progress.failedChunks, [0])
      assert.equal(finished.job.progress.chunkFailures?.[0]?.code, 'AI_EMPTY_QUESTIONS')
      assert.equal(finished.job.progress.callsUsed, 1)
      assert.ok(finished.preview, `${label}: failed preview should still be inspectable`)
      assert.equal(finished.preview.questions.length, 0)
      const rows = h.store.listImportChunks(started.job.id)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'failed')
      assert.match(String(rows[0].error ?? ''), /AI_EMPTY_QUESTIONS/)
      assert.equal(h.streamCalls.length, 1, `${label}: no repair request may follow the empty result`)
      assert.equal(h.streamCalls[0].reasoningEffort, 'off')
      assert.equal(h.streamCalls[0].maxTokens, 16000)
      const jobs = await h.service.dispatch('ai.jobs', { spaceId: space.id })
      const job = jobs.find(item => item.batchId === started.job.id)
      assert.ok(job, `${label}: AIJob must be readable`)
      assert.equal(job.status, 'failed')
      assert.equal(job.stage, 'questions')
      assert.equal(job.finishKind, 'stop')
      assert.equal(job.reasoningEffort, 'off')
      assert.equal(job.maxTokens, 16000)
      assert.ok(job.usage && job.usage.inputTokens === 11)
    } finally { h.cleanup() }
  }
})

test('v0.10 real service + LearnAI accepts an explicit noQuestionsReason as a successful zero-question preview', async () => {
  const reason = '本页为目录'
  const reasonPayload = { questions: [], noQuestionsReason: reason }
  const h = makeAiHarness(() => [
    { type: 'reasoning-delta', index: 0, text: 'synthetic no-questions reasoning' },
    { type: 'text-delta', index: 0, text: JSON.stringify(reasonPayload) },
    { type: 'usage', usage: { inputTokens: 21, outputTokens: 3, totalTokens: 24 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  try {
    const space = h.store.ensureDefaultSpace()
    const started = await startPageImage(h.service, space.id, 'page-0001.png')
    const ready = await waitForJob(h.service, space.id, started.job.id, state => TERMINAL.has(state.job.status), 15000)
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job))
    assert.equal(ready.job.progress.analyzedChunks, 1)
    assert.deepEqual(ready.job.progress.failedChunks, [])
    assert.deepEqual(ready.job.progress.blockedChunks, [])
    assert.equal(ready.job.progress.callsUsed, 1)
    assert.ok(ready.preview)
    assert.equal(ready.preview.questions.length, 0)
    assert.deepEqual(ready.preview.coverage, { totalChunks: 1, analyzedChunks: 1, failedChunks: [] })
    assert.match(String(ready.preview.transcript), /^【题目优先索引：关键路径未做全文转写/)
    assert.match(String(ready.preview.transcript), /本页未发现题目：本页为目录/)
    assert.match(String(ready.preview.transcript), /无题说明/)
    assert.match(String(ready.preview.transcript), /不代表完整原文/)
    assert.equal(ready.preview.textPreview, ready.preview.transcript.slice(0, 1800))
    assert.match(String(ready.preview.textPreview), /本页未发现题目：本页为目录/)
    assert.match(String(ready.preview.textPreview), /未做全文转写/)
    assert.match(String(ready.preview.summary), /0 题/)
    assert.ok(ready.preview.warnings.every(warning => !/可稍后重试/.test(warning)), 'a reasoned all-done no-question page must not warn to retry later')
    assert.ok(ready.preview.warnings.some(warning => /0 道题|无题说明/.test(warning)))
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 16000)
    const jobs = await h.service.dispatch('ai.jobs', { spaceId: space.id })
    const job = jobs.find(item => item.batchId === started.job.id)
    assert.ok(job)
    assert.equal(job.status, 'done')
    assert.equal(job.stage, 'questions')
    assert.equal(job.finishKind, 'stop')
    assert.equal(job.reasoningEffort, 'off')
    assert.equal(job.maxTokens, 16000)
    assert.equal(job.usage?.inputTokens, 21)
    assert.equal(job.usage?.outputTokens, 3)
  } finally { h.cleanup() }
})

test('v0.10 synthetic B1 protocol replay: real six page PNG buffers through real LearnAI reach 6/6 pages (not real-provider acceptance)', async () => {
  // This is a SYNTHETIC protocol replay fixture. No real model/provider was called or verified.
  assert.equal(b1Replay.synthetic, true)
  assert.equal(b1Replay.realModelOutput, false)
  assert.equal(b1Replay.completeHumanGold, false)
  assert.equal(b1Replay.studyAnswer, false)
  assert.equal(b1Manifest.pages.length, 6)
  assert.equal(b1Replay.pages.length, 6)

  let activeEvents = []
  const h = makeAiHarness(() => activeEvents)
  try {
    const space = h.store.ensureDefaultSpace()
    const collected = []
    for (const expected of b1Replay.pages) {
      const manifestPage = b1Manifest.pages.find(p => p.page === expected.page)
      assert.ok(manifestPage, `manifest must contain page ${expected.page}`)
      assert.equal(expected.image, manifestPage.file)
      const png = fs.readFileSync(path.join(b1Dir, expected.image))
      assert.equal(sha256(png), manifestPage.sha256, 'protocol fixture must bind to the real page image')
      assert.ok(expected.response.questions.length >= 1 && expected.response.questions.length <= 2)
      assert.ok(expected.response.questions.every(q => q.content.includes('SYNTHETIC PLACEHOLDER')))
      activeEvents = [
        { type: 'reasoning-delta', index: 0, text: `synthetic-replay-page-${expected.page}` },
        { type: 'text-delta', index: 0, text: JSON.stringify(expected.response) },
        {
          type: 'usage',
          usage: { inputTokens: 100 + expected.page, outputTokens: 10 * expected.response.questions.length, totalTokens: 100 + expected.page + 10 * expected.response.questions.length },
        },
        { type: 'finish', reason: { kind: 'stop' } },
      ]
      const result = await h.ai.analyzeImport({
        spaceId: space.id, sourceName: expected.image, sourceKind: 'file', text: '',
        chunk: { index: expected.page - 1, total: b1Replay.pages.length },
        pages: [{ data: png, mediaType: 'image/png', name: expected.image, pageNumber: expected.page }],
        stage: 'questions', batchId: 'imp_b1_synthetic_replay_v010', runId: `synthetic-b1-page-${expected.page}`,
        reasoningEffort: 'off', maxTokens: 16000,
      })
      assert.equal(result.data.questions.length, expected.response.questions.length)
      assert.deepEqual(result.data.questions.map(q => q.content), expected.response.questions.map(q => q.content))
      assert.ok(result.data.questions.every(q => q.sourcePage === expected.page))
      const job = h.store.getAiJob(result.jobId)
      assert.equal(job.status, 'done')
      assert.equal(job.finishKind, 'stop')
      assert.equal(job.reasoningEffort, 'off')
      assert.equal(job.stage, 'questions')
      const saved = h.savedImages.at(-1)
      assert.ok(saved && saved.length === 1)
      assert.equal(saved[0].sha256, manifestPage.sha256)
      collected.push(...result.data.questions)
    }
    assert.equal(h.streamCalls.length, 6, 'one synthetic questions request per page; no repair')
    assert.ok(h.streamCalls.every(call => call.reasoningEffort === 'off' && call.maxTokens === 16000))
    assert.equal(collected.length, b1Replay.expected.totalQuestions)
    assert.deepEqual(collected.map(q => q.sourcePage), [1, 1, 2, 3, 3, 4, 5, 5, 6])
    assert.equal(h.savedImages.length, 6)
  } finally { h.cleanup() }
})

test('v0.10 synthetic B1 PDF E2E: real service renders six pages and real LearnAI replays six questions responses to preview_ready', { skip: process.platform !== 'darwin' }, async () => {
  // Synthetic protocol replay only. No real provider was called and this is not real-model acceptance.
  const pdf = fs.readFileSync(path.join(b1Dir, 'source.pdf'))
  assert.equal(pdf.length, b1Manifest.source.pdfBytes)
  assert.equal(sha256(pdf), b1Manifest.source.pdfSha256)
  assert.equal(b1Replay.synthetic, true)
  assert.equal(b1Replay.realModelOutput, false)
  assert.equal(b1Replay.completeHumanGold, false)
  assert.equal(b1Replay.studyAnswer, false)

  const h = makeAiHarness((options, requestNumber) => {
    const entry = b1Replay.pages[requestNumber - 1]
    if (!entry) throw new Error(`unexpected synthetic B1 request #${requestNumber}`)
    const outputTokens = 10 * entry.response.questions.length
    return [
      { type: 'reasoning-delta', index: 0, text: `synthetic-pdf-replay-page-${entry.page}` },
      { type: 'text-delta', index: 0, text: JSON.stringify(entry.response) },
      {
        type: 'usage',
        usage: { inputTokens: 100 + entry.page, outputTokens, totalTokens: 100 + entry.page + outputTokens },
      },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
  })
  try {
    const space = h.store.ensureDefaultSpace()
    const started = await h.service.dispatch('imports.start', {
      spaceId: space.id, fileName: b1Manifest.source.pdfName, mime: 'application/pdf',
      base64: pdf.toString('base64'),
    })
    const jobId = started.job.id
    const ready = await waitForJob(h.service, space.id, jobId, state => TERMINAL.has(state.job.status), 60000)
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job))
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(ready.job.progress.totalChunks, 6)
    assert.equal(ready.job.progress.analyzedChunks, 6)
    assert.deepEqual(ready.job.progress.failedChunks, [])
    assert.deepEqual(ready.job.progress.blockedChunks, [])
    assert.equal(ready.job.progress.callsUsed, 6)
    assert.equal(ready.job.progress.budgetLimit, 18)
    assert.equal(ready.job.progress.retryCount, 0)
    assert.ok(ready.preview, 'preview_ready must expose the merged preview')
    assert.deepEqual(ready.preview.coverage, { totalChunks: 6, analyzedChunks: 6, failedChunks: [] })
    assert.equal(ready.preview.documentPlan.inputMode, 'pages')
    assert.equal(ready.preview.documentPlan.pageCount, 6)
    assert.match(String(ready.preview.transcript), /^【题目优先索引/)

    const expectedQuestions = b1Replay.pages.flatMap(entry =>
      entry.response.questions.map(question => ({ page: entry.page, content: question.content })),
    )
    const actualQuestions = ready.preview.questions.map(question => ({ page: question.sourcePage, content: question.content }))
    assert.equal(actualQuestions.length, b1Replay.expected.totalQuestions)
    assert.deepEqual(actualQuestions, expectedQuestions)
    assert.ok(actualQuestions.every(question => question.content.includes('SYNTHETIC PLACEHOLDER')))

    assert.equal(h.streamCalls.length, 6, 'exactly six questions calls; no repair, transcribe, or structured calls')
    for (const call of h.streamCalls) {
      assert.equal(call.reasoningEffort, 'off')
      assert.equal(call.maxTokens, 16000)
      assert.equal(call.provider, 'fake-provider')
      assert.equal(call.model, 'fake-model')
      assert.equal(call.messages.length, 1)
      assert.ok(Array.isArray(call.messages[0].content))
      assert.equal(call.messages[0].content.filter(part => part.type === 'image').length, 1, 'each call must carry exactly one rendered page image')
    }
    assert.deepEqual(h.savedImages.map(images => images.length), [1, 1, 1, 1, 1, 1])
    assert.deepEqual(h.savedImages.map(images => images[0].name), b1Manifest.pages.map(page => page.file))
    assert.deepEqual(
      h.savedImages.map(images => images[0].sha256),
      b1Manifest.pages.map(page => page.sha256),
      'production PDF rendering must reproduce the captured page PNG bytes',
    )

    const jobs = await h.service.dispatch('ai.jobs', { spaceId: space.id })
    assert.equal(jobs.length, 6)
    assert.ok(jobs.every(job => job.batchId === jobId))
    assert.ok(jobs.every(job => job.kind === 'import.analyze' && job.status === 'done' && job.stage === 'questions'))
    assert.ok(jobs.every(job => job.model === 'fake-provider/fake-model'))
    assert.ok(jobs.every(job => job.reasoningEffort === 'off' && job.maxTokens === 16000 && job.finishKind === 'stop'))
    assert.ok(jobs.every(job => job.usage && job.usage.inputTokens >= 101 && job.usage.outputTokens > 0))
    assert.ok(jobs.every(job => job.partialChars > 0 && job.reasoningChars > 0))
    const usageByPage = new Map(jobs.map(job => [job.usage?.inputTokens, job]))
    for (const entry of b1Replay.pages) {
      const job = usageByPage.get(100 + entry.page)
      assert.ok(job, `AIJob for synthetic page ${entry.page} must be readable`)
      assert.equal(job.usage.outputTokens, 10 * entry.response.questions.length)
    }
  } finally { h.cleanup() }
})
