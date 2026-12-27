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

function classifyOk() {
  return { jobId: 'job-classify', data: { docType: 'exam', subjectTags: ['数学'], outline: ['一、填空题'], summary: '测试材料' } }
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

function structuredTextFrom(input) {
  return [input.text, input.transcript, input.transcriptText, input.material]
    .filter(value => typeof value === 'string' && value.trim().length > 0)
    .join('\n')
}

/**
 * 页面两阶段 fake AI：
 * - stage='transcribe'：只接收页面图片，返回 transcript；
 * - stage='structured'：只接收 transcript 分片，返回题目；
 * - 没有 stage：模拟改造前的单阶段契约，让修复前的测试因断言失败而不是超时失败。
 */
function makePageAi(options = {}) {
  const calls = []
  let structuredAttempts = 0
  let legacyAttempts = 0
  const ai = {
    status: async () => ({ available: true }),
    classifyDocument: async () => classifyOk(),
    answerQuestions: async () => ({ jobId: 'noop', data: [] }),
    analyzeImport: async (input) => {
      const stage = input.stage
      const pages = input.pages ?? []
      const windowIndex = input.window?.index ?? input.chunk?.index ?? 0
      const pageNumber = pages[0]?.pageNumber ?? windowIndex + 1
      const text = structuredTextFrom(input)
      const record = {
        stage, pages: pages.length, pageNumbers: pages.map(p => p.pageNumber), windowIndex,
        chunkIndex: input.chunk?.index, textLength: text.length, text: stage === 'structured' || !stage ? text : '',
      }
      calls.push(record)
      if (stage === 'transcribe') {
        const body = `## 第 ${pageNumber} 页\n\nAI 转写：第 ${pageNumber} 页题目 1+1=?。\n` + '页面转写内容。'.repeat(600)
        return aiResult(`job-transcribe-${windowIndex}`, { summary: `第 ${pageNumber} 页转写完成`, transcript: body, questions: [] })
      }
      if (stage === 'structured') {
        structuredAttempts += 1
        if (options.truncateFirstStructured && structuredAttempts === 1) {
          record.outcome = 'truncated'
          throw new LearnError('AI_OUTPUT_TRUNCATED', '结构化提取时模型输出被截断：finish.kind=max-tokens')
        }
        record.outcome = 'ok'
        return aiResult(`job-structured-${structuredAttempts}`, {
          summary: `结构化分片 ${structuredAttempts}`,
          questions: [questionFor(input, '结构化提取题', structuredAttempts)],
        })
      }
      legacyAttempts += 1
      record.outcome = 'legacy'
      return aiResult(`job-legacy-${legacyAttempts}`, {
        summary: '旧版单阶段页面分析',
        transcript: `## 旧版页面\n\n旧版单阶段读取：第 ${pageNumber} 页`,
        questions: [questionFor(input, '旧版提取题', legacyAttempts)],
      })
    },
  }
  return { ai, calls, get structuredAttempts() { return structuredAttempts } }
}

/** 文本导入 fake AI：可切换整体故障，也可让指定块抛 AI_OUTPUT_TRUNCATED。 */
function makeTextAi(options = {}) {
  const calls = []
  const state = { healthy: options.healthy ?? true, failChunkIndex: options.failChunkIndex ?? null }
  const ai = {
    status: async () => ({ available: true }),
    classifyDocument: async () => classifyOk(),
    answerQuestions: async () => ({ jobId: 'noop', data: [] }),
    analyzeImport: async (input) => {
      const index = Number.isInteger(input.chunk?.index) ? input.chunk.index
        : Number.isInteger(input.window?.index) ? input.window.index : 0
      calls.push({ index, stage: input.stage, pages: input.pages?.length ?? 0 })
      if (!state.healthy) throw new Error('simulated AI outage')
      if (state.failChunkIndex !== null && index === state.failChunkIndex) {
        throw new LearnError('AI_OUTPUT_TRUNCATED', '模型输出被截断：finish.kind=max-tokens')
      }
      return aiResult(`job-chunk-${index}-${calls.length}`, {
        summary: `第 ${index + 1} 块 AI 摘要`,
        transcript: input.pages?.length ? `第 ${index + 1} 页 AI 转写` : '',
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

test('text import marks a truncated chunk failed, keeps its error and still previews other chunks', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makeTextAi({ failChunkIndex: 0 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'truncated.md' })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')

    assert.equal(ready.job.status, 'preview_ready', `expected preview_ready because other chunks succeeded, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    assert.ok(ready.job.progress.totalChunks >= 2, 'fixture should produce multiple text chunks')
    assert.deepEqual(ready.job.progress.failedChunks, [0])
    assert.ok(ready.preview.coverage.failedChunks.includes(0))
    const failedChunk = service.store.listImportChunks(started.job.id).find(chunk => chunk.index === 0)
    assert.ok(failedChunk, 'failed chunk row should exist')
    assert.equal(failedChunk.status, 'failed')
    assert.match(String(failedChunk.error ?? ''), /模型输出被截断/)
    assert.match(String(failedChunk.error ?? ''), /max-tokens/)
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks - 1)
    assert.ok(ready.preview.questions.length >= 1, 'successful chunks should still produce AI questions')
    assert.ok(fake.calls.filter(call => call.index !== 0).length >= 1, 'other chunks should still be analyzed')
  } finally { cleanup() }
})

test('page import transcribes one page per window, then extracts questions from structured transcript slices', macOnly, async () => {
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
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')

    assert.equal(ready.job.status, 'preview_ready', `expected preview_ready, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    assert.equal(ready.job.inputMode, 'pages')
    const transcribes = fake.calls.filter(call => call.stage === 'transcribe')
    const structured = fake.calls.filter(call => call.stage === 'structured')
    assert.ok(transcribes.length >= 2, `two pages should produce at least two 1-page transcribe windows, got ${transcribes.length}`)
    for (const call of transcribes) assert.equal(call.pages, 1, 'each transcribe window must receive exactly one page')
    assert.ok(structured.length >= 1, 'structured stage must be called for transcript extraction')
    assert.ok(structured.every(call => call.textLength > 0), 'structured stage must receive transcript text')
    assert.ok(structured.every(call => call.pages === 0), 'structured stage must work on transcript text, not page images')
    assert.match(String(ready.preview.transcript ?? ''), /第 1 页/)
    assert.match(String(ready.preview.transcript ?? ''), /第 2 页/)
    assert.ok(ready.preview.questions.some(q => /结构化提取题/.test(q.content)), 'preview should include questions from the structured stage')
    assert.ok(!ready.preview.questions.some(q => /旧版提取题/.test(q.content)), 'legacy one-stage result must not be used')
  } finally { cleanup() }
})

test('structured extraction splits an oversized transcript slice after AI_OUTPUT_TRUNCATED and still finishes', macOnly, async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = makePageAi({ truncateFirstStructured: true })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const pdf = makeMiniPdf(2)
    const started = await service.dispatch('imports.start', {
      spaceId, fileName: 'adaptive-pages.pdf', mime: 'application/pdf', base64: pdf.toString('base64'),
    })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')

    assert.equal(ready.job.status, 'preview_ready', `truncation should be recovered by splitting, got ${ready.job.status}: ${ready.job.error ?? ''}`)
    const structured = fake.calls.filter(call => call.stage === 'structured')
    assert.ok(structured.length >= 2, `expected a retry after the first structured truncation, got ${structured.length} call(s)`)
    assert.equal(structured[0].outcome, 'truncated')
    const recovered = structured.filter(call => call.outcome === 'ok')
    assert.ok(recovered.length >= 1, 'at least one smaller structured slice should succeed')
    assert.ok(
      recovered.some(call => call.textLength < structured[0].textLength),
      'automatic split should retry with a shorter transcript slice than the truncated one',
    )
    assert.ok(ready.preview.questions.some(q => /结构化提取题/.test(q.content)), 'recovered slices should produce AI questions')
    assert.deepEqual(ready.job.progress.failedChunks, [])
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

test('page transcribe truncation fails the page chunk and keeps the truncation error', macOnly, async () => {
  const { service, cleanup } = makeService()
  try {
    const calls = []
    const fake = {
      status: async () => ({ available: true }),
      classifyDocument: async () => classifyOk(),
      answerQuestions: async () => ({ jobId: 'noop', data: [] }),
      analyzeImport: async (input) => {
        calls.push({ stage: input.stage, pages: input.pages?.length ?? 0 })
        throw new LearnError('AI_OUTPUT_TRUNCATED', '页面转写被截断：finish.kind=max-tokens')
      },
    }
    service.ai = fake
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', {
      spaceId, fileName: 'truncated.png', mime: 'image/png', base64: TINY_PNG,
    })
    const finished = await waitJob(service, spaceId, started.job.id, s => ['failed', 'preview_ready', 'preview'].includes(s.job.status))

    assert.equal(finished.job.status, 'failed', `expected failed when page transcription fails, got ${finished.job.status}`)
    assert.ok(finished.job.progress.failedChunks.length > 0, 'failedChunks should report the failed page chunk')
    const rows = service.store.listImportChunks(started.job.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed')
    assert.match(String(rows[0].error ?? ''), /页面转写被截断/)
    assert.match(String(rows[0].error ?? ''), /max-tokens/)
    const failureText = [finished.job.error, finished.job.summary].filter(Boolean).join('\n')
    assert.ok(failureText.trim().length > 0, 'failed page job should expose failure information in error/summary')
    assert.match(failureText, /失败|未完成|错误|无法|截断|AI_OUTPUT_TRUNCATED/)
    assert.ok(calls.length >= 1, 'truncated analyzeImport should have been called')
  } finally { cleanup() }
})
