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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v013-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* already closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function previewQuestion(h, key, overrides = {}) {
  return {
    key, spaceId: h.space.id, content: `题目 ${key}`, type: 'single',
    options: [{ key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' }],
    answer: {}, answerText: '', explanation: '', subject: '', tags: [], difficulty: 3,
    selected: true, status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review',
    ...overrides,
  }
}

function seedPreview(h, questions, { batchId, sourceText = 'v0.13 测试原始材料。' } = {}) {
  const id = batchId ?? `imp_v013_${++batchSeq}`
  h.store.createImportPreview(h.space.id, {
    batchId: id, sourceName: `${id}.txt`, sourceKind: 'text', textPreview: sourceText.slice(0, 200),
    summary: 'v0.13 测试导入', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    documentPlan: { title: 'v0.13 测试', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
    parsedAt: new Date().toISOString(),
  }, sourceText)
  return id
}

function commitBatch(h, questions, options = {}) {
  const id = seedPreview(h, questions, options)
  h.store.commitImport(h.space.id, id, undefined, { allowPartial: false })
  return h.store.getImportBatch(h.space.id, id)
}

function ownedByContent(h, batchId) {
  return new Map(h.store.listImportOwnedQuestions(h.space.id, batchId).map(q => [q.content, q]))
}

function draftFor(firstChoice = 'A', secondChoice = 'B') {
  return {
    first: {
      answer: { type: 'single', choice: firstChoice }, answerText: firstChoice, confidence: 0.8,
      evidence: '第一候选证据', reasoning: '第一候选推理',
    },
    second: {
      answer: { type: 'single', choice: secondChoice }, answerText: secondChoice, confidence: 0.7,
      evidence: '第二候选证据', reasoning: '第二候选推理',
    },
    judgeReason: '两遍答案不一致',
  }
}

function makeConflict(h, id, draft = draftFor()) {
  return h.store.updateQuestion(h.space.id, id, {
    answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review',
    answerDraft: JSON.stringify(draft),
  })
}

function setPreviousEnrichment(h, batchId, { callsUsed = 0, per = 0 } = {}) {
  const active = h.store.listImportOwnedQuestions(h.space.id, batchId).filter(q => q.status !== 'archived')
  const now = new Date().toISOString()
  h.store.setImportEnrichment(h.space.id, batchId, {
    state: 'done', stage: 'done', startedAt: now, updatedAt: now, finishedAt: now, callsUsed,
    retryable: false, message: '上一轮完成',
    classification: { total: active.length, updated: active.length, failed: 0, skipped: 0 },
    answers: { total: 0, filled: 0, conflicts: 0, unresolved: 0 },
    similar: { perQuestion: per, requested: per * active.length, created: 0, duplicates: 0, failed: 0 },
  })
}

function defaultAnswerResult(input) {
  return {
    jobId: 'answer-default',
    data: input.items.map(item => ({
      id: item.id, solvable: true, confidence: 0.9, reasoning: '独立推理',
      answer: {
        spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
        answer: { type: item.type, choice: 'A' }, answerText: 'A', explanation: '解析',
      },
    })),
  }
}

function makeFakeAI(overrides = {}) {
  const calls = { variants: [], classify: [], answers: [], judges: [], similar: [], grades: [] }
  const ai = {
    status: async () => ({ available: true }),
    generateQuizVariants: async (input) => {
      calls.variants.push(input)
      if (overrides.variants) return overrides.variants(input, calls.variants.length)
      return { jobId: 'variants-job', data: [] }
    },
    classifyQuestions: async (input) => {
      calls.classify.push(input)
      if (overrides.classify) return overrides.classify(input, calls.classify.length)
      return { jobId: 'classify-job', data: [] }
    },
    answerQuestions: async (input) => {
      calls.answers.push(input)
      if (overrides.answer) return overrides.answer(input, calls.answers.length)
      return defaultAnswerResult(input)
    },
    judgeAnswerAgreement: async (input) => {
      calls.judges.push(input)
      if (overrides.judge) return overrides.judge(input, calls.judges.length)
      return { jobId: 'judge-job', data: { agree: true, reason: '一致' } }
    },
    generateSimilarQuestions: async (input) => {
      calls.similar.push(input)
      if (overrides.similar) return overrides.similar(input, calls.similar.length)
      return { jobId: 'similar-job', data: [] }
    },
    gradeQuiz: async (spaceId, quizId, items, hooks) => {
      calls.grades.push({ spaceId, quizId, items })
      if (overrides.grade) return overrides.grade(spaceId, quizId, items, hooks)
      const out = {}
      for (const item of items) {
        const grade = { score: 0.75, correct: true, feedback: 'AI 批改完成', errorTags: [] }
        out[item.questionId] = grade
        await hooks?.onGrade?.(item.questionId, grade)
      }
      return out
    },
  }
  return { ai, calls }
}

async function waitEnrichment(h, batchId, timeoutMs = 8000) {
  const handle = h.service.importEnrichmentHandles.get(batchId)
  if (handle) await handle
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const batch = h.store.getImportBatch(h.space.id, batchId)
    const state = batch.enrichment?.state
    if (state && ['done', 'partial', 'failed'].includes(state)) return batch
    await sleep(10)
  }
  throw new Error('enrichment wait timeout: ' + JSON.stringify(h.store.getImportBatch(h.space.id, batchId).enrichment))
}

function makeQuestion(h, key, overrides = {}) {
  return h.store.createQuestion({
    spaceId: h.space.id, content: `题目 ${key}`, type: 'single',
    options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }, { key: 'C', text: '错误2' }],
    answer: { type: 'single', choice: 'A' }, answerText: 'A', subject: '数学', tags: [],
    ...overrides,
  })
}

