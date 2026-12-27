import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
let batchSeq = 0

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v014-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function makeFakeAI(overrides = {}) {
  const calls = { reviews: [], answers: [] }
  const ai = {
    reviewConflictingAnswers: async (input) => {
      calls.reviews.push(input)
      if (overrides.review) return overrides.review(input, calls.reviews.length)
      return { jobId: `review-${calls.reviews.length}`, data: [] }
    },
    answerQuestions: async (input) => {
      calls.answers.push(input)
      if (overrides.answer) return overrides.answer(input, calls.answers.length)
      return {
        jobId: `answer-${calls.answers.length}`,
        data: input.items.map(item => ({
          id: item.id, solvable: true, confidence: 0.9, reasoning: '独立复核推理',
          answer: {
            spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
            answer: { type: item.type, choice: 'A' }, answerText: 'A', explanation: '独立复核解析',
          },
        })),
      }
    },
  }
  return { ai, calls }
}

function draftFor() {
  return {
    first: {
      answer: { type: 'single', choice: 'A' }, answerText: 'A', confidence: 0.8,
      evidence: '第一候选证据', reasoning: '第一候选推理',
    },
    second: {
      answer: { type: 'single', choice: 'B' }, answerText: 'B', confidence: 0.7,
      evidence: '第二候选证据', reasoning: '第二候选推理',
    },
    judgeReason: '两遍答案不一致',
  }
}

function addVerified(h, overrides = {}) {
  return h.store.createQuestion({
    spaceId: h.space.id, content: '高置信已验证题', type: 'short',
    answer: { type: 'short', reference: '参考要点' }, answerText: '参考要点', explanation: '已有解析',
    subject: '数学', tags: ['自动确认'], status: 'needs_review',
    answerSource: 'ai_verified', answerStatus: 'ready', answerConfidence: 0.9,
    source: { kind: 'file', fileName: '来源.pdf' },
    ...overrides,
  })
}

function addConflict(h, overrides = {}) {
  const { draft = draftFor(), ...rest } = overrides
  return h.store.createQuestion({
    spaceId: h.space.id, content: '等待复核冲突题', type: 'single',
    options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }], answer: {}, answerText: '',
    explanation: '', subject: '数学', tags: ['自动确认'], status: 'needs_review',
    answerSource: 'ai_conflict', answerStatus: 'conflict', answerConfidence: 0.6,
    answerDraft: JSON.stringify(draft),
    source: { kind: 'file', fileName: '来源.pdf' },
    ...rest,
  })
}

function previewQuestion(h, key, overrides = {}) {
  return {
    key, spaceId: h.space.id, content: `题目 ${key}`, type: 'single',
    options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
    answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '已有解析',
    subject: '数学', tags: [], difficulty: 3, selected: true, status: 'needs_review',
    answerSource: 'material', answerStatus: 'ready',
    ...overrides,
  }
}

