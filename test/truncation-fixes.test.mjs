import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const macOnly = { skip: process.platform !== 'darwin' }

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-truncation-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

/** 与 test/import-jobs.test.mjs 一致：约 6000 字，会被切成多块。 */
function longText() {
  const parts = []
  for (let i = 0; i < 18; i++) parts.push(`## 第 ${i + 1} 节\n\n` + `知识内容第 ${i + 1} 段。`.repeat(32))
  return parts.join('\n\n')
}

/** 生成可被 macOS PDFKit 正常渲染的多页 PDF。 */
function makeMiniPdf(pageCount = 2) {
  const objects = []
  const pageRefs = []
  const firstPageObj = 3
  for (let i = 0; i < pageCount; i++) pageRefs.push(`${firstPageObj + i * 2} 0 R`)
  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  objects.push(`<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageCount} >>`)
  const fontObjNum = firstPageObj + pageCount * 2
  for (let i = 0; i < pageCount; i++) {
    const contentObjNum = firstPageObj + i * 2 + 1
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> >>`)
    const stream = `BT /F1 18 Tf 30 100 Td (Page ${i + 1}: 1+1=?) Tj ET`
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`)
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

async function waitJob(service, spaceId, jobId, pred, timeoutMs = 15000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (pred(last)) return last
    await sleep(20)
  }
  throw new Error('job wait timeout: ' + JSON.stringify({ status: last?.job?.status, error: last?.job?.error, progress: last?.job?.progress }))
}

function aiResult(jobId, data) {
  return {
    jobId,
    data: { summary: '', transcript: '', nodes: [], edges: [], answerKeys: [], questions: [], ...data },
  }
}

function questionFor(input, label, seq = 1) {
  return {
    key: `qAI${seq}`, spaceId: input.spaceId, content: `${label} 第 ${seq} 题：1+1=?`, type: 'numeric', options: [],
    answer: { type: 'numeric', value: 2 }, answerText: '2', explanation: '1+1=2', difficulty: 1, subject: '数学', tags: [],
    aiGenerated: true, selected: true,
    source: { kind: 'file', fileName: input.sourceName, chunkIndex: input.chunk?.index ?? 0 },
    answerSource: 'material', answerStatus: 'ready',
  }
}

/** v0.10 页面题目优先 fake AI：每页只做一次 questions 调用。 */
function makePageAi(options = {}) {
  const calls = []
  const ai = {
    status: async () => ({ available: true }),
    analyzeImport: async (input) => {
      const pages = input.pages ?? []
      const chunkIndex = input.chunk?.index ?? input.window?.index ?? 0
      const pageNumber = pages[0]?.pageNumber ?? chunkIndex + 1
      const record = {
        index: chunkIndex, stage: input.stage, pages: pages.length, pageNumbers: pages.map(p => p.pageNumber),
        text: input.text ?? '', batchId: input.batchId, reasoningEffort: input.reasoningEffort, maxTokens: input.maxTokens,
      }
      calls.push(record)
      if (input.stage !== 'questions') {
        record.outcome = 'wrong-stage'
        throw new Error(`v0.10 page import must use the questions stage, got ${input.stage}`)
      }
      if ((options.truncatePageIndices ?? []).includes(chunkIndex)) {
        record.outcome = 'truncated'
        throw new LearnError('AI_OUTPUT_TRUNCATED', '页面题目提取被截断：finish.kind=max-tokens')
      }
      record.outcome = 'ok'
      return aiResult(`job-page-${chunkIndex}-${calls.length}`, {
        summary: `第 ${pageNumber} 页提取完成`,
        questions: [questionFor(input, '题目优先页题', chunkIndex + 1)],
      })
    },
  }
  return { ai, calls }
}