test('selectQuizQuestions excludes conflicts/missing, filters by origin, and keeps wrong-first within each type group', () => {
  const h = makeHarness()
  try {
    const qSingleOk = makeQuestion(h, 'single-ok', { content: '单选普通', answerSource: 'material' })
    const qMultipleWrong = makeQuestion(h, 'multiple-wrong', {
      content: '多选错题', type: 'multiple', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }, { key: 'C', text: 'C' }],
      answer: { type: 'multiple', choice: ['A', 'C'] }, answerText: 'A、C', answerSource: 'material',
    })
    makeQuestion(h, 'multiple-right', {
      content: '多选普通', type: 'multiple', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }, { key: 'C', text: 'C' }],
      answer: { type: 'multiple', choice: ['A', 'C'] }, answerText: 'A、C', answerSource: 'material',
    })
    const qOriginal = makeQuestion(h, 'original', { content: '原题', aiGenerated: false, source: { kind: 'manual' }, answerSource: 'material' })
    const qAi = makeQuestion(h, 'ai', { content: 'AI题', aiGenerated: true, source: { kind: 'ai', note: 'AI 生成' }, answerSource: 'ai_generated', answerStatus: 'ready' })
    const qConflict = makeQuestion(h, 'conflict', { content: '冲突题', answerSource: 'ai_conflict', answerStatus: 'conflict', status: 'needs_review' })
    const qMissing = makeQuestion(h, 'missing', { content: '缺答案题', answerSource: 'missing' })
    h.store.recordAttempt(h.space.id, { questionId: qMultipleWrong.id, answer: { choice: ['A'] } })

    const picked = h.store.selectQuizQuestions(h.space.id, {
      count: 2, timeLimitSec: 0, mode: 'basic', wrongFirst: true, typeCounts: { single: 1, multiple: 1 }, questionOrigin: 'mixed',
    }, [qOriginal.id, qAi.id])
    assert.deepEqual(picked.map(q => q.type).sort(), ['multiple', 'single'])
    assert.equal(picked[0].id, qSingleOk.id, 'single type must lead before multiple in type order')
    assert.equal(picked[1].id, qMultipleWrong.id, 'wrong-first still applies inside the multiple group')
    assert.ok(picked.every(q => q.answerSource !== 'ai_conflict' && q.answerSource !== 'missing' && q.answerStatus !== 'conflict'))

    const mixed = h.store.selectQuizQuestions(h.space.id, { count: 100, timeLimitSec: 0, mode: 'smart', questionOrigin: 'mixed' })
    assert.ok(!mixed.some(q => q.id === qConflict.id || q.id === qMissing.id))
    assert.ok(mixed.some(q => q.id === qOriginal.id) && mixed.some(q => q.id === qAi.id))
    const originals = h.store.selectQuizQuestions(h.space.id, { count: 100, timeLimitSec: 0, mode: 'smart', questionOrigin: 'original' })
    assert.ok(originals.length > 0)
    assert.ok(originals.every(q => !q.aiGenerated && q.source.kind !== 'ai'))
    const aiOnly = h.store.selectQuizQuestions(h.space.id, { count: 100, timeLimitSec: 0, mode: 'smart', questionOrigin: 'ai' })
    assert.deepEqual(aiOnly.map(q => q.id), [qAi.id])
  } finally {
    h.cleanup()
  }
})


