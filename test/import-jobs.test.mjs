import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-import-jobs-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function longText() {
  const parts = []
  for (let i = 0; i < 18; i++) parts.push(`## 第 ${i + 1} 节\n\n` + `知识内容第 ${i + 1} 段。`.repeat(32))
  return parts.join('\n\n')
}

function fakeJobAi(opts = {}) {
  const calls = []
  const details = []
  const counters = { classify: 0, answer: 0 }
  let failedOnce = false
  return {
    calls,
    details,
    counters,
    ai: {
      status: async () => ({ available: true }),
      classifyDocument: async () => {
        counters.classify += 1
        return { jobId: 'job-classify', data: { docType: 'exam', subjectTags: ['数学'], outline: ['一、填空题'], summary: '数学复习题' } }
      },
      analyzeImport: async (input) => {
        const index = input.chunk.index
        calls.push(index)
        details.push({
          index, stage: input.stage, reasoningEffort: input.reasoningEffort,
          batchId: input.batchId, maxTokens: input.maxTokens,
        })
        if (opts.delayMs) await sleep(opts.delayMs)
        if (opts.failOnceIndex === index && !failedOnce) { failedOnce = true; throw new Error('simulated failed chunk') }
        return {
          jobId: `job-chunk-${index}`,
          data: {
            summary: `第 ${index + 1} 块摘要`, nodes: [], edges: [],
            questions: [{
              key: 'qAI1', spaceId: input.spaceId, content: `第 ${index + 1} 块 AI 题：1+1=?`, type: 'numeric', options: [],
              answer: { type: 'numeric', value: 2 }, answerText: '2', difficulty: 1, subject: '数学', tags: [],
              aiGenerated: true, selected: true, source: { kind: 'file', fileName: input.sourceName, chunkIndex: index },
              answerSource: 'material', answerStatus: 'ready',
            }],
          },
        }
      },
      answerQuestions: async () => {
        counters.answer += 1
        return { jobId: 'noop', data: [] }
      },
    },
  }
}

async function waitJob(service, spaceId, jobId, pred, timeoutMs = 5000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (pred(last)) return last
    await sleep(15)
  }
  throw new Error('job wait timeout: ' + JSON.stringify(last?.job?.progress))
}

test('imports.start runs in the background with questions-only per-chunk progress and eventual preview', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakeJobAi({ delayMs: 8 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: '复习题.md' })
    assert.ok(['queued', 'analyzing'].includes(started.job.status))
    assert.equal(started.preview, undefined)
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(ready.job.docType, undefined)
    assert.deepEqual(ready.job.outline, [])
    assert.equal(ready.job.sourceHash?.length, 64)
    assert.equal(ready.preview.engine, 'ai')
    assert.equal(ready.preview.documentPlan.docType, undefined)
    assert.equal(ready.preview.questions.length, ready.job.progress.totalChunks)
    assert.deepEqual(fake.calls.sort((a, b) => a - b), Array.from({ length: ready.job.progress.totalChunks }, (_, i) => i))
    assert.ok(fake.details.every(call => call.stage === 'questions' && call.reasoningEffort === 'off'))
    assert.ok(fake.details.every(call => call.batchId === started.job.id))
    assert.equal(fake.counters.classify, 0, 'v0.10 questions-only import must not call classifyDocument')
    assert.equal(fake.counters.answer, 0, 'v0.10 questions-only import must not trigger answer filling')
  } finally { cleanup() }
})

test('pause mid-analysis stops before finishing chunks; resume continues from persisted checkpoints', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakeJobAi({ delayMs: 45 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: '暂停测试.md' })
    // Wait for at least one chunk done, then request pause while later chunks are still pending.
    await waitJob(service, spaceId, started.job.id, s => (s.job.progress?.analyzedChunks ?? 0) >= 1)
    await service.dispatch('imports.control', { spaceId, jobId: started.job.id, action: 'pause' })
    const paused = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'paused')
    assert.equal(paused.job.paused, true)
    assert.ok(paused.job.progress.analyzedChunks < paused.job.progress.totalChunks)
    const callsAtPause = fake.calls.length
    await service.dispatch('imports.control', { spaceId, jobId: started.job.id, action: 'resume' })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.status, 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    // resume must not redo already-finished chunks
    assert.equal(new Set(fake.calls).size, fake.calls.length)
    assert.ok(fake.calls.length > callsAtPause)
  } finally { cleanup() }
})

test('a second identical questions-only import is analyzed per chunk instead of silently reusing prior analysis', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakeJobAi({ delayMs: 2 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const first = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'a.md' })
    await waitJob(service, spaceId, first.job.id, s => s.job.status === 'preview_ready')
    const firstCalls = fake.calls.length
    assert.ok(firstCalls > 1)
    const second = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'a-copy.md' })
    assert.ok(second.job.progress?.totalChunks > 1)
    const ready = await waitJob(service, spaceId, second.job.id, s => s.job.status === 'preview_ready')
    assert.equal(fake.calls.length, firstCalls * 2, 'both imports should run questions-only analysis for every chunk')
    assert.equal(ready.preview.questions.length, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.ok(fake.details.slice(firstCalls).every(call => call.stage === 'questions' && call.batchId === second.job.id))
    assert.ok(!ready.preview.warnings.some(w => /相同内容|缓存/.test(w)))
  } finally { cleanup() }
})

test('failed chunks end partial and retry re-runs only the failed chunk', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakeJobAi({ delayMs: 2, failOnceIndex: 1 })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, text: longText(), fileName: 'retry.md' })
    const partial = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'partial')
    assert.equal(partial.job.status, 'partial')
    assert.deepEqual(partial.job.progress.failedChunks, [1])
    assert.ok(partial.preview.coverage.failedChunks.includes(1))
    assert.ok(partial.preview.warnings.some(w => /未完成模型分析/.test(w)))
    await sleep(60)
    await service.dispatch('imports.control', { spaceId, jobId: started.job.id, action: 'retry' })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' && (s.job.progress?.failedChunks?.length ?? 0) === 0)
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.deepEqual(ready.preview.coverage.failedChunks, [])
    assert.equal(fake.calls.filter(i => i === 1).length, 2, 'only failed chunk re-run (plus cache for others)')
    assert.equal(fake.calls.filter(i => i !== 1).length, ready.job.progress.totalChunks - 1)
  } finally { cleanup() }
})