function commitBatch(h, questions, batchId) {
  const id = batchId ?? `imp_auto_${++batchSeq}`
  const sourceText = '自动确认测试材料。'
  h.store.createImportPreview(h.space.id, {
    batchId: id, sourceName: `${id}.txt`, sourceKind: 'text', textPreview: sourceText,
    summary: '自动确认测试导入', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    documentPlan: { title: '自动确认测试', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
    parsedAt: new Date().toISOString(),
  }, sourceText)
  h.store.commitImport(h.space.id, id, undefined, { allowPartial: false })
  return h.store.getImportBatch(h.space.id, id)
}

test('autoConfirm confirms high-confidence verified questions without AI, respects activeTag and leaves low confidence pending', async () => {
  const h = makeHarness()
  try {
    const high = addVerified(h, { content: '高置信题 A', answerConfidence: 0.92 })
    const highSpecOnly = addVerified(h, {
      content: '高置信题 B（仅 spec）', type: 'fill', options: [], answerText: '', answerConfidence: 0.85,
      answer: { type: 'fill', accepted: ['42'] },
    })
    const low = addVerified(h, { content: '低置信题', answerConfidence: 0.84 })
    const outside = addVerified(h, { content: '其他标签题', tags: [] })
    h.store.setActiveTag('自动确认')
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const result = await h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    assert.equal(result.scanned, 3)
    assert.equal(result.confirmed, 2)
    assert.equal(result.adjudicated, 0)
    assert.equal(result.remaining, 1)
    assert.equal(result.failed, 0)
    assert.deepEqual(new Set(result.confirmedIds), new Set([high.id, highSpecOnly.id]))
    assert.deepEqual(result.remainingIds, [low.id])
    assert.equal(fake.calls.reviews.length, 0)
    assert.equal(h.store.getQuestion(h.space.id, high.id).status, 'active')
    assert.equal(h.store.getQuestion(h.space.id, high.id).answerSource, 'ai_verified')
    assert.equal(h.store.getQuestion(h.space.id, high.id).answerText, '参考要点')
    assert.equal(h.store.getQuestion(h.space.id, highSpecOnly.id).status, 'active')
    assert.equal(h.store.getQuestion(h.space.id, low.id).status, 'needs_review')
    assert.equal(h.store.getQuestion(h.space.id, outside.id).status, 'needs_review')
    assert.match(result.messages.at(-1), /自动确认完成/)
    assert.ok(h.store.listAudit(h.space.id, 50).some(a => a.kind === 'question.auto_confirm' && Array.isArray(a.diff?.confirmedIds) && a.diff.confirmedIds.includes(high.id)))
  } finally {
    h.cleanup()
  }
})

test('autoConfirm adjudicates high-confidence conflicts as ai_adjudicated, preserves explanations, audits, and refreshes import enrichment stats', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_auto_resolve'
    commitBatch(h, [
      previewQuestion(h, 'A', { content: '导入已验证题' }),
      previewQuestion(h, 'B', { content: '导入冲突题一', explanation: '原有解析' }),
      previewQuestion(h, 'C', { content: '导入冲突题二', explanation: '' }),
    ], batchId)
    const owned = new Map(h.store.listImportOwnedQuestions(h.space.id, batchId).map(q => [q.content, q]))
    const verified = owned.get('导入已验证题')
    const conflict1 = owned.get('导入冲突题一')
    const conflict2 = owned.get('导入冲突题二')
    h.store.updateQuestion(h.space.id, verified.id, {
      answerSource: 'ai_verified', answerStatus: 'ready', answerConfidence: 0.9, status: 'needs_review',
    })
    h.store.updateQuestion(h.space.id, conflict1.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', answerConfidence: 0.6, status: 'needs_review',
      answerDraft: JSON.stringify(draftFor()),
    })
    h.store.updateQuestion(h.space.id, conflict2.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', answerConfidence: 0.6, status: 'needs_review',
      answerDraft: JSON.stringify(draftFor()),
    })
    const now = new Date().toISOString()
    h.store.setImportEnrichment(h.space.id, batchId, {
      state: 'partial', stage: 'answers', startedAt: now, updatedAt: now, finishedAt: '2020-01-01T00:00:00.000Z',
      callsUsed: 0, retryable: true, budgetBlocked: true, error: '旧失败：冲突尚未解决',
      message: '旧失败消息：请稍后重试',
      classification: { total: 3, updated: 3, failed: 0, skipped: 0 },
      answers: { total: 3, filled: 1, conflicts: 2, unresolved: 0 },
      similar: { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 },
    })
    const fake = makeFakeAI({
      review: (input) => ({
        jobId: 'review-resolve',
        data: input.items.map(item => ({
          id: item.id, resolved: true,
          answer: { type: 'single', choice: 'A' }, answerText: 'A',
          explanation: item.id === conflict2.id ? 'AI 复核解析二' : 'AI 复核解析一',
          confidence: item.id === conflict2.id ? 0.88 : 0.92,
          reason: item.id === conflict2.id ? 'AI 复核理由二' : 'AI 复核理由一',
        })),
      }),
    })
    h.service.ai = fake.ai
    const result = await h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    assert.equal(result.scanned, 3)
    assert.equal(result.confirmed, 1)
    assert.equal(result.adjudicated, 2)
    assert.equal(result.remaining, 0)
    assert.equal(result.failed, 0)
    assert.deepEqual(result.confirmedIds, [verified.id])
    assert.deepEqual(result.remainingIds, [])
    assert.equal(fake.calls.reviews.length, 1)
    assert.equal(fake.calls.reviews[0].batchId, batchId)
    assert.match(String(fake.calls.reviews[0].runId), /^auto_confirm_/)
    assert.equal(fake.calls.reviews[0].items.length, 2)

    const first = h.store.getQuestion(h.space.id, conflict1.id)
    assert.equal(first.status, 'active')
    assert.equal(first.answerSource, 'ai_adjudicated')
    assert.equal(first.answerStatus, 'ready')
    assert.equal(first.answer.choice, 'A')
    assert.equal(first.answerText, 'A')
    assert.equal(first.answerConfidence, 0.92)
    assert.equal(first.answerReasoning, 'AI 复核理由一')
    assert.equal(first.explanation, '原有解析', 'existing non-empty explanation should be preserved')
    assert.equal(first.answerDraft, undefined)
    assert.ok(first.answerVerifiedAt)
    const second = h.store.getQuestion(h.space.id, conflict2.id)
    assert.equal(second.answerSource, 'ai_adjudicated')
    assert.equal(second.answerConfidence, 0.88)
    assert.equal(second.explanation, 'AI 复核解析二')
    assert.equal(second.answerReasoning, 'AI 复核理由二')
    assert.equal(second.answerDraft, undefined)
    assert.equal(h.store.getQuestion(h.space.id, verified.id).status, 'active')

    const audits = h.store.listAudit(h.space.id, 80)
    assert.equal(audits.filter(a => a.kind === 'question.conflict.adjudicate').length, 2)
    const summaryAudit = audits.find(a => a.kind === 'question.auto_confirm' && a.diff?.adjudicatedIds)
    assert.ok(summaryAudit)
    assert.deepEqual(new Set(summaryAudit.diff.confirmedIds), new Set([verified.id]))
    assert.deepEqual(new Set(summaryAudit.diff.adjudicatedIds), new Set([conflict1.id, conflict2.id]))
    const enrichment = h.store.getImportBatch(h.space.id, batchId).enrichment
    assert.deepEqual(enrichment.answers, { total: 3, filled: 3, conflicts: 0, unresolved: 0 })
    assert.equal(enrichment.state, 'done')
    assert.equal(enrichment.stage, 'done')
    assert.equal(enrichment.retryable, false)
    assert.equal(enrichment.error, undefined)
    assert.equal(enrichment.budgetBlocked, false)
    assert.notEqual(enrichment.message, '旧失败消息：请稍后重试')
    assert.match(enrichment.message, /完成/)
    assert.notEqual(enrichment.finishedAt, '2020-01-01T00:00:00.000Z')
  } finally {
    h.cleanup()
  }
})