/** 文本导入 fake AI：可切换整体故障，也可让指定块抛 AI_OUTPUT_TRUNCATED。 */
function makeTextAi(options = {}) {
  const calls = []
  const state = { healthy: options.healthy ?? true, failChunkIndex: options.failChunkIndex ?? null }
  const ai = {
    status: async () => ({ available: true }),
    analyzeImport: async (input) => {
      const index = Number.isInteger(input.chunk?.index) ? input.chunk.index
        : Number.isInteger(input.window?.index) ? input.window.index : 0
      calls.push({
        index, stage: input.stage, pages: input.pages?.length ?? 0,
        reasoningEffort: input.reasoningEffort, batchId: input.batchId, maxTokens: input.maxTokens,
      })
      if (!state.healthy) throw new Error('simulated AI outage')
      if (state.failChunkIndex !== null && index === state.failChunkIndex) {
        throw new LearnError('AI_OUTPUT_TRUNCATED', '模型输出被截断：finish.kind=max-tokens')
      }
      return aiResult(`job-chunk-${index}-${calls.length}`, {
        summary: `第 ${index + 1} 块 AI 摘要`,
        transcript: '',
        questions: [questionFor(input, 'AI 分块提取题', index + 1)],
      })
    },
  }
  return { ai, calls, state }
}

test('LearnAI maps finish.kind=max-tokens to LearnError AI_OUTPUT_TRUNCATED', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-ai-truncation-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  try {
    const space = store.ensureDefaultSpace()
    const streamCalls = []
    const ctx = {
      get(name) {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) }
        if (name === 'llm') {
          return {
            resolveCallConfig: async () => ({}),
            stream: async function* (options) {
              streamCalls.push(options)
              yield { type: 'text-delta', text: '{"summary":"被截断的输出","nodes":[' }
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
            },
          }
        }
        return undefined
      },
    }
    const ai = new LearnAI(ctx, store, dir)
    await assert.rejects(
      ai.analyzeImport({ spaceId: space.id, sourceName: 'truncated.txt', sourceKind: 'text', text: '1+1=? 请整理成题目。' }),
      (error) => {
        assert.ok(error instanceof LearnError, `expected LearnError, got ${error?.name}: ${error?.message}`)
        assert.equal(error.code, 'AI_OUTPUT_TRUNCATED')
        assert.ok(String(error.message ?? '').trim().length > 0, 'truncation error should keep a readable message')
        return true
      },
    )
    assert.ok(streamCalls.length >= 1, 'model stream should have been called')
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('text import marks a truncated chunk failed, keeps its error, and previews other chunks as partial', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makeTextAi({ failChunkIndex: 0 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'truncated.md' })
    const ready = await waitJob(service, spaceId, started.job.id, s => ['preview_ready', 'partial', 'failed'].includes(s.job.status))

    assert.equal(ready.job.status, 'partial', `other chunks succeeded, so the job must be partial, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    assert.notEqual(ready.job.status, 'preview_ready')
    assert.ok(ready.preview, 'a partial job must still expose its successful questions')
    assert.ok(ready.job.progress.totalChunks >= 2, 'fixture should produce multiple text chunks')
    assert.deepEqual(ready.job.progress.failedChunks, [0])
    assert.equal(ready.job.progress.chunkFailures?.[0]?.code, 'AI_OUTPUT_TRUNCATED')
    assert.ok(ready.preview.coverage.failedChunks.includes(0))
    const failedChunk = service.store.listImportChunks(started.job.id).find(chunk => chunk.index === 0)
    assert.ok(failedChunk, 'failed chunk row should exist')
    assert.equal(failedChunk.status, 'failed')
    assert.match(String(failedChunk.error ?? ''), /模型输出被截断/)
    assert.match(String(failedChunk.error ?? ''), /max-tokens/)
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks - 1)
    assert.ok(ready.preview.questions.length >= 1, 'successful chunks should still produce AI questions')
    assert.ok(fake.calls.filter(call => call.index !== 0).length >= 1, 'other chunks should still be analyzed')
    assert.ok(fake.calls.every(call => call.stage === 'questions' && call.reasoningEffort === 'off'))
    assert.ok(fake.calls.every(call => call.batchId === started.job.id))
    assert.equal(fake.calls.length, ready.job.progress.totalChunks, 'each chunk is attempted once in the questions-only flow')
  } finally { cleanup() }
})

test('page import sends one questions-only call per page window and builds a question-index transcript', macOnly, async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makePageAi()
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const pdf = makeMiniPdf(2)
    const started = await service.dispatch('imports.start', {
      spaceId, fileName: 'two-pages.pdf', mime: 'application/pdf', base64: pdf.toString('base64'),
    })
    const ready = await waitJob(service, spaceId, started.job.id, s => ['preview_ready', 'partial', 'failed'].includes(s.job.status))

    assert.equal(ready.job.status, 'preview_ready', `expected preview_ready, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(fake.calls.length, 2, 'one questions call per page window')
    assert.deepEqual(fake.calls.map(call => call.stage), ['questions', 'questions'])
    assert.ok(fake.calls.every(call => call.pages === 1 && call.text === ''), 'each call receives one page image and no local text')
    assert.deepEqual(fake.calls.map(call => call.pageNumbers), [[1], [2]])
    assert.ok(fake.calls.every(call => call.reasoningEffort === 'off' && call.batchId === started.job.id))
    assert.ok(fake.calls.every(call => call.outcome === 'ok'))
    assert.deepEqual(ready.preview.coverage, { totalChunks: 2, analyzedChunks: 2, failedChunks: [] })
    assert.equal(ready.preview.questions.length, 2)
    assert.deepEqual(ready.preview.questions.map(q => q.sourcePage), [1, 2])
    assert.ok(ready.preview.questions.every(q => /题目优先页题/.test(q.content)))
    assert.match(String(ready.preview.transcript), /^【题目优先索引：关键路径未做全文转写/)
    assert.match(String(ready.preview.transcript), /第 1 页 · 题目 1：题目优先页题 第 1 题/)
    assert.match(String(ready.preview.transcript), /第 2 页 · 题目 2：题目优先页题 第 2 题/)
    assert.ok(ready.preview.warnings.some(w => /索引文本（非完整原文）/.test(w)))
    assert.ok(!fake.calls.some(call => call.stage === 'transcribe' || call.stage === 'structured'))
  } finally { cleanup() }
})