test('quizzes.create validates typeCounts strictly and rejects invalid question origins', async () => {
  const h = makeHarness()
  try {
    const invalidTypeCounts = [
      { single: 1.5 }, { single: -1 }, { single: 21 }, { single: '1' }, { unknown: 1 }, {}, { single: 20, multiple: 20, fill: 20, short: 1 },
    ]
    for (const typeCounts of invalidTypeCounts) {
      await assert.rejects(() => h.service.dispatch('quizzes.create', {
        spaceId: h.space.id, config: { count: 5, timeLimitSec: 0, mode: 'smart', typeCounts },
      }), error => error.code === 'BAD_REQUEST', JSON.stringify(typeCounts))
    }
    await assert.rejects(() => h.service.dispatch('quizzes.create', {
      spaceId: h.space.id, config: { count: 1, timeLimitSec: 0, mode: 'smart', questionOrigin: 'anything' },
    }), error => error.code === 'BAD_REQUEST')
  } finally {
    h.cleanup()
  }
})

test('quizzes.create honors questionOrigin, never generates variants for original-only, and explains disabled autoVariants', async () => {
  const h = makeHarness()
  try {
    const qOriginal = makeQuestion(h, 'orig', { content: '原始单选题', aiGenerated: false, source: { kind: 'manual' }, answerSource: 'material' })
    const qAi = makeQuestion(h, 'ai', { content: '已有 AI 题', aiGenerated: true, source: { kind: 'ai', note: 'AI 生成' }, answerSource: 'ai_generated', answerStatus: 'ready' })
    const fake = makeFakeAI({
      variants: (input) => ({
        jobId: 'variants-1',
        data: [{
          content: 'AI 生成补题', type: 'single', options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }],
          answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: 'AI 解析', difficulty: 3,
          subject: input.subject, aiGenerated: true,
        }],
      }),
    })
    h.service.ai = fake.ai

    await assert.rejects(() => h.service.dispatch('quizzes.create', {
      spaceId: h.space.id,
      config: { mode: 'smart', count: 2, timeLimitSec: 0, subject: '数学', includeAiVariants: true, questionOrigin: 'original' },
    }), error => error.code === 'NOT_ENOUGH_QUESTIONS' && /原题范围里/.test(error.message) && /可切换混合或 AI 生成/.test(error.message))
    assert.equal(fake.calls.variants.length, 0, 'original-only must skip generateQuizVariants even when includeAiVariants is true')

    const originalQuiz = await h.service.dispatch('quizzes.create', {
      spaceId: h.space.id, config: { mode: 'smart', count: 1, timeLimitSec: 0, subject: '数学', includeAiVariants: true, questionOrigin: 'original' },
    })
    assert.equal(originalQuiz.config.questionOrigin, 'original')
    assert.deepEqual(originalQuiz.questions.map(q => q.id), [qOriginal.id])
    assert.equal(fake.calls.variants.length, 0)

    const aiQuiz = await h.service.dispatch('quizzes.create', {
      spaceId: h.space.id,
      config: { mode: 'smart', count: 2, timeLimitSec: 0, subject: '数学', difficulty: 'medium', questionOrigin: 'ai', includeAiVariants: true },
    })
    assert.equal(aiQuiz.config.questionOrigin, 'ai')
    assert.equal(aiQuiz.questions.length, 2)
    assert.ok(aiQuiz.questions.every(q => q.aiGenerated || q.source.kind === 'ai'))
    assert.equal(fake.calls.variants.length, 1)
    const variantInput = fake.calls.variants[0]
    assert.equal(variantInput.subject, '数学')
    assert.equal(variantInput.difficulty, 'medium')
    assert.equal(variantInput.seedParent, qAi.id)
    assert.equal(variantInput.need, 1)
    assert.equal(variantInput.config.questionOrigin, 'ai')

    h.store.updateSettings({ autoVariants: false })
    await assert.rejects(() => h.service.dispatch('quizzes.create', {
      spaceId: h.space.id,
      config: { mode: 'smart', count: 4, timeLimitSec: 0, subject: '数学', includeAiVariants: true, questionOrigin: 'mixed' },
    }), error => /自动生成变式已在设置中关闭/.test(error.message))
    assert.equal(fake.calls.variants.length, 1)
  } finally {
    h.cleanup()
  }
})