test('autoConfirm keeps unresolved, low-confidence conflicts and saves the old draft untouched', async () => {
  const h = makeHarness()
  try {
    const low = addConflict(h, { content: '低置信冲突题' })
    const unresolved = addConflict(h, { content: '无法解决冲突题' })
    const lowDraft = low.answerDraft
    const unresolvedDraft = unresolved.answerDraft
    const fake = makeFakeAI({
      review: (input) => ({
        jobId: 'review-low',
        data: input.items.map(item => item.id === low.id
          ? { id: item.id, resolved: true, answer: { type: 'single', choice: 'A' }, answerText: 'A', confidence: 0.7, reason: '不确定' }
          : { id: item.id, resolved: false, confidence: 0.2, reason: '无法确认' }),
      }),
    })
    h.service.ai = fake.ai
    const result = await h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    assert.equal(result.scanned, 2)
    assert.equal(result.confirmed, 0)
    assert.equal(result.adjudicated, 0)
    assert.equal(result.remaining, 2)
    assert.equal(result.failed, 0)
    assert.deepEqual(new Set(result.remainingIds), new Set([low.id, unresolved.id]))
    const lowAfter = h.store.getQuestion(h.space.id, low.id)
    const unresolvedAfter = h.store.getQuestion(h.space.id, unresolved.id)
    assert.equal(lowAfter.answerSource, 'ai_conflict')
    assert.equal(lowAfter.answerStatus, 'conflict')
    assert.equal(lowAfter.status, 'needs_review')
    assert.equal(lowAfter.answerDraft, lowDraft)
    assert.equal(unresolvedAfter.answerSource, 'ai_conflict')
    assert.equal(unresolvedAfter.answerDraft, unresolvedDraft)
    assert.equal(h.store.listAudit(h.space.id, 50).some(a => a.kind === 'question.conflict.adjudicate'), false)
  } finally {
    h.cleanup()
  }
})