test('page truncation keeps successful pages in a partial preview without silently splitting or retrying', macOnly, async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makePageAi({ truncatePageIndices: [0] })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const pdf = makeMiniPdf(2)
    const started = await service.dispatch('imports.start', {
      spaceId, fileName: 'adaptive-pages.pdf', mime: 'application/pdf', base64: pdf.toString('base64'),
    })
    const ready = await waitJob(service, spaceId, started.job.id, s => ['preview_ready', 'partial', 'failed'].includes(s.job.status))

    assert.equal(ready.job.status, 'partial', JSON.stringify(ready.job))
    assert.notEqual(ready.job.status, 'preview_ready')
    assert.equal(fake.calls.length, 2, 'each page gets one questions attempt; truncation must not trigger hidden splitting')
    assert.deepEqual(fake.calls.map(call => call.index), [0, 1])
    assert.deepEqual(fake.calls.map(call => call.outcome), ['truncated', 'ok'])
    assert.ok(fake.calls.every(call => call.stage === 'questions' && call.pages === 1))
    assert.deepEqual(ready.job.progress.failedChunks, [0])
    assert.equal(ready.job.progress.analyzedChunks, 1)
    assert.equal(ready.job.progress.chunkFailures?.[0]?.code, 'AI_OUTPUT_TRUNCATED')
    assert.ok(ready.preview, 'the successful page must remain previewable')
    assert.equal(ready.preview.questions.length, 1)
    assert.equal(ready.preview.questions[0].sourcePage, 2)
    assert.match(ready.preview.questions[0].content, /题目优先页题 第 2 题/)
    assert.deepEqual(ready.preview.coverage, { totalChunks: 2, analyzedChunks: 1, failedChunks: [0] })
    assert.ok(ready.preview.transcript.includes('第 2 页 · 题目 1'))
    assert.ok(!ready.preview.transcript.includes('第 1 页 · 题目'))
  } finally { cleanup() }
})