test('questions.adoptConflict writes the chosen conflict candidate, clears the draft, audits, and rejects invalid candidates', async () => {
  const h = makeHarness()
  try {
    const q = makeQuestion(h, 'conflict', { content: '可采用的冲突题', answer: { type: 'single' }, answerText: '', answerSource: 'missing', answerStatus: 'needs_review' })
    makeConflict(h, q.id, draftFor('A', 'B'))
    const adopted = await h.service.dispatch('questions.adoptConflict', { spaceId: h.space.id, id: q.id, candidate: 'first' })
    assert.equal(adopted.answerSource, 'manual')
    assert.equal(adopted.answerStatus, 'ready')
    assert.equal(adopted.status, 'active')
    assert.equal(adopted.answer.choice, 'A')
    assert.equal(adopted.answerText, 'A')
    assert.equal(adopted.answerConfidence, 0.8)
    assert.equal(adopted.answerReasoning, '第一候选推理')
    assert.equal(adopted.answerEvidence, '第一候选证据')
    assert.equal(adopted.answerDraft, undefined)
    assert.ok(adopted.answerVerifiedAt)
    const audits = h.store.listAudit(h.space.id, 20).filter(item => item.kind === 'question.conflict.adopt')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].entityId, q.id)

    await assert.rejects(() => h.service.dispatch('questions.adoptConflict', { spaceId: h.space.id, id: q.id, candidate: 'second' }), error => error.code === 'BAD_REQUEST')
    await assert.rejects(() => h.service.dispatch('questions.adoptConflict', { spaceId: h.space.id, id: q.id, candidate: 'third' }), error => error.code === 'BAD_REQUEST')

    const q2 = makeQuestion(h, 'bad-draft', { content: '空候选冲突题', answer: { type: 'single' }, answerText: '', answerSource: 'missing', answerStatus: 'needs_review' })
    makeConflict(h, q2.id, {
      first: { answer: {}, answerText: '', confidence: 0.5, evidence: '', reasoning: '没有答案' },
      second: { answer: { type: 'single', choice: 'B' }, answerText: 'B', confidence: 0.6, evidence: '', reasoning: '候选二' },
    })
    await assert.rejects(() => h.service.dispatch('questions.adoptConflict', { spaceId: h.space.id, id: q2.id, candidate: 'first' }), error => error.code === 'BAD_REQUEST')
    const unchanged = h.store.getQuestion(h.space.id, q2.id)
    assert.equal(unchanged.answerSource, 'ai_conflict')
    assert.equal(unchanged.answerDraft?.includes('"first"'), true)
  } finally {
    h.cleanup()
  }
})