test('includeConflicts=false never invokes conflict review AI and leaves conflicts pending', async () => {
  const h = makeHarness()
  try {
    const verified = addVerified(h, { content: '已验证单选' })
    const conflict = addConflict(h, { content: '未请求复核冲突' })
    const oldDraft = conflict.answerDraft
    const fake = makeFakeAI({ review: () => { throw new Error('must not be called') } })
    h.service.ai = fake.ai
    const result = await h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id, includeConflicts: false })
    assert.equal(result.scanned, 2)
    assert.equal(result.confirmed, 1)
    assert.equal(result.adjudicated, 0)
    assert.equal(result.remaining, 1)
    assert.deepEqual(result.confirmedIds, [verified.id])
    assert.deepEqual(result.remainingIds, [conflict.id])
    assert.equal(fake.calls.reviews.length, 0)
    assert.equal(h.store.getQuestion(h.space.id, verified.id).status, 'active')
    assert.equal(h.store.getQuestion(h.space.id, conflict.id).answerSource, 'ai_conflict')
    assert.equal(h.store.getQuestion(h.space.id, conflict.id).answerDraft, oldDraft)
  } finally {
    h.cleanup()
  }
})

test('conflict review budget failure leaves stage A confirmations committed and conflict pending with retryable messages', async () => {
  const h = makeHarness()
  try {
    const verified = addVerified(h, { content: '预算失败仍确认题' })
    const conflict = addConflict(h, { content: '预算失败冲突题' })
    const oldDraft = conflict.answerDraft
    const fake = makeFakeAI({ review: () => { throw new LearnError('AI_BUDGET_EXCEEDED', '复核预算已用尽') } })
    h.service.ai = fake.ai
    const result = await h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    assert.equal(result.scanned, 2)
    assert.equal(result.confirmed, 1)
    assert.equal(result.adjudicated, 0)
    assert.equal(result.remaining, 1)
    assert.equal(result.failed, 1)
    assert.deepEqual(result.confirmedIds, [verified.id])
    assert.deepEqual(result.remainingIds, [conflict.id])
    assert.ok(result.messages.some(message => /AI_BUDGET_EXCEEDED|复核预算已用尽/.test(message)))
    assert.equal(h.store.getQuestion(h.space.id, verified.id).status, 'active')
    const still = h.store.getQuestion(h.space.id, conflict.id)
    assert.equal(still.answerSource, 'ai_conflict')
    assert.equal(still.answerDraft, oldDraft)
  } finally {
    h.cleanup()
  }
})

test('concurrent autoConfirm calls share the same in-flight promise and do not duplicate conflict review', async () => {
  const h = makeHarness()
  try {
    const conflict = addConflict(h, { content: '并发自动确认冲突题' })
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      review: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'review-concurrent',
          data: input.items.map(item => ({
            id: item.id, resolved: true, answer: { type: 'single', choice: 'A' }, answerText: 'A',
            explanation: '并发复核解析', confidence: 0.91, reason: '并发复核理由',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    const firstPromise = h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    await reached
    assert.ok(h.service.questionAutoConfirmHandles.has(h.space.id))
    const runningEntry = h.service.questionAutoConfirmHandles.get(h.space.id)
    assert.equal(runningEntry.includeConflicts, true)
    const secondPromise = h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    assert.equal(h.service.questionAutoConfirmHandles.get(h.space.id).promise, runningEntry.promise)
    await assert.rejects(
      () => h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id, includeConflicts: false }),
      error => error.code === 'AUTO_CONFIRM_BUSY' && /不同选项/.test(error.message),
    )
    await sleep(10)
    assert.equal(fake.calls.reviews.length, 1)
    release()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.deepEqual(first, second)
    assert.equal(first.adjudicated, 1)
    assert.equal(first.remaining, 0)
    assert.equal(fake.calls.reviews.length, 1)
    assert.equal(h.store.getQuestion(h.space.id, conflict.id).answerSource, 'ai_adjudicated')
  } finally {
    h.cleanup()
  }
})

test('different includeConflicts mode is rejected even while the short no-AI variant is in flight', async () => {
  const h = makeHarness()
  try {
    const verified = addVerified(h, { content: '短任务高置信题' })
    const conflict = addConflict(h, { content: '短任务未复核冲突题' })
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const noConflictPromise = h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id, includeConflicts: false })
    const conflictingPromise = h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id, includeConflicts: true })
    await assert.rejects(conflictingPromise, error => error.code === 'AUTO_CONFIRM_BUSY' && /不同选项/.test(error.message))
    const shortResult = await noConflictPromise
    assert.equal(shortResult.confirmed, 1)
    assert.equal(shortResult.adjudicated, 0)
    assert.equal(shortResult.remaining, 1)
    assert.equal(fake.calls.reviews.length, 0, 'different-mode request must not run conflict review')
    assert.equal(h.store.getQuestion(h.space.id, verified.id).status, 'active')
    assert.equal(h.store.getQuestion(h.space.id, conflict.id).answerSource, 'ai_conflict')
    assert.equal(h.service.questionAutoConfirmHandles.has(h.space.id), false)
  } finally {
    h.cleanup()
  }
})

