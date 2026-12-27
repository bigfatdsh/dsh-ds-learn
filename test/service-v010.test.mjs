import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function makeHarness(dailyAiLimit = 30) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-service-v010-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  store.updateSettings({ dailyAiLimit })
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    store, space, service,
    cleanup: () => { try { store.close() } catch { /* already closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function questionFor(input, n) {
  const page = (input.chunk?.index ?? 0) + 1
  return {
    key: `q${n}`, spaceId: input.spaceId, content: `第 ${page} 页题目 ${n}：1+1=?`, type: 'single',
    options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }], answer: { choice: 'A' }, answerText: 'A',
    explanation: '2', difficulty: 1, subject: '数学', tags: ['已有标签'], selected: true, sourcePage: page,
    source: { kind: 'file', fileName: input.sourceName, chunkIndex: input.chunk?.index, page },
    answerSource: 'material', answerStatus: 'ready',
  }
}

function makeFakeAI(h, options = {}) {
  const { store, space } = h
  const calls = []
  const ai = {
    status: async () => ({ available: true }),
    analyzeImport: async (input) => {
      calls.push(input)
      const n = calls.length
      const count = typeof options.jobsFor === 'function' ? options.jobsFor(n, input) : (options.jobsFor ?? 1)
      for (let i = 0; i < count; i++) {
        const job = store.createAiJob({
          spaceId: space.id, kind: 'import.analyze', batchId: input.batchId, runId: input.runId,
          stage: input.stage, summary: 'fake minimal extraction',
        })
        store.updateAiJob(job.id, { status: 'done' })
      }
      if (options.delayMs) await sleep(options.delayMs)
      if (options.failWhen?.(input, n)) {
        throw Object.assign(new Error('模拟分块失败'), { code: 'AI_FAKE_FAILED' })
      }
      const data = options.makeData
        ? options.makeData(input, n)
        : { summary: '', nodes: [], edges: [], questions: [questionFor(input, n)], answerKeys: [], transcript: '' }
      return {
        jobId: `fake-${n}`,
        data,
      }
    },
  }
  return { ai, calls }
}

async function waitJob(service, spaceId, jobId, pred, timeoutMs = 8000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (pred(last)) return last
    await sleep(15)
  }
  throw new Error('job wait timeout: ' + JSON.stringify(last?.job?.progress ?? last?.job))
}

async function waitStoredJob(store, spaceId, jobId, pred, timeoutMs = 8000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = store.getImportBatch(spaceId, jobId)
    if (pred(last)) return last
    await sleep(15)
  }
  throw new Error('stored job wait timeout: ' + JSON.stringify(last?.progress))
}

test('dailyAiLimit=0 does not block import start or AI analysis', async () => {
  const h = makeHarness(0)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(300), fileName: 'zero-limit.txt',
    })
    assert.equal(started.job.status, 'analyzing')
    const ready = await waitJob(h.service, h.space.id, started.job.id, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.status, 'preview_ready')
    assert.ok(fake.calls.length >= 1)
    assert.ok(ready.job.progress.analyzedChunks >= 1)
    const budget = await h.service.dispatch('ai.budget', {})
    assert.ok(budget.usedToday >= fake.calls.length)
    assert.equal(Object.hasOwn(budget, 'dailyLimit'), false)
    assert.equal(Object.hasOwn(budget, 'remainingToday'), false)
  } finally {
    h.cleanup()
  }
})
test('minimal extraction keeps successful chunks, reports partial, and retry changes only unfinished work', async () => {
  const h = makeHarness(30)
  try {
    let firstFailure = true
    const fake = makeFakeAI(h, {
      failWhen: (input) => {
        if (input.chunk?.index === 1 && firstFailure) { firstFailure = false; return true }
        return false
      },
    })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(12000), fileName: 'six-chunks.txt',
    })
    const jobId = started.job.id
    assert.equal(started.job.progress.totalChunks, 6)
    assert.equal(started.job.progress.budgetLimit, 18)
    const partial = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'partial')
    assert.equal(partial.job.progress.stage, 'partial')
    assert.equal(partial.job.progress.analyzedChunks, 5)
    assert.deepEqual(partial.job.progress.failedChunks, [1])
    assert.equal(partial.job.progress.chunkFailures[0].code, 'AI_FAKE_FAILED')
    assert.match(partial.job.error, /仅完成 5\/6/)
    assert.match(partial.job.error, /尚未就绪/)
    assert.ok(partial.preview)
    assert.equal(partial.preview.questions.length, 5)
    assert.ok(partial.preview.questions.every(q => Number.isInteger(q.sourcePage)))
    assert.deepEqual(partial.preview.coverage, { totalChunks: 6, analyzedChunks: 5, failedChunks: [1] })
    assert.match(partial.preview.transcript, /^【题目优先索引/)
    assert.match(partial.preview.transcript, /不代表完整原文/)
    assert.ok(partial.preview.warnings.some(w => /未自动执行全文转写/.test(w)))
    assert.ok(partial.preview.warnings.some(w => /未生成全文转写/.test(w)))
    assert.match(partial.preview.summary, /仅完成 5\/6/)
    assert.equal(fake.calls.length, 6)
    assert.ok(fake.calls.every(c => c.stage === 'questions' && c.reasoningEffort === 'off' && c.maxTokens === 16000))
    assert.ok(fake.calls.every(c => !('pages' in c) && c.text.length > 0))

    const draft = h.store.getImportPreview(h.space.id, jobId)
    draft.warnings.push('基线警告：导入来源附带的说明')
    h.store.updateImportJob(h.space.id, jobId, { proposal: draft })
    // Old rows that said preview_ready while failedChunks was non-empty are normalized on read, not rewritten.
    h.store.db.prepare("UPDATE import_batches SET status='preview_ready', error=NULL WHERE id=?").run(jobId)
    const legacy = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId })
    assert.equal(legacy.job.status, 'partial')
    assert.match(legacy.job.error, /旧记录状态校正/)
    assert.ok(legacy.preview)

    const retrying = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' })
    assert.equal(retrying.job.status, 'analyzing')
    assert.equal(retrying.job.progress.retryCount, 1)
    assert.deepEqual(retrying.job.progress.failedChunks, [])
    const ready = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, 6)
    assert.equal(ready.job.progress.callsUsed, 7)
    assert.equal(ready.job.progress.retryCount, 1)
    assert.equal(ready.job.error, undefined)
    assert.equal(ready.preview.questions.length, 6)
    assert.match(ready.preview.summary, /已完成 6\/6/)
    assert.ok(ready.preview.warnings.every(w => !/题目优先模式仅完成|未完成模型分析|额度阻断/.test(w)), 'retry success must drop stale partial warnings')
    assert.ok(ready.preview.warnings.includes('基线警告：导入来源附带的说明'))
    const chunkOne = fake.calls.filter(c => c.chunk?.index === 1)
    assert.equal(chunkOne.length, 2)
    assert.equal(chunkOne[0].maxTokens, 16000)
    assert.equal(chunkOne[1].maxTokens, 24000)
    assert.equal(fake.calls.filter(c => c.chunk?.index !== 1).length, 5)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('dailyAiLimit=1 no longer stops later chunks or transitions to blocked', async () => {
  const h = makeHarness(1)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(12000), fileName: 'over-old-limit.txt',
    })
    const ready = await waitJob(h.service, h.space.id, started.job.id, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(fake.calls.length, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.budgetBlocked, false)
    assert.ok(fake.calls.length > 1)
  } finally {
    h.cleanup()
  }
})
test('the former per-batch call cap no longer stops chunks even with hundreds of legacy calls', async () => {
  const h = makeHarness(0)
  try {
    const fake = makeFakeAI(h, { jobsFor: () => 4 })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(12000), fileName: 'many-old-calls.txt',
    })
    const ready = await waitJob(h.service, h.space.id, started.job.id, s => s.job.status === 'preview_ready')
    assert.equal(fake.calls.length, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.budgetBlocked, false)
    assert.ok((ready.job.progress.callsUsed ?? 0) > fake.calls.length)
  } finally {
    h.cleanup()
  }
})
test('an all-failed batch can still be retried after the old daily/per-batch limits would have rejected it', async () => {
  const h = makeHarness(0)
  try {
    const failing = makeFakeAI(h, { failWhen: () => true })
    h.service.ai = failing.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'all-failed-retry.txt',
    })
    const jobId = started.job.id
    const failed = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'failed')
    assert.equal(failed.job.progress.analyzedChunks, 0)
    const retryable = h.store.getImportBatch(h.space.id, jobId).retryable
    assert.equal(retryable, true)
    const succeeding = makeFakeAI(h)
    h.service.ai = succeeding.ai
    const retrying = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' })
    assert.equal(retrying.job.status, 'analyzing')
    const ready = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'preview_ready')
    assert.ok(ready.job.progress.analyzedChunks >= 1)
    assert.ok(succeeding.calls.length >= 1)
  } finally {
    h.cleanup()
  }
})
test('retry reports IMPORT_BUSY while the handle is alive and IMPORT_NOT_RETRYABLE when complete', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h, { delayMs: 120 })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'busy.txt',
    })
    const jobId = started.job.id
    await assert.rejects(
      () => h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' }),
      (error) => error.code === 'IMPORT_BUSY',
    )
    const ready = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.job.retryable, false)
    await assert.rejects(
      () => h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' }),
      (error) => error.code === 'IMPORT_NOT_RETRYABLE',
    )
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('partial result is visible via listPage and commit requires explicit allowPartial', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h, { failWhen: (input) => input.chunk?.index === 1 })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'commit-partial.txt',
    })
    const jobId = started.job.id
    const partial = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'partial')
    assert.equal(partial.preview.questions.length, 1)
    const page = await h.service.dispatch('imports.listPage', { spaceId: h.space.id, limit: 10 })
    assert.equal(page.total, 1)
    assert.equal(page.items[0].id, jobId)
    assert.equal(page.items[0].status, 'partial')
    assert.equal(page.items[0].retryable, true)
    await assert.rejects(
      () => h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId }),
      (error) => error.code === 'IMPORT_INCOMPLETE',
    )
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId, allowPartial: true })
    assert.equal(committed.batch.status, 'committed')
    assert.equal(committed.created.questions.length, 1)
    assert.equal(committed.created.nodes.length, 0)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('page images go straight to the questions stage without transcribe or transcript requirements', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const image = fs.readFileSync('test/fixtures/b1-pages/page-0001.png')
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, fileName: 'page-0001.png', mime: 'image/png', base64: image.toString('base64'),
    })
    const jobId = started.job.id
    const ready = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    assert.equal(fake.calls.length, 1)
    assert.equal(fake.calls[0].stage, 'questions')
    assert.equal(fake.calls[0].text, '')
    assert.equal(fake.calls[0].pages.length, 1)
    assert.equal(fake.calls[0].reasoningEffort, 'off')
    assert.equal(fake.calls[0].maxTokens, 16000)
    assert.equal(ready.job.progress.analyzedChunks, 1)
    assert.equal(ready.preview.questions.length, 1)
    assert.equal(ready.preview.questions[0].sourcePage, 1)
    assert.equal(ready.preview.documentPlan.inputMode, 'pages')
    assert.equal(ready.preview.documentPlan.pageCount, 1)
    assert.match(ready.preview.transcript, /^【题目优先索引/)
    assert.ok(ready.preview.warnings.some(w => /未生成全文转写/.test(w)))
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('resuming a paused import with dailyAiLimit=0 continues pending chunks without blocking them', async () => {
  const h = makeHarness(0)
  try {
    const fake = makeFakeAI(h, { delayMs: 150 })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(6000), fileName: 'resume-zero.txt',
    })
    const jobId = started.job.id
    await sleep(20)
    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'pause' })
    const paused = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'paused')
    assert.equal(paused.job.status, 'paused')
    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'resume' })
    const ready = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.budgetBlocked, false)
    assert.ok(fake.calls.length >= ready.job.progress.totalChunks)
  } finally {
    h.cleanup()
  }
})
test('cancel keeps completed chunks, exposes a commit-capable partial view, and requires explicit allowPartial', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h, { delayMs: 150 })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(12000), fileName: 'cancel.txt',
    })
    const jobId = started.job.id
    await sleep(20)
    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'cancel' })
    const raw = await waitStoredJob(h.store, h.space.id, jobId, (job) => job.status === 'cancelled')
    assert.equal(raw.status, 'cancelled')
    assert.equal(raw.progress.analyzedChunks, 1)
    const view = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId })
    assert.equal(view.job.status, 'partial')
    assert.match(view.job.error, /导入已取消.*显式确认部分导入/)
    assert.equal(view.job.retryable, false)
    assert.match(view.job.retryReason, /已取消/)
    assert.equal(view.preview.questions.length, 1)
    assert.match(view.preview.summary, /仅完成 1\/6/)
    assert.equal(fake.calls.length, 1)
    await assert.rejects(
      () => h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId }),
      (error) => error.code === 'IMPORT_INCOMPLETE' && /已取消.*已完成内容/.test(error.message),
    )
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId, allowPartial: true })
    assert.equal(committed.batch.status, 'committed')
    assert.equal(committed.created.questions.length, 1)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})


test('scope tags are inherited by preview questions and persisted chunk analysis without dropping existing tags', async () => {
  const h = makeHarness(30)
  try {
    await h.service.dispatch('tags.select', { tag: '数学' })
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'scope-tags.txt',
    })
    const ready = await waitJob(h.service, h.space.id, started.job.id, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.preview.questions.length, 2)
    for (const q of ready.preview.questions) {
      assert.ok(q.tags.includes('数学'))
      assert.ok(q.tags.includes('已有标签'))
      assert.equal(new Set(q.tags).size, q.tags.length)
    }
    for (const chunk of h.store.listImportChunks(started.job.id)) {
      const analysis = JSON.parse(chunk.analysis)
      assert.ok(analysis.questions[0].tags.includes('数学'))
      assert.ok(analysis.questions[0].tags.includes('已有标签'))
    }
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: started.job.id })
    assert.equal(committed.created.questions.length, 2)
    const listed = await h.service.dispatch('questions.list', { spaceId: h.space.id, filters: { limit: 100 } })
    assert.equal(listed.total, 2)
    assert.ok(listed.items.every(q => q.tags.includes('数学')))
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('retryCount above the legacy three-tier limit no longer blocks another retry', async () => {
  const h = makeHarness(0)
  try {
    const failing = makeFakeAI(h, { failWhen: () => true })
    h.service.ai = failing.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(300), fileName: 'retry-tier.txt',
    })
    const jobId = started.job.id
    await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'failed')
    const current = h.store.getImportBatch(h.space.id, jobId)
    h.store.updateImportJob(h.space.id, jobId, {
      progress: { ...(current.progress ?? { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] }), retryCount: 2, budgetLimit: 3, callsUsed: 99 },
    })
    const succeeding = makeFakeAI(h)
    h.service.ai = succeeding.ai
    const retrying = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' })
    assert.equal(retrying.job.status, 'analyzing')
    const ready = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.ok((ready.job.progress.retryCount ?? 0) >= 3)
    assert.ok(succeeding.calls.length >= 1)
  } finally {
    h.cleanup()
  }
})
test('active paused view is normalized and resuming an all-done paused batch restores preview_ready even at zero budget', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(1000), fileName: 'paused-all-done.txt',
    })
    const jobId = started.job.id
    await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    h.store.updateImportJob(h.space.id, jobId, { status: 'analyzing', stage: 'analyzing', paused: true, error: '模拟暂停中' })
    const view = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId })
    assert.equal(view.job.status, 'paused')
    assert.equal(view.job.paused, true)
    assert.equal(view.job.retryable, false)
    assert.ok(view.preview)
    h.store.updateSettings({ dailyAiLimit: 0 })
    const resumed = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'resume' })
    assert.equal(resumed.job.status, 'preview_ready')
    assert.equal(resumed.job.error, undefined)
    assert.ok(!resumed.job.paused)
    assert.equal(resumed.job.progress.stage, 'ready')
    assert.equal(resumed.job.progress.budgetBlocked, false)
    assert.equal(fake.calls.length, 1)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('legacy preview_ready is narrowed by actual pending chunk rows and can be retried', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const batchId = 'imp_legacy_actual_pending'
    h.store.createImportPreview(h.space.id, {
      batchId, sourceName: 'legacy-pending.txt', sourceKind: 'text', textPreview: '旧预览', summary: '旧预览',
      engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    }, 'A'.repeat(1000))
    h.store.db.prepare(
      'INSERT INTO import_chunks(id,batch_id,chunk_index,start_offset,end_offset,text_hash,status,updated_at,kind,attachments) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run('legacy-pending-chunk', batchId, 0, 0, 1000, 'legacy-pending-hash', 'pending', new Date().toISOString(), 'text', '[]')
    h.store.updateImportJob(h.space.id, batchId, {
      status: 'preview_ready', stage: 'ready',
      progress: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] }, error: null,
    })
    const view = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: batchId })
    assert.equal(view.job.status, 'partial')
    assert.equal(view.job.retryable, true)
    assert.match(view.job.error, /旧记录状态校正/)
    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId: batchId, action: 'retry' })
    const ready = await waitJob(h.service, h.space.id, batchId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.preview.questions.length, 1)
    assert.equal(fake.calls.length, 1)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('legacy progress.callsUsed/budgetLimit no longer block retrying unfinished chunks', async () => {
  const h = makeHarness(0)
  try {
    const failing = makeFakeAI(h, { failWhen: () => true })
    h.service.ai = failing.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(600), fileName: 'legacy-calls-used.txt',
    })
    const jobId = started.job.id
    await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'failed')
    const current = h.store.getImportBatch(h.space.id, jobId)
    h.store.updateImportJob(h.space.id, jobId, {
      progress: { ...(current.progress ?? { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] }), retryCount: 2, budgetLimit: 1, callsUsed: 999 },
    })
    const succeeding = makeFakeAI(h)
    h.service.ai = succeeding.ai
    const retrying = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' })
    assert.equal(retrying.job.status, 'analyzing')
    const ready = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.budgetBlocked, false)
  } finally {
    h.cleanup()
  }
})
test('a terminal job with a not-yet-finally-cleared handle is retryable immediately and retry awaits it', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    const batchId = 'imp_terminal_stale_handle'
    h.store.createImportPreview(h.space.id, {
      batchId, sourceName: 'stale-handle.txt', sourceKind: 'text', textPreview: '旧预览', summary: '旧预览',
      engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] },
    }, 'A'.repeat(1000))
    h.store.db.prepare(
      'INSERT INTO import_chunks(id,batch_id,chunk_index,start_offset,end_offset,text_hash,status,analysis,error,updated_at,kind,attachments) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run('stale-handle-chunk', batchId, 0, 0, 1000, 'stale-handle-hash', 'failed', null, 'old failure', new Date().toISOString(), 'text', '[]')
    h.store.updateImportJob(h.space.id, batchId, {
      status: 'partial', stage: 'partial',
      progress: { totalChunks: 1, analyzedChunks: 0, failedChunks: [0], budgetLimit: 4, callsUsed: 1 },
      error: '旧失败',
    })
    const handle = {
      pauseRequested: false, cancelRequested: false,
      promise: Promise.resolve().then(() => {
        if (h.service.importJobHandles.get(batchId) === handle) h.service.importJobHandles.delete(batchId)
      }),
    }
    h.service.importJobHandles.set(batchId, handle)
    const view = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: batchId })
    assert.equal(view.job.status, 'partial')
    assert.equal(view.job.retryable, true)
    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId: batchId, action: 'retry' })
    const ready = await waitJob(h.service, h.space.id, batchId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.retryCount, 1)
    assert.equal(ready.preview.questions.length, 1)
    assert.equal(fake.calls.length, 1)
    assert.ok(fake.calls[0].maxTokens >= 24000)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('all-done no-question text blocks stay preview_ready with an honest index, warnings, and non-empty document commit', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h, {
      makeData: (input) => ({
        summary: `本页未发现题目：第 ${input.chunk.index + 1} 块为纯知识点目录`,
        noQuestionsReason: '纯知识点目录', transcript: '', nodes: [], edges: [], questions: [], answerKeys: [],
      }),
    })
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'no-questions.txt',
    })
    const jobId = started.job.id
    const ready = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.preview.questions.length, 0)
    assert.deepEqual(ready.preview.coverage, { totalChunks: 2, analyzedChunks: 2, failedChunks: [] })
    assert.match(ready.preview.transcript, /^【题目优先索引：关键路径未做全文转写/)
    assert.ok(ready.preview.transcript.includes('第 1 块 · 本页未发现题目：第 1 块为纯知识点目录'))
    assert.ok(ready.preview.transcript.includes('第 2 块 · 本页未发现题目：第 2 块为纯知识点目录'))
    assert.equal(ready.preview.textPreview, ready.preview.transcript.slice(0, 1800))
    assert.match(ready.preview.summary, /已完成 2\/2 块/)
    assert.match(ready.preview.summary, /0 题/)
    assert.ok(ready.preview.warnings.some(w => /提取到 0 道题/.test(w) && /无题说明索引/.test(w)))
    assert.ok(ready.preview.warnings.every(w => !/可稍后重试|未完成模型分析/.test(w)))
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId })
    assert.equal(committed.batch.status, 'committed')
    assert.equal(committed.created.questions.length, 0)
    assert.equal(committed.created.documents.length, 1)
    const docs = await h.service.dispatch('knowledge.list', { spaceId: h.space.id })
    const doc = await h.service.dispatch('knowledge.get', { spaceId: h.space.id, id: docs[0].id })
    assert.ok(doc.text.includes('A'.repeat(100)))
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('all-done no-question page commits a non-empty no-question index document', async () => {
  const h = makeHarness(30)
  try {
    const fake = makeFakeAI(h, {
      makeData: () => ({
        summary: '本页未发现题目：只有手写笔记', noQuestionsReason: '只有手写笔记',
        transcript: '', nodes: [], edges: [], questions: [], answerKeys: [],
      }),
    })
    h.service.ai = fake.ai
    const image = fs.readFileSync('test/fixtures/b1-pages/page-0001.png')
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, fileName: 'no-questions.png', mime: 'image/png', base64: image.toString('base64'),
    })
    const jobId = started.job.id
    const ready = await waitJob(h.service, h.space.id, jobId, (s) => s.job.status === 'preview_ready')
    assert.equal(ready.preview.questions.length, 0)
    assert.ok(ready.preview.transcript.includes('第 1 页 · 本页未发现题目：只有手写笔记'))
    assert.equal(ready.preview.textPreview, ready.preview.transcript.slice(0, 1800))
    assert.ok(ready.preview.warnings.every(w => !/可稍后重试/.test(w)))
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: jobId })
    assert.equal(committed.created.questions.length, 0)
    assert.equal(committed.created.documents.length, 1)
    const docs = await h.service.dispatch('knowledge.list', { spaceId: h.space.id })
    const doc = await h.service.dispatch('knowledge.get', { spaceId: h.space.id, id: docs[0].id })
    assert.ok(doc.text.includes('本页未发现题目：只有手写笔记'))
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('legacy views backfill missing progress from proposal.coverage without forcing partial when coverage is absent', async () => {
  const h = makeHarness(30)
  try {
    const base = (batchId, coverage) => ({
      batchId, sourceName: 'legacy.txt', sourceKind: 'text', textPreview: '旧预览', summary: '旧预览',
      engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
      ...(coverage ? { coverage } : {}),
    })
    const partialPreview = h.store.createImportPreview(h.space.id, base('imp_cov_partial', { totalChunks: 2, analyzedChunks: 1, failedChunks: [1] }))
    h.store.updateImportJob(h.space.id, partialPreview.batchId, { status: 'preview_ready', error: null })
    const partialView = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: partialPreview.batchId })
    assert.equal(partialView.job.status, 'partial')
    assert.deepEqual(partialView.job.progress, { totalChunks: 2, analyzedChunks: 1, failedChunks: [1] })

    const completePreview = h.store.createImportPreview(h.space.id, base('imp_cov_complete', { totalChunks: 1, analyzedChunks: 1, failedChunks: [] }))
    h.store.updateImportJob(h.space.id, completePreview.batchId, { status: 'preview_ready', error: null })
    const completeView = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: completePreview.batchId })
    assert.equal(completeView.job.status, 'preview_ready')
    assert.deepEqual(completeView.job.progress, { totalChunks: 1, analyzedChunks: 1, failedChunks: [] })

    const unknownPreview = h.store.createImportPreview(h.space.id, base('imp_cov_missing'))
    h.store.updateImportJob(h.space.id, unknownPreview.batchId, { status: 'preview_ready', error: null })
    const unknownView = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: unknownPreview.batchId })
    assert.equal(unknownView.job.status, 'preview_ready')
    assert.equal(unknownView.job.progress, undefined)
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('commit refuses an empty preview_ready batch with no selection and no document text', async () => {
  const h = makeHarness(30)
  try {
    const preview = h.store.createImportPreview(h.space.id, {
      batchId: 'imp_empty_commit_guard', sourceName: 'empty.txt', sourceKind: 'text', textPreview: '',
      summary: '空批次', engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
    })
    h.store.updateImportJob(h.space.id, preview.batchId, { status: 'preview_ready', error: null })
    await assert.rejects(
      () => h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: preview.batchId }),
      (error) => error.code === 'IMPORT_EMPTY',
    )
    assert.equal(h.store.getImportBatch(h.space.id, preview.batchId).status, 'preview_ready')
  } finally {
    await sleep(20)
    h.cleanup()
  }
})

test('legacy budgetBlocked and third-tier metadata do not block retry; final state clears budgetBlocked', async () => {
  const h = makeHarness(0)
  try {
    const failing = makeFakeAI(h, { failWhen: () => true })
    h.service.ai = failing.ai
    const started = await h.service.dispatch('imports.start', {
      spaceId: h.space.id, text: 'A'.repeat(3000), fileName: 'legacy-budget-flag.txt',
    })
    const jobId = started.job.id
    await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'failed')
    const current = h.store.getImportBatch(h.space.id, jobId)
    h.store.updateImportJob(h.space.id, jobId, {
      progress: { ...(current.progress ?? { totalChunks: 1, analyzedChunks: 0, failedChunks: [0] }), retryCount: 2, budgetBlocked: true, budgetLimit: 3, callsUsed: 99 },
    })
    const succeeding = makeFakeAI(h)
    h.service.ai = succeeding.ai
    const retrying = await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId, action: 'retry' })
    assert.equal(retrying.job.status, 'analyzing')
    const ready = await waitJob(h.service, h.space.id, jobId, s => s.job.status === 'preview_ready')
    assert.equal(ready.job.progress.analyzedChunks, ready.job.progress.totalChunks)
    assert.equal(ready.job.progress.budgetBlocked, false)
    assert.ok(succeeding.calls.some(call => call.maxTokens === 32000))
  } finally {
    h.cleanup()
  }
})
test('bootstrap auto-resumes only the newest orphan and pauses older active orphans for manual resume', async () => {
  const h = makeHarness(30)
  try {
    const seedOrphan = (batchId, text, createdAt) => {
      const plan = { title: batchId, kind: 'text', tags: [], chunkCount: 1, charCount: text.length, inputMode: 'text' }
      const chunks = [{ index: 0, start: 0, end: text.length, textHash: `hash-${batchId}`, kind: 'text', attachments: [] }]
      h.store.createImportJob({
        batchId, spaceId: h.space.id, sourceName: `${batchId}.txt`, sourceKind: 'text', textPreview: text.slice(0, 80),
        sourceText: text, sourceHash: `sha-${batchId}`, documentPlan: plan, chunks, summary: '等待恢复', inputMode: 'text',
        initialProposal: {
          batchId, spaceId: h.space.id, sourceName: `${batchId}.txt`, sourceKind: 'text', textPreview: text.slice(0, 80),
          summary: '等待恢复', questions: [], nodes: [], edges: [], warnings: [], parsedAt: createdAt,
          engine: 'pending', coverage: { totalChunks: 1, analyzedChunks: 0, failedChunks: [] }, documentPlan: plan,
        },
      })
      h.store.updateImportJob(h.space.id, batchId, { status: 'analyzing', stage: 'analyzing', paused: false })
      h.store.db.prepare('UPDATE import_batches SET created_at=? WHERE id=?').run(createdAt, batchId)
    }
    const oldId = 'imp_orphan_old'
    const newId = 'imp_orphan_new'
    seedOrphan(oldId, 'A'.repeat(1000), '2026-12-27T00:00:00.000Z')
    seedOrphan(newId, 'B'.repeat(1000), '2026-12-27T00:00:01.000Z')
    const fake = makeFakeAI(h)
    h.service.ai = fake.ai
    await h.service.dispatch('app.bootstrap', {})

    const oldRaw = h.store.getImportBatch(h.space.id, oldId)
    assert.equal(oldRaw.status, 'paused')
    assert.equal(oldRaw.paused, true)
    assert.match(oldRaw.progress.message, /竞争额度.*手动继续/)
    assert.equal(h.store.db.prepare('SELECT stage FROM import_batches WHERE id=?').get(oldId).stage, 'paused')
    const newest = await waitJob(h.service, h.space.id, newId, (s) => s.job.status === 'preview_ready')
    assert.equal(newest.preview.questions.length, 1)
    assert.deepEqual(fake.calls.map(c => c.batchId), [newId])

    await h.service.dispatch('imports.control', { spaceId: h.space.id, jobId: oldId, action: 'resume' })
    const oldReady = await waitJob(h.service, h.space.id, oldId, (s) => s.job.status === 'preview_ready')
    assert.equal(oldReady.preview.questions.length, 1)
    assert.deepEqual(fake.calls.map(c => c.batchId), [newId, oldId])
  } finally {
    await sleep(20)
    h.cleanup()
  }
})