test('submitQuiz treats blank answers as unanswered, creates no attempts, and reports accurate totals', () => {
  const h = makeHarness()
  try {
    const single = h.store.createQuestion({
      spaceId: h.space.id, content: '单选已答', type: 'single', options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }],
      answer: { type: 'single', choice: 'A' }, answerText: 'A', subject: '数学', knowledgeTitles: ['未答测试'],
    })
    const fill = h.store.createQuestion({
      spaceId: h.space.id, content: '填空未答', type: 'fill', answer: { type: 'fill', accepted: ['2'] }, answerText: '2', subject: '数学',
    })
    const multiple = h.store.createQuestion({
      spaceId: h.space.id, content: '多选未答', type: 'multiple', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }, { key: 'C', text: 'C' }],
      answer: { type: 'multiple', choice: ['A', 'C'] }, answerText: 'A、C', subject: '数学',
    })
    const shortEmpty = h.store.createQuestion({
      spaceId: h.space.id, content: '主观未答', type: 'short', answer: { type: 'short', reference: '参考答案' }, answerText: '参考答案', subject: '数学',
    })
    const shortAnswered = h.store.createQuestion({
      spaceId: h.space.id, content: '主观已答', type: 'short', answer: { type: 'short', reference: '参考答案' }, answerText: '参考答案', subject: '数学',
    })
    const numeric = h.store.createQuestion({
      spaceId: h.space.id, content: '数值未答', type: 'numeric', answer: { type: 'numeric', value: 5 }, answerText: '5', subject: '数学',
    })
    h.store.recordAttempt(h.space.id, { questionId: fill.id, answer: { text: '2' } })
    const quiz = h.store.createQuiz(h.space.id, { count: 6, timeLimitSec: 0, mode: 'smart' }, {
      questionIds: [single.id, fill.id, multiple.id, shortEmpty.id, shortAnswered.id, numeric.id],
    })
    const submitted = h.store.submitQuiz(h.space.id, quiz.id, {
      answers: {
        [single.id]: { choice: 'A' },
        [fill.id]: { text: '   ' },
        [multiple.id]: { choice: [] },
        [shortEmpty.id]: { text: '' },
        [shortAnswered.id]: { text: '我的作答' },
      },
    })
    const results = new Map(submitted.results.map(r => [r.questionId, r]))
    assert.equal(results.get(single.id).gradedBy, 'code')
    assert.equal(results.get(single.id).correct, true)
    assert.equal(results.get(fill.id).gradedBy, 'unanswered')
    assert.equal(results.get(fill.id).score, 0)
    assert.equal(results.get(fill.id).correct, false)
    assert.deepEqual(results.get(fill.id).yourAnswer, {}, 'old practice attempts must not fill quiz results by question id')
    assert.equal(results.get(multiple.id).gradedBy, 'unanswered')
    assert.equal(results.get(shortEmpty.id).gradedBy, 'unanswered')
    assert.equal(results.get(numeric.id).gradedBy, 'unanswered')
    assert.equal(results.get(shortAnswered.id).gradedBy, 'pending')
    assert.equal(submitted.report.total, 6)
    assert.equal(submitted.report.pendingCount, 1)
    assert.equal(submitted.report.unansweredCount, 4)
    assert.equal(submitted.report.correctCount, 1)
    assert.equal(submitted.report.wrongCount, 0)
    assert.equal(submitted.report.accuracy, 1)
    assert.equal(submitted.report.score, 1)
    assert.equal(h.store.listAttemptsByQuiz(h.space.id, quiz.id).length, 2)
    assert.equal(h.store.getQuestion(h.space.id, multiple.id).stats?.attempts ?? 0, 0)
    assert.equal(h.store.getQuestion(h.space.id, shortEmpty.id).stats?.attempts ?? 0, 0)
    assert.equal(h.store.getQuestion(h.space.id, numeric.id).stats?.attempts ?? 0, 0)
    assert.equal(h.store.getQuestion(h.space.id, fill.id).stats?.attempts, 1, 'only the earlier standalone practice attempt remains')
  } finally {
    h.cleanup()
  }
})

test('quizzes.submit does not send empty subjective answers to AI grading', async () => {
  const h = makeHarness()
  try {
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const single = makeQuestion(h, 'single', { content: '已答单选', answerSource: 'material' })
    const emptyShort = makeQuestion(h, 'empty-short', { content: '空答主观', type: 'short', options: [], answer: { type: 'short', reference: '参考' }, answerText: '参考', subject: '数学' })
    const answeredShort = makeQuestion(h, 'answered-short', { content: '已答主观', type: 'short', options: [], answer: { type: 'short', reference: '参考' }, answerText: '参考', subject: '数学' })
    const quiz = h.store.createQuiz(h.space.id, { count: 3, timeLimitSec: 0, mode: 'smart' }, { questionIds: [single.id, emptyShort.id, answeredShort.id] })
    const submitted = await h.service.dispatch('quizzes.submit', {
      spaceId: h.space.id, id: quiz.id,
      submission: { answers: { [single.id]: { choice: 'A' }, [emptyShort.id]: { text: '   ' }, [answeredShort.id]: { text: '我的答案' } } },
    })
    assert.equal(fake.calls.grades.length, 1)
    assert.deepEqual(fake.calls.grades[0].items.map(item => item.questionId), [answeredShort.id])
    const results = new Map(submitted.results.map(r => [r.questionId, r]))
    assert.equal(results.get(emptyShort.id).gradedBy, 'unanswered')
    assert.equal(results.get(answeredShort.id).gradedBy, 'ai')
    assert.equal(submitted.report.unansweredCount, 1)
    assert.equal(submitted.report.pendingCount, 0)
  } finally {
    h.cleanup()
  }
})