test('autoConfirm rejects imports.enrich and imports.retryConflicts while conflict review is in flight for the same batch', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_auto_exclusive'
    commitBatch(h, [previewQuestion(h, 'A', { content: '互斥测试冲突题' })], batchId)
    const q = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    h.store.updateQuestion(h.space.id, q.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review',
      answerConfidence: 0.6, answerDraft: JSON.stringify(draftFor()),
    })
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      review: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'review-exclusive',
          data: input.items.map(item => ({
            id: item.id, resolved: true, answer: { type: 'single', choice: 'A' }, answerText: 'A',
            explanation: '互斥复核解析', confidence: 0.93, reason: '互斥复核理由',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    const autoConfirmPromise = h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id })
    await reached
    await assert.rejects(
      () => h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId }),
      error => error.code === 'IMPORT_BUSY' && /AI 自动确认正在后台进行/.test(error.message),
    )
    await assert.rejects(
      () => h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 }),
      error => error.code === 'IMPORT_BUSY' && /AI 自动确认正在后台进行/.test(error.message),
    )
    assert.equal(fake.calls.answers.length, 0)
    assert.equal(fake.calls.reviews.length, 1)
    release()
    const result = await autoConfirmPromise
    assert.equal(result.adjudicated, 1)
    assert.equal(h.store.getQuestion(h.space.id, q.id).answerSource, 'ai_adjudicated')
  } finally {
    h.cleanup()
  }
})

test('autoConfirm rejects while imports.retryConflicts owns the same batch, preventing duplicate AI calls', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_auto_exclusive_reverse'
    commitBatch(h, [previewQuestion(h, 'A', { content: '反向互斥冲突题' })], batchId)
    const q = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    h.store.updateQuestion(h.space.id, q.id, {
      answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review',
      answerConfidence: 0.6, answerDraft: JSON.stringify(draftFor()),
    })
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      answer: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'answer-gate',
          data: input.items.map(item => ({
            id: item.id, solvable: true, confidence: 0.9, reasoning: '互斥作答推理',
            answer: {
              spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
              answer: { type: item.type, choice: 'A' }, answerText: 'A', explanation: '互斥作答解析',
            },
          })),
        }
      },
    })
    h.service.ai = fake.ai
    const retryPromise = h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId })
    await reached
    assert.ok(h.service.importEnrichmentHandles.has(batchId))
    await assert.rejects(
      () => h.service.dispatch('questions.autoConfirm', { spaceId: h.space.id }),
      error => error.code === 'IMPORT_BUSY' && /导入 AI 补全正在后台进行/.test(error.message),
    )
    assert.equal(fake.calls.reviews.length, 0)
    assert.equal(fake.calls.answers.length, 1)
    release()
    const result = await retryPromise
    assert.equal(result.enrichment.state, 'queued')
    const retryHandle = h.service.importEnrichmentHandles.get(batchId)
    assert.ok(retryHandle)
    await retryHandle
    assert.ok(['done', 'partial'].includes(h.store.getImportBatch(h.space.id, batchId).enrichment.state))
    assert.equal(h.service.importEnrichmentHandles.has(batchId), false)
    assert.equal(h.store.getQuestion(h.space.id, q.id).answerSource, 'ai_verified')
    assert.equal(fake.calls.reviews.length, 0)
  } finally {
    h.cleanup()
  }
})