test('all chunks failing ends the job as failed with failedChunks, and retry can finish it', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makeTextAi({ healthy: false })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'all-failed.md' })
    const finished = await waitJob(service, spaceId, started.job.id, s => ['failed', 'preview_ready', 'preview'].includes(s.job.status))

    assert.equal(finished.job.status, 'failed', `expected failed when every chunk fails, got ${finished.job.status}`)
    const progress = finished.job.progress
    assert.ok(progress.totalChunks >= 2, 'fixture should produce multiple text chunks')
    assert.ok(Array.isArray(progress.failedChunks) && progress.failedChunks.length > 0, 'failedChunks should be non-empty')
    assert.equal(progress.failedChunks.length, progress.totalChunks, 'all chunks should be reported as failed')
    const failureText = [finished.job.error, finished.job.summary].filter(Boolean).join('\n')
    assert.ok(failureText.trim().length > 0, 'failed job should expose failure information in error/summary')
    assert.match(failureText, /失败|未完成|错误|无法|simulated AI outage/)
    const rows = service.store.listImportChunks(started.job.id)
    assert.ok(rows.length >= 2 && rows.every(row => row.status === 'failed'))
    assert.ok(rows.every(row => /simulated AI outage/.test(String(row.error ?? ''))), 'chunk rows should preserve the underlying error')

    // 等后台 handle 释放后再重试，避免与任务收尾竞态。
    await sleep(60)
    fake.state.healthy = true
    await service.dispatch('imports.control', { spaceId, jobId: started.job.id, action: 'retry' })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')
    assert.equal(ready.job.status, 'preview_ready', `retry should recover the job, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    assert.deepEqual(ready.job.progress.failedChunks, [])
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.ok(ready.preview.questions.length >= 1)
    assert.equal(ready.job.error ?? null, null)
  } finally { cleanup() }
})

test('page questions truncation fails the page chunk and keeps the truncation error', macOnly, async () => {
  const { service, cleanup } = makeService()
  try {
    const calls = []
    const fake = {
      status: async () => ({ available: true }),
      analyzeImport: async (input) => {
        calls.push({ stage: input.stage, pages: input.pages?.length ?? 0, batchId: input.batchId, reasoningEffort: input.reasoningEffort })
        throw new LearnError('AI_OUTPUT_TRUNCATED', '页面题目提取被截断：finish.kind=max-tokens')
      },
    }
    service.ai = fake
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', {
      spaceId, fileName: 'truncated.png', mime: 'image/png', base64: TINY_PNG,
    })
    const finished = await waitJob(service, spaceId, started.job.id, s => ['failed', 'preview_ready', 'preview'].includes(s.job.status))

    assert.equal(finished.job.status, 'failed', `expected failed when the only page's question extraction fails, got ${finished.job.status}`)
    assert.ok(finished.job.progress.failedChunks.length > 0, 'failedChunks should report the failed page chunk')
    const rows = service.store.listImportChunks(started.job.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed')
    assert.match(String(rows[0].error ?? ''), /页面题目提取被截断/)
    assert.match(String(rows[0].error ?? ''), /max-tokens/)
    const failureText = [finished.job.error, finished.job.summary].filter(Boolean).join('\n')
    assert.ok(failureText.trim().length > 0, 'failed page job should expose failure information in error/summary')
    assert.match(failureText, /失败|未完成|错误|无法|截断|AI_OUTPUT_TRUNCATED/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].stage, 'questions')
    assert.equal(calls[0].pages, 1)
    assert.equal(calls[0].reasoningEffort, 'off')
    assert.equal(calls[0].batchId, started.job.id)
  } finally { cleanup() }
})