test('questions.attempt rejects quiz-linked writes from the public practice RPC', async () => {
  const h = makeHarness()
  try {
    const question = makeQuestion(h, 'attempt', { content: '练习拒绝测验写入' })
    await assert.rejects(() => h.service.dispatch('questions.attempt', {
      spaceId: h.space.id, input: { questionId: question.id, answer: { choice: 'A' }, quizId: 'qz_fake' },
    }), error => error.code === 'BAD_REQUEST')
    await assert.rejects(() => h.service.dispatch('questions.attempt', {
      spaceId: h.space.id, input: { questionId: question.id, answer: { choice: 'A' }, quizItemId: 'qi_fake' },
    }), error => error.code === 'BAD_REQUEST')
    assert.equal(h.store.getQuestion(h.space.id, question.id).stats?.attempts ?? 0, 0)
  } finally {
    h.cleanup()
  }
})

test('retryConflicts retries only selected conflicts, resolves agreement, and leaves other statuses untouched', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_v013_retry_selected'
    commitBatch(h, [
      previewQuestion(h, 'A', { content: '冲突 A', subject: '数学', explanation: '已有解析' }),
      previewQuestion(h, 'B', { content: '冲突 B', subject: '数学', explanation: '已有解析' }),
      previewQuestion(h, 'C', { content: '缺答 C', subject: '数学', explanation: '已有解析' }),
    ], { batchId })
    const owned = ownedByContent(h, batchId)
    const conflictA = owned.get('冲突 A')
    const conflictB = owned.get('冲突 B')
    const missingC = owned.get('缺答 C')
    const oldDraftA = draftFor('A', 'B')
    const oldDraftB = draftFor('A', 'B')
    makeConflict(h, conflictA.id, oldDraftA)
    makeConflict(h, conflictB.id, oldDraftB)
    setPreviousEnrichment(h, batchId, { callsUsed: 2, per: 0 })
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const started = await h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId, questionIds: [conflictA.id] })
    assert.ok(['queued', 'running'].includes(started.enrichment?.state))
    assert.equal(started.enrichment.stage, 'answers')
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(fake.calls.answers.length, 2)
    assert.ok(fake.calls.answers.every(call => call.batchId === batchId && call.items.length === 1 && call.items[0].id === conflictA.id))
    assert.equal(fake.calls.classify.length, 0, 'conflict retry must not rerun classification')
    assert.equal(fake.calls.similar.length, 0, 'conflict retry must not rerun similar generation')
    assert.equal(fake.calls.answers.some(call => call.items.some(item => item.id === conflictB.id || item.id === missingC.id)), false)
    const resolvedA = h.store.getQuestion(h.space.id, conflictA.id)
    assert.equal(resolvedA.answerSource, 'ai_verified')
    assert.equal(resolvedA.answerStatus, 'ready')
    assert.equal(resolvedA.answer.choice, 'A')
    assert.equal(resolvedA.answerDraft, undefined)
    const stillConflictB = h.store.getQuestion(h.space.id, conflictB.id)
    assert.equal(stillConflictB.answerSource, 'ai_conflict')
    assert.equal(stillConflictB.answerDraft, JSON.stringify(oldDraftB))
    const stillMissingC = h.store.getQuestion(h.space.id, missingC.id)
    assert.equal(stillMissingC.answerSource, 'missing')
    assert.equal(state.state, 'partial')
    assert.equal(state.retryable, true)
    assert.equal(state.budgetBlocked, false)
    assert.deepEqual(state.answers, { total: 3, filled: 1, conflicts: 1, unresolved: 1 })
    assert.deepEqual(state.classification, { total: 3, updated: 3, failed: 0, skipped: 0 })
    assert.deepEqual(state.similar, { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 })
    assert.equal(state.callsUsed, 4)
    const retryAuditKinds = h.store.listAudit(h.space.id, 80).map(item => item.kind)
    assert.ok(retryAuditKinds.includes('import.enrich.retry.start'))
    assert.ok(retryAuditKinds.includes('import.enrich.retry.done'))
  } finally {
    h.cleanup()
  }
})

test('retryConflicts replaces the draft on another conflict and marks the batch retryable', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_v013_retry_reconflict'
    commitBatch(h, [previewQuestion(h, 'A', { content: '再次冲突题', subject: '数学', explanation: '已有解析' })], { batchId })
    const original = ownedByContent(h, batchId).get('再次冲突题')
    makeConflict(h, original.id, draftFor('C', 'D'))
    setPreviousEnrichment(h, batchId, { callsUsed: 0, per: 0 })
    const fake = makeFakeAI({
      answer: (input) => {
        const passB = String(input.passLabel ?? '').includes('B')
        return {
          jobId: 'answer-conflict',
          data: input.items.map(item => ({
            id: item.id, solvable: true, confidence: passB ? 0.6 : 0.8, reasoning: passB ? '第二推理' : '第一推理',
            answer: {
              spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
              answer: { type: item.type, choice: passB ? 'B' : 'A' }, answerText: passB ? 'B' : 'A', explanation: '解析',
            },
          })),
        }
      },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId })
    const finalBatch = await waitEnrichment(h, batchId)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.answerSource, 'ai_conflict')
    assert.equal(question.answerStatus, 'conflict')
    const newDraft = JSON.parse(question.answerDraft)
    assert.equal(newDraft.first.answer.choice, 'A')
    assert.equal(newDraft.second.answer.choice, 'B')
    assert.equal(newDraft.first.answer.choice === 'C' && newDraft.second.answer.choice === 'D', false, 'old draft must be replaced by the new round')
    assert.equal(finalBatch.enrichment.state, 'partial')
    assert.equal(finalBatch.enrichment.retryable, true)
    assert.equal(finalBatch.enrichment.answers.conflicts, 1)
    assert.match(String(finalBatch.enrichment.message), /仍有 1 道冲突/)
  } finally {
    h.cleanup()
  }
})

test('retryConflicts keeps the old draft on a legacy budget-coded provider failure without setting budgetBlocked', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_v013_retry_budget'
    commitBatch(h, [previewQuestion(h, 'A', { content: '重试预算题', subject: '数学', explanation: '已有解析' })], { batchId })
    const original = ownedByContent(h, batchId).get('重试预算题')
    const oldDraft = draftFor('A', 'B')
    makeConflict(h, original.id, oldDraft)
    setPreviousEnrichment(h, batchId, { callsUsed: 1, per: 0 })
    const fake = makeFakeAI({
      answer: () => { throw new LearnError('AI_BUDGET_EXCEEDED', '模拟重试额度不足') },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId })
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(state.state, 'partial')
    assert.equal(state.budgetBlocked, false)
    assert.equal(state.retryable, true)
    assert.match(String(state.error), /AI_BUDGET_EXCEEDED/)
    assert.equal(state.callsUsed, 2)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.answerSource, 'ai_conflict')
    assert.equal(question.answerDraft, JSON.stringify(oldDraft))
    assert.equal(fake.calls.answers.length, 1)
  } finally {
    h.cleanup()
  }
})

test('retryConflicts guards concurrent runs and completes a successful retry', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_v013_retry_concurrent'
    commitBatch(h, [previewQuestion(h, 'A', { content: '并发重试题', subject: '数学', explanation: '已有解析' })], { batchId })
    const original = ownedByContent(h, batchId).get('并发重试题')
    makeConflict(h, original.id, draftFor('A', 'B'))
    setPreviousEnrichment(h, batchId, { callsUsed: 0, per: 0 })
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      answer: async (input) => {
        reachedResolve()
        await gate
        return defaultAnswerResult(input)
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId })
      await reached
      assert.ok(h.service.importEnrichmentHandles.has(batchId))
      await assert.rejects(() => h.service.dispatch('imports.retryConflicts', { spaceId: h.space.id, batchId }), error => error.code === 'IMPORT_BUSY')
      await assert.rejects(() => h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId }), error => error.code === 'IMPORT_BUSY')
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.retryable, false)
    assert.equal(h.store.getQuestion(h.space.id, original.id).answerSource, 'ai_verified')
    assert.equal(fake.calls.answers.length, 2)
    assert.ok(fake.calls.answers.every(call => call.batchId === batchId))
  } finally {
    h.cleanup()
  }
})
