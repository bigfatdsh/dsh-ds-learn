import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-enrichment-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* already closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

let batchSeq = 0
function previewQuestion(h, key, overrides = {}) {
  return {
    key, spaceId: h.space.id, content: `题目 ${key}`, type: 'single',
    options: [{ key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' }],
    answer: {}, answerText: '', explanation: '', subject: '', tags: [], difficulty: 3,
    selected: true, status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review',
    ...overrides,
  }
}

function seedPreview(h, questions, { batchId, sourceText = '这是一份用于 AI 补全测试的原始材料。' } = {}) {
  const id = batchId ?? `imp_enrich_${++batchSeq}`
  h.store.createImportPreview(h.space.id, {
    batchId: id, sourceName: `${id}.txt`, sourceKind: 'text', textPreview: sourceText.slice(0, 200),
    summary: 'AI 补全测试导入', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    documentPlan: { title: 'AI 补全测试', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
    parsedAt: new Date().toISOString(),
  }, sourceText)
  return id
}

function commitDirectly(h, questions, options = {}) {
  const id = seedPreview(h, questions, options)
  h.store.commitImport(h.space.id, id, undefined, { allowPartial: false })
  return h.store.getImportBatch(h.space.id, id)
}

function answerSpec(type, variant = 'A') {
  if (type === 'single') return { type, choice: variant }
  if (type === 'multiple') return { type, choice: ['A', 'B'] }
  if (type === 'true_false') return { type, choice: 'true' }
  if (type === 'fill') return { type, accepted: ['2'] }
  if (type === 'numeric') return { type, value: 2 }
  return { type, reference: variant === 'B' ? '另一份参考答案' : '参考要点', rubric: '要点' }
}

function attempt(input, item, spec, opts = {}) {
  const text = opts.answerText ?? (spec.choice ? String(spec.choice) : spec.accepted?.[0] ?? spec.reference ?? '参考答案')
  return {
    id: item.id, solvable: true, confidence: opts.confidence ?? 0.9, reasoning: opts.reasoning ?? '推理过程',
    answer: {
      spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
      answer: spec, answerText: text, explanation: 'AI 解析',
    },
  }
}

function defaultAnswers(input) {
  return {
    jobId: 'answer-default',
    data: input.items.map(item => attempt(input, item, answerSpec(item.type))),
  }
}

function defaultSimilar(input) {
  const items = []
  for (const seed of input.seeds) {
    for (let i = 0; i < input.perSeed; i++) {
      items.push({
        spaceId: input.spaceId, content: `AI 相似题：${seed.content} #${i + 1}`, type: seed.type,
        options: seed.options, answer: answerSpec(seed.type), answerText: 'A', explanation: 'AI 相似题解析',
        subject: seed.subject || '数学', tags: [...(seed.tags ?? [])], difficulty: seed.difficulty ?? 3,
        aiGenerated: true, parentQuestionId: seed.id,
        source: { kind: 'ai', fileName: input.sourceName, note: 'AI 根据原题生成相似题' },
        answerSource: 'ai_generated', answerStatus: 'ready', status: 'active', selected: true,
      })
    }
  }
  return { jobId: 'similar-default', data: items }
}

function makeFakeAI(overrides = {}) {
  const calls = { classify: [], answers: [], judges: [], similar: [] }
  const ai = {
    status: async () => ({ available: true }),
    classifyQuestions: async (input) => {
      calls.classify.push(input)
      if (overrides.classify) return overrides.classify(input, calls.classify.length)
      return {
        jobId: `classify-${calls.classify.length}`,
        data: input.items.map(item => ({
          id: item.id, subject: '数学', type: item.type, difficulty: 4,
          tags: ['AI标签'], explanation: 'AI解析',
        })),
      }
    },
    answerQuestions: async (input) => {
      calls.answers.push(input)
      if (overrides.answer) return overrides.answer(input, calls.answers.length)
      return defaultAnswers(input)
    },
    judgeAnswerAgreement: async (input) => {
      calls.judges.push(input)
      if (overrides.judge) return overrides.judge(input, calls.judges.length)
      return { jobId: `judge-${calls.judges.length}`, data: { agree: true, reason: '两遍一致' } }
    },
    generateSimilarQuestions: async (input) => {
      calls.similar.push(input)
      if (overrides.similar) return overrides.similar(input, calls.similar.length)
      return defaultSimilar(input)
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

function ownedByContent(h, batchId) {
  return new Map(h.store.listImportOwnedQuestions(h.space.id, batchId).map(q => [q.content, q]))
}

test('commit auto-starts background enrichment and completes classification, answers and similar questions', async () => {
  const h = makeHarness()
  try {
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const batchId = 'imp_enrich_auto'
    const qA = previewQuestion(h, 'A', {
      content: '自动补全题 A', answerSource: 'missing', tags: ['原标签'], subject: '', explanation: '',
    })
    const qB = previewQuestion(h, 'B', {
      content: '已有材料答案题 B', answerSource: 'material', answerStatus: 'ready', status: 'active',
      answer: { choice: 'B' }, answerText: 'B', subject: '数学', explanation: '已有解析',
    })
    const committed = await h.service.dispatch('imports.commit', {
      spaceId: h.space.id, batchId: seedPreview(h, [qA, qB], { batchId }),
    })
    assert.equal(committed.batch.status, 'committed')
    assert.ok(committed.batch.enrichment)
    assert.ok(['queued', 'running'].includes(committed.batch.enrichment.state))

    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(state.state, 'done')
    assert.equal(state.stage, 'done')
    assert.equal(state.callsUsed, 4)
    assert.equal(state.retryable, false)
    assert.deepEqual(state.classification, { total: 2, updated: 2, failed: 0, skipped: 0 })
    assert.deepEqual(state.answers, { total: 1, filled: 1, conflicts: 0, unresolved: 0 })
    assert.deepEqual(state.similar, { perQuestion: 1, requested: 2, created: 2, duplicates: 0, failed: 0 })
    const owned = ownedByContent(h, batchId)
    const originalA = owned.get('自动补全题 A')
    const originalB = owned.get('已有材料答案题 B')
    assert.equal(originalA.answerSource, 'ai_verified')
    assert.equal(originalA.answerStatus, 'ready')
    assert.equal(originalA.answer.choice, 'A')
    assert.equal(originalA.subject, '数学')
    assert.equal(originalA.explanation, 'AI解析')
    assert.equal(originalA.difficulty, 4)
    assert.ok(originalA.tags.includes('原标签') && originalA.tags.includes('AI标签'))
    assert.equal(originalB.answerSource, 'material')
    assert.equal(originalB.answer.choice, 'B')
    assert.equal(originalB.answerText, 'B')
    assert.equal(originalB.explanation, '已有解析')
    const children = h.store.countSimilarChildren(h.space.id, [originalA.id, originalB.id])
    assert.equal(children.get(originalA.id), 1)
    assert.equal(children.get(originalB.id), 1)
    assert.equal(fake.calls.classify.length, 1)
    assert.equal(fake.calls.answers.length, 2)
    assert.equal(fake.calls.judges.length, 0)
    assert.equal(fake.calls.similar.length, 1)
    assert.equal(fake.calls.classify[0].batchId, batchId)
    assert.ok(fake.calls.answers.every(call => call.batchId === batchId))
    assert.equal(fake.calls.similar[0].batchId, batchId)
    assert.ok(fake.calls.classify[0].items[0].content)
    assert.ok(Array.isArray(fake.calls.classify[0].items[0].options))
  } finally {
    h.cleanup()
  }
})

test('classification applies missing fields before answers but never overwrites material answers or their type', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_classify'
    const qA = previewQuestion(h, 'A', { content: '分类题 A', subject: '', explanation: '', tags: ['旧标签'], difficulty: 2 })
    const qB = previewQuestion(h, 'B', {
      content: '材料题 B', subject: '', explanation: '', tags: ['旧标签2'], difficulty: 2,
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'B' }, answerText: 'B',
    })
    commitDirectly(h, [qA, qB], { batchId })
    const fake = makeFakeAI({
      classify: (input) => ({
        jobId: 'classify-type-change',
        data: input.items.map(item => ({
          id: item.id, subject: '数学', type: 'fill', difficulty: 5,
          tags: ['新1', '新2', '新3', '新4', '新5', '新6'], explanation: 'AI解析',
        })),
      }),
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.classification.updated, 2)
    assert.equal(fake.calls.classify.length, 1)
    assert.equal(fake.calls.classify[0].items.length, 2)
    assert.ok(fake.calls.classify[0].items.every(item => item.content && Array.isArray(item.options)))
    assert.equal(fake.calls.answers.length, 2)
    const answerItem = fake.calls.answers[0].items.find(item => item.content === '分类题 A')
    assert.equal(answerItem.type, 'fill')
    const owned = ownedByContent(h, batchId)
    const originalA = owned.get('分类题 A')
    const originalB = owned.get('材料题 B')
    assert.equal(originalA.type, 'fill')
    assert.equal(originalA.subject, '数学')
    assert.equal(originalA.explanation, 'AI解析')
    assert.equal(originalA.difficulty, 5)
    assert.equal(originalA.tags.length, 6)
    assert.ok(originalA.tags.includes('旧标签'))
    assert.equal(originalA.answerSource, 'ai_verified')
    assert.equal(originalB.type, 'single')
    assert.equal(originalB.answerSource, 'material')
    assert.equal(originalB.answer.choice, 'B')
    assert.equal(originalB.answerText, 'B')
    assert.equal(originalB.subject, '数学')
    assert.equal(originalB.explanation, 'AI解析')
    assert.ok(originalB.tags.includes('旧标签2'))
    assert.equal(finalBatch.enrichment.similar.created, 0)
    assert.equal(fake.calls.similar.length, 0)
  } finally {
    h.cleanup()
  }
})

test('answer enrichment handles agreement, conflict, unsolvable items and subjective answers, and reruns only missing', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_answers'
    const base = { subject: '数学', explanation: '已有解析' }
    const questions = [
      previewQuestion(h, 'A', { content: '一致题', ...base }),
      previewQuestion(h, 'B', { content: '冲突题', ...base }),
      previewQuestion(h, 'C', { content: '不可解题', ...base }),
      previewQuestion(h, 'D', { content: '主观题', ...base, type: 'short', options: [] }),
    ]
    commitDirectly(h, questions, { batchId })
    const fake = makeFakeAI({
      answer: (input) => {
        const passB = String(input.passLabel ?? '').includes('B')
        return {
          jobId: `answer-${passB ? 'B' : 'A'}`,
          data: input.items.map(item => {
            if (item.content === '一致题') return attempt(input, item, answerSpec('single', 'A'))
            if (item.content === '冲突题') return attempt(input, item, answerSpec('single', passB ? 'B' : 'A'))
            if (item.content === '不可解题') return passB
              ? { id: item.id, solvable: false, answer: null, confidence: 0.2, reasoning: '无法确定' }
              : attempt(input, item, answerSpec('single', 'A'))
            return attempt(input, item, answerSpec('short', 'A'), { answerText: '参考要点' })
          }),
        }
      },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(state.state, 'partial')
    assert.equal(state.stage, 'done')
    assert.equal(state.error, undefined)
    assert.equal(state.retryable, true)
    assert.equal(state.message, '部分补全项未完成，可重试补齐')
    assert.equal(state.callsUsed, 3)
    assert.deepEqual(state.answers, { total: 4, filled: 2, conflicts: 1, unresolved: 1 })
    assert.equal(fake.calls.answers.length, 2)
    assert.equal(fake.calls.judges.length, 1)
    assert.equal(fake.calls.judges[0].batchId, batchId)
    const owned = ownedByContent(h, batchId)
    const agreed = owned.get('一致题')
    const conflicted = owned.get('冲突题')
    const unsolvable = owned.get('不可解题')
    const subjective = owned.get('主观题')
    assert.equal(agreed.answerSource, 'ai_verified')
    assert.equal(agreed.answer.choice, 'A')
    assert.equal(agreed.status, 'active')
    assert.equal(conflicted.answerSource, 'ai_conflict')
    assert.equal(conflicted.answerStatus, 'conflict')
    assert.equal(conflicted.status, 'needs_review')
    assert.ok(!conflicted.answer?.choice)
    assert.match(conflicted.answerDraft, /"first"/)
    assert.match(conflicted.answerDraft, /"second"/)
    assert.equal(unsolvable.answerSource, 'missing')
    assert.equal(subjective.answerSource, 'ai_verified')
    assert.equal(subjective.status, 'active')
    assert.equal(subjective.answer.reference, '参考要点')

    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const rerun = await waitEnrichment(h, batchId)
    assert.equal(rerun.enrichment.answers.total, 4)
    assert.equal(rerun.enrichment.answers.filled, 2)
    assert.equal(rerun.enrichment.answers.conflicts, 1)
    assert.equal(rerun.enrichment.answers.unresolved, 1)
    assert.equal(fake.calls.answers.length, 4)
    assert.equal(fake.calls.judges.length, 1)
  } finally {
    h.cleanup()
  }
})

test('judge failure counts as unresolved and leaves the question missing with a partial enrichment', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_judge_fail'
    commitDirectly(h, [
      previewQuestion(h, 'A', { content: '裁判失败题', type: 'short', options: [], subject: '数学', explanation: '已有解析' }),
    ], { batchId })
    const fake = makeFakeAI({
      judge: () => { throw new Error('judge failed') },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(state.state, 'partial')
    assert.equal(state.budgetBlocked, false)
    assert.match(String(state.error), /judge failed/)
    assert.match(String(state.answers.error), /judge failed/)
    assert.equal(state.callsUsed, 3)
    assert.deepEqual(state.answers, { total: 1, filled: 0, conflicts: 0, unresolved: 1, error: state.answers.error })
    assert.equal(state.retryable, true)
    const question = ownedByContent(h, batchId).get('裁判失败题')
    assert.equal(question.answerSource, 'missing')
    assert.equal(fake.calls.answers.length, 2)
    assert.equal(fake.calls.judges.length, 1)
  } finally {
    h.cleanup()
  }
})

test('provider-unavailable failure stops further enrichment stages without budget blocking, and a later run fills only missing items', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_budget'
    commitDirectly(h, [
      previewQuestion(h, 'A', { content: '预算题 A', subject: '数学', explanation: '已有解析', answerSource: 'missing' }),
      previewQuestion(h, 'B', { content: '预算题 B', subject: '数学', explanation: '已有解析', answerSource: 'missing' }),
    ], { batchId })
    let budgetLimited = true
    const fake = makeFakeAI({
      answer: (input) => {
        if (budgetLimited) throw new LearnError('AI_UNAVAILABLE', '模拟模型不可用')
        return defaultAnswers(input)
      },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
    const partial = await waitEnrichment(h, batchId)
    assert.equal(partial.status, 'committed')
    assert.equal(partial.enrichment.state, 'partial')
    assert.equal(partial.enrichment.budgetBlocked, false)
    assert.match(String(partial.enrichment.error), /AI_UNAVAILABLE/)
    assert.equal(partial.enrichment.callsUsed, 1)
    assert.deepEqual(partial.enrichment.answers, { total: 2, filled: 0, conflicts: 0, unresolved: 2, error: partial.enrichment.answers.error })
    assert.equal(partial.enrichment.retryable, true)
    assert.equal(partial.enrichment.similar.requested, 2)
    assert.equal(partial.enrichment.similar.created, 0)
    assert.equal(fake.calls.similar.length, 0, 'budget failure must skip the later similar stage')
    for (const q of h.store.listImportOwnedQuestions(h.space.id, batchId)) assert.equal(q.answerSource, 'missing')
    assert.equal(fake.calls.answers.length, 1)

    budgetLimited = false
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const recovered = await waitEnrichment(h, batchId)
    assert.equal(recovered.enrichment.state, 'done')
    assert.equal(recovered.enrichment.answers.filled, 2)
    assert.equal(recovered.enrichment.answers.unresolved, 0)
    assert.equal(recovered.enrichment.retryable, false)
    assert.equal(fake.calls.answers.length, 3)
    assert.equal(fake.calls.classify.length, 0)
  } finally {
    h.cleanup()
  }
})

test('ordinary classification batch failure is isolated: auto commit stays successful and answers still complete', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_auto_partial'
    const previewId = seedPreview(h, [
      previewQuestion(h, 'A', { content: '自动失败隔离题', subject: '', explanation: '', answerSource: 'missing' }),
    ], { batchId })
    const fake = makeFakeAI({
      classify: () => { throw new Error('classify boom') },
    })
    h.service.ai = fake.ai
    const committed = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: previewId })
    assert.equal(committed.batch.status, 'committed')
    assert.ok(committed.batch.enrichment)
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(finalBatch.status, 'committed')
    assert.equal(state.state, 'partial')
    assert.equal(state.budgetBlocked, false)
    assert.match(String(state.classification.error), /classify boom/)
    assert.equal(state.classification.failed, 1)
    assert.equal(state.answers.filled, 1)
    assert.equal(state.similar.created, 1)
    assert.equal(state.callsUsed, 4)
    assert.equal(state.retryable, true)
    const question = ownedByContent(h, batchId).get('自动失败隔离题')
    assert.equal(question.answerSource, 'ai_verified')
    assert.equal(fake.calls.answers.length, 2)
    assert.equal(fake.calls.similar.length, 1)
  } finally {
    h.cleanup()
  }
})

test('similar generation fills only the remaining need, counts duplicates, and a rerun is a no-op', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_similar'
    commitDirectly(h, [
      previewQuestion(h, 'A', {
        content: '相似题原题 A', subject: '数学', explanation: '已有解析', answerSource: 'material',
        answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
      }),
      previewQuestion(h, 'B', {
        content: '相似题原题 B', subject: '数学', explanation: '已有解析', answerSource: 'material',
        answerStatus: 'ready', status: 'active', answer: { choice: 'B' }, answerText: 'B',
      }),
    ], { batchId })
    const originals = ownedByContent(h, batchId)
    const originalA = originals.get('相似题原题 A')
    h.store.createQuestion({
      spaceId: h.space.id, content: 'AI 相似题：相似题原题 A #1', type: 'single', options: originalA.options,
      answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: '已有相似题', subject: '数学', tags: [],
      difficulty: 3, aiGenerated: true, parentQuestionId: originalA.id,
      source: { kind: 'ai', fileName: 'existing-child', note: 'AI 根据原题生成相似题' },
      answerSource: 'ai_generated', answerStatus: 'ready', status: 'active',
    })
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 2 })
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.callsUsed, 1)
    assert.equal(finalBatch.enrichment.retryable, false)
    assert.deepEqual(finalBatch.enrichment.similar, {
      perQuestion: 2, requested: 4, created: 4, duplicates: 1, failed: 0,
    })
    assert.equal(fake.calls.similar.length, 1)
    assert.equal(fake.calls.similar[0].seeds.length, 2)
    assert.equal(fake.calls.similar[0].perSeed, 2)
    const ids = h.store.listImportOwnedQuestions(h.space.id, batchId).map(q => q.id)
    const children = h.store.countSimilarChildren(h.space.id, ids)
    for (const id of ids) assert.equal(children.get(id), 2)
    assert.equal(h.store.listImportOwnedQuestions(h.space.id, batchId).length, 2, 'AI children are not in the import ledger')

    const rerun = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 2 })
    assert.equal(rerun.enrichment.state, 'done')
    assert.equal(rerun.enrichment.callsUsed, 1)
    assert.deepEqual(rerun.enrichment.similar, {
      perQuestion: 2, requested: 4, created: 4, duplicates: 1, failed: 0,
    })
    assert.equal(fake.calls.similar.length, 1)

    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 3 })
    const grown = await waitEnrichment(h, batchId)
    assert.equal(grown.enrichment.state, 'done')
    assert.equal(grown.enrichment.callsUsed, 2)
    assert.deepEqual(grown.enrichment.similar, {
      perQuestion: 3, requested: 6, created: 6, duplicates: 5, failed: 0,
    })
    assert.equal(fake.calls.similar.length, 2)
    const grownIds = h.store.listImportOwnedQuestions(h.space.id, batchId).map(q => q.id)
    const grownChildren = h.store.countSimilarChildren(h.space.id, grownIds)
    for (const id of grownIds) assert.equal(grownChildren.get(id), 3)

    const rerunThree = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 3 })
    assert.equal(rerunThree.enrichment.state, 'done')
    assert.equal(rerunThree.enrichment.callsUsed, 2)
    assert.deepEqual(rerunThree.enrichment.similar, {
      perQuestion: 3, requested: 6, created: 6, duplicates: 5, failed: 0,
    })
    assert.equal(fake.calls.similar.length, 2)
  } finally {
    h.cleanup()
  }
})

test('manual enrichment validates ownership/status/params and prevents concurrent runs', async () => {
  const h = makeHarness()
  try {
    const draftId = seedPreview(h, [previewQuestion(h, 'D', { content: '未提交题' })], { batchId: 'imp_enrich_draft' })
    await assert.rejects(
      () => h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId: draftId }),
      (error) => error.code === 'IMPORT_NOT_COMMITTED',
    )
    const batchId = 'imp_enrich_manual'
    commitDirectly(h, [
      previewQuestion(h, 'A', {
        content: '手动补全题', subject: '', explanation: '', answerSource: 'material',
        answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
      }),
    ], { batchId })
    const other = h.store.createSpace({ name: '另一个空间', subjectTags: [], description: '', color: '#123456' })
    await assert.rejects(
      () => h.service.dispatch('imports.enrich', { spaceId: other.id, batchId }),
      (error) => error.code === 'IMPORT_NOT_FOUND',
    )
    for (const similarPerQuestion of [1.5, '1']) {
      await assert.rejects(
        () => h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion }),
        (error) => error.code === 'BAD_REQUEST',
      )
    }

    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      classify: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'classify-gated',
          data: input.items.map(item => ({
            id: item.id, subject: '数学', type: item.type, difficulty: 4, tags: ['AI标签'], explanation: 'AI解析',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    let concurrentId = 'imp_enrich_concurrent'
    commitDirectly(h, [
      previewQuestion(h, 'C', {
        content: '并发补全题', subject: '', explanation: '', answerSource: 'material',
        answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
      }),
    ], { batchId: concurrentId })
    try {
      const started = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId: concurrentId, similarPerQuestion: 0 })
      assert.ok(['queued', 'running'].includes(started.enrichment?.state))
      await reached
      assert.ok(h.service.importEnrichmentHandles.has(concurrentId))
      await assert.rejects(
        () => h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId: concurrentId, similarPerQuestion: 0 }),
        (error) => error.code === 'IMPORT_BUSY' && /AI 补全正在后台进行/.test(error.message),
      )
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(concurrentId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, concurrentId)
    assert.equal(finalBatch.enrichment.state, 'done')
  } finally {
    h.cleanup()
  }
})

test('enrichment handles block import deletion and undo, and deletion works after enrichment finishes', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_busy_delete'
    commitDirectly(h, [
      previewQuestion(h, 'A', {
        content: '补全中禁止删除题', subject: '', explanation: '', answerSource: 'material',
        answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
      }),
    ], { batchId })
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      classify: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'classify-busy-delete',
          data: input.items.map(item => ({
            id: item.id, subject: '数学', type: item.type, difficulty: 4, tags: ['AI标签'], explanation: 'AI解析',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
      await reached
      const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId })
      assert.equal(impact.canDeleteRecord, false)
      assert.equal(impact.canDeleteContent, false)
      assert.equal(impact.canUndo, false)
      assert.ok(impact.messages.some(message => /AI 自动补全正在后台进行/.test(message)))
      await assert.rejects(
        () => h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId }),
        (error) => error.code === 'IMPORT_BUSY' && /AI 自动补全正在后台进行/.test(error.message),
      )
      await assert.rejects(
        () => h.service.dispatch('imports.undo', { spaceId: h.space.id, batchId }),
        (error) => error.code === 'IMPORT_BUSY' && /AI 自动补全正在后台进行/.test(error.message),
      )
      assert.equal(h.store.getImportBatch(h.space.id, batchId).id, batchId)
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(h.service.importEnrichmentHandles.has(batchId), false)
    const deleted = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId, removeContent: true })
    assert.equal(deleted.ok, true)
    assert.throws(
      () => h.store.getImportBatch(h.space.id, batchId),
      (error) => error.code === 'IMPORT_NOT_FOUND',
    )
  } finally {
    h.cleanup()
  }
})

test('bootstrap recovers interrupted queued/running enrichment without leaving fake running state', async () => {
  const h = makeHarness()
  try {
    const failedId = 'imp_enrich_recover_failed'
    const partialId = 'imp_enrich_recover_partial'
    commitDirectly(h, [previewQuestion(h, 'A', { content: '恢复失败题', answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A', subject: '数学', explanation: '已有解析' })], { batchId: failedId })
    commitDirectly(h, [previewQuestion(h, 'B', { content: '恢复部分题', answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A', subject: '数学', explanation: '已有解析' })], { batchId: partialId })
    const now = new Date().toISOString()
    h.store.setImportEnrichment(h.space.id, failedId, {
      state: 'queued', stage: 'classification', startedAt: now, updatedAt: now, callsUsed: 0,
      classification: { total: 1, updated: 0, failed: 0, skipped: 0 },
      answers: { total: 0, filled: 0, conflicts: 0, unresolved: 0 },
      similar: { perQuestion: 1, requested: 1, created: 0, duplicates: 0, failed: 0 },
    })
    h.store.setImportEnrichment(h.space.id, partialId, {
      state: 'running', stage: 'answers', startedAt: now, updatedAt: now, callsUsed: 2,
      classification: { total: 1, updated: 1, failed: 0, skipped: 0 },
      answers: { total: 1, filled: 0, conflicts: 0, unresolved: 1 },
      similar: { perQuestion: 1, requested: 1, created: 0, duplicates: 0, failed: 0 },
    })
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    await h.service.dispatch('app.bootstrap', {})
    const failed = h.store.getImportBatch(h.space.id, failedId)
    const partial = h.store.getImportBatch(h.space.id, partialId)
    assert.equal(failed.enrichment.state, 'failed')
    assert.equal(failed.enrichment.retryable, true)
    assert.equal(failed.enrichment.message, '服务重启，AI 补全已中断，可重新开始')
    assert.ok(failed.enrichment.finishedAt)
    assert.equal(partial.enrichment.state, 'partial')
    assert.equal(partial.enrichment.retryable, true)
    assert.equal(partial.enrichment.message, '服务重启，AI 补全已中断，可重新开始')
    assert.ok(partial.enrichment.finishedAt)
    assert.equal(h.service.importEnrichmentHandles.has(failedId), false)
    assert.equal(h.service.importEnrichmentHandles.has(partialId), false)
    assert.equal(fake.calls.classify.length, 0)
  } finally {
    h.cleanup()
  }
})

test('pages-mode answers group by chunkIndex and both passes receive the same page images', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_pages'
    const pngPath = path.join(h.dir, 'page-0.png')
    const jpgPath = path.join(h.dir, 'page-1.jpg')
    fs.writeFileSync(pngPath, Buffer.from('fake-png-page-0'))
    fs.writeFileSync(jpgPath, Buffer.from('fake-jpg-page-1'))
    const base = { subject: '数学', explanation: '已有解析', answerSource: 'missing' }
    commitDirectly(h, [
      previewQuestion(h, 'P0', {
        content: '页面题 0', ...base, source: { kind: 'file', fileName: 'pages.pdf', chunkIndex: 0 },
      }),
      previewQuestion(h, 'P1', {
        content: '页面题 1', ...base, source: { kind: 'file', fileName: 'pages.pdf', chunkIndex: 1 },
      }),
      previewQuestion(h, 'P2', {
        content: '缺失块题 2', ...base, source: { kind: 'file', fileName: 'pages.pdf' },
      }),
    ], { batchId })
    h.store.db.prepare("UPDATE import_batches SET input_mode='pages' WHERE id=?").run(batchId)
    const insertChunk = h.store.db.prepare(
      "INSERT INTO import_chunks(id,batch_id,chunk_index,start_offset,end_offset,text_hash,status,updated_at,kind,attachments) VALUES(?,?,?,0,0,'','done',?,'pages',?)",
    )
    const now = new Date().toISOString()
    insertChunk.run(`${batchId}-c0`, batchId, 0, now, JSON.stringify([pngPath]))
    insertChunk.run(`${batchId}-c1`, batchId, 1, now, JSON.stringify([jpgPath]))
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.callsUsed, 6)
    assert.deepEqual(finalBatch.enrichment.answers, { total: 3, filled: 3, conflicts: 0, unresolved: 0 })
    assert.equal(fake.calls.answers.length, 6)
    assert.equal(fake.calls.classify.length, 0)
    assert.equal(fake.calls.similar.length, 0)
    const byContent = new Map()
    for (const call of fake.calls.answers) {
      assert.equal(call.context, '')
      assert.equal(call.batchId, batchId)
      const content = call.items[0].content
      const list = byContent.get(content) ?? []
      list.push(call)
      byContent.set(content, list)
    }
    for (const [content, expectedType, expectedName] of [
      ['页面题 0', 'image/png', 'page-0.png'],
      ['页面题 1', 'image/jpeg', 'page-1.jpg'],
    ]) {
      const pair = byContent.get(content)
      assert.equal(pair.length, 2)
      assert.equal(pair[0].pages, pair[1].pages)
      assert.equal(pair[0].pages.length, 1)
      assert.equal(pair[0].pages[0].mediaType, expectedType)
      assert.equal(pair[0].pages[0].name, expectedName)
      assert.ok(Buffer.isBuffer(pair[0].pages[0].data))
      assert.ok(pair[0].pages[0].data.length > 0)
    }
    const missingChunkPair = byContent.get('缺失块题 2')
    assert.equal(missingChunkPair.length, 2)
    assert.deepEqual(missingChunkPair[0].pages, [])
    assert.equal(missingChunkPair[0].pages, missingChunkPair[1].pages)
  } finally {
    h.cleanup()
  }
})

test('classification batches are capped at ten questions and carry batchId', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_classify_batches'
    const questions = Array.from({ length: 11 }, (_, index) => previewQuestion(h, `C${index}`, {
      content: `批量分类题 ${index}`, subject: '', explanation: '',
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
    }))
    commitDirectly(h, questions, { batchId })
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.callsUsed, 2)
    assert.equal(finalBatch.enrichment.classification.updated, 11)
    assert.deepEqual(fake.calls.classify.map(call => call.items.length), [10, 1])
    assert.ok(fake.calls.classify.every(call => call.batchId === batchId))
    assert.equal(fake.calls.answers.length, 0)
  } finally {
    h.cleanup()
  }
})

test('AI_UNAVAILABLE stops later batches and stages without marking budgetBlocked', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_unavailable'
    const questions = Array.from({ length: 11 }, (_, index) => previewQuestion(h, `U${index}`, {
      content: `不可用测试题 ${index}`, subject: '', explanation: '', answerSource: 'missing',
    }))
    commitDirectly(h, questions, { batchId })
    const fake = makeFakeAI({
      classify: () => { throw new LearnError('AI_UNAVAILABLE', '模型暂时不可用') },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
    const finalBatch = await waitEnrichment(h, batchId)
    const state = finalBatch.enrichment
    assert.equal(state.state, 'partial')
    assert.equal(state.budgetBlocked, false)
    assert.equal(state.retryable, true)
    assert.match(String(state.error), /AI_UNAVAILABLE/)
    assert.match(String(state.message), /模型暂时不可用/)
    assert.equal(state.callsUsed, 1)
    assert.equal(state.classification.failed, 11)
    assert.equal(fake.calls.classify.length, 1)
    assert.equal(fake.calls.answers.length, 0)
    assert.equal(fake.calls.similar.length, 0)
  } finally {
    h.cleanup()
  }
})

test('classification skips a question edited during the AI call and leaves the user edit intact', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_classify_edit'
    commitDirectly(h, [previewQuestion(h, 'E', {
      content: '并发分类题', subject: '', explanation: '',
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('并发分类题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      classify: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'classify-edit',
          data: input.items.map(item => ({
            id: item.id, subject: '数学', type: item.type, difficulty: 5, tags: ['AI标签'], explanation: 'AI解析',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
      await reached
      await sleep(5)
      h.store.updateQuestion(h.space.id, original.id, { explanation: '用户新解析' })
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.explanation, '用户新解析')
    assert.equal(question.subject, '')
    assert.equal(question.difficulty, 3)
    assert.ok(!question.tags.includes('AI标签'))
    assert.equal(finalBatch.enrichment.state, 'partial')
    assert.equal(finalBatch.enrichment.retryable, true)
    assert.equal(finalBatch.enrichment.message, '部分补全项未完成，可重试补齐')
    assert.equal(finalBatch.enrichment.classification.updated, 0)
    assert.equal(finalBatch.enrichment.classification.failed, 1)
    assert.equal(finalBatch.enrichment.classification.skipped, 0)
  } finally {
    h.cleanup()
  }
})

test('answer enrichment skips a question filled by the user during the AI call', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_answer_edit'
    commitDirectly(h, [previewQuestion(h, 'E', {
      content: '并发补答题', subject: '数学', explanation: '已有解析', answerSource: 'missing',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('并发补答题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      answer: async (input) => {
        reachedResolve()
        await gate
        return defaultAnswers(input)
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
      await reached
      await sleep(5)
      h.store.updateQuestion(h.space.id, original.id, {
        answer: { choice: 'B' }, answerText: 'B', answerSource: 'manual', answerStatus: 'ready', status: 'active',
      })
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.answerSource, 'manual')
    assert.equal(question.answer.choice, 'B')
    assert.equal(question.answerText, 'B')
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.retryable, false)
    assert.deepEqual(finalBatch.enrichment.answers, { total: 0, filled: 0, conflicts: 0, unresolved: 0 })
    assert.equal(fake.calls.answers.length, 2)
  } finally {
    h.cleanup()
  }
})

test('archiving during enrichment skips writes, does not revive the question, and excludes it from remaining', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_archive_running'
    commitDirectly(h, [previewQuestion(h, 'A', {
      content: '运行中归档题', subject: '', explanation: '',
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('运行中归档题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      classify: async (input) => {
        reachedResolve()
        await gate
        return {
          jobId: 'classify-archive',
          data: input.items.map(item => ({
            id: item.id, subject: '数学', type: item.type, difficulty: 4, tags: ['AI标签'], explanation: 'AI解析',
          })),
        }
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
      await reached
      await sleep(5)
      h.store.archiveQuestion(h.space.id, original.id)
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.status, 'archived')
    assert.equal(question.subject, '')
    assert.equal(question.explanation, '')
    assert.equal(finalBatch.enrichment.state, 'done')
    assert.equal(finalBatch.enrichment.retryable, false)
    assert.equal(finalBatch.enrichment.classification.total, 0)
    assert.equal(finalBatch.enrichment.classification.updated, 0)
    assert.equal(finalBatch.enrichment.classification.skipped, 0)
  } finally {
    h.cleanup()
  }
})

test('similar generation creates no orphan when the parent is deleted during the AI call', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_parent_deleted'
    commitDirectly(h, [previewQuestion(h, 'P', {
      content: '并列父题', subject: '数学', explanation: '已有解析',
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('并列父题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      similar: async (input) => {
        reachedResolve()
        await gate
        return defaultSimilar(input)
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
      await reached
      await sleep(5)
      h.store.deleteQuestion(h.space.id, original.id)
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    const row = h.store.db.prepare('SELECT COUNT(*) AS n FROM questions WHERE space_id=?').get(h.space.id)
    assert.equal(row.n, 0)
    assert.equal(finalBatch.enrichment.similar.created, 0)
    assert.equal(finalBatch.enrichment.similar.duplicates, 0)
    assert.equal(finalBatch.enrichment.similar.failed, 0)
    assert.equal(finalBatch.enrichment.retryable, false)
    assert.equal(fake.calls.similar.length, 1)
  } finally {
    h.cleanup()
  }
})

test('similar generation skips a changed parent and preserves the user edit', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_parent_changed'
    commitDirectly(h, [previewQuestion(h, 'P', {
      content: '更新父题', subject: '数学', explanation: '已有解析',
      answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('更新父题')
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const fake = makeFakeAI({
      similar: async (input) => {
        reachedResolve()
        await gate
        return defaultSimilar(input)
      },
    })
    h.service.ai = fake.ai
    try {
      await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
      await reached
      await sleep(5)
      h.store.updateQuestion(h.space.id, original.id, { explanation: '用户更新解析' })
    } finally {
      release()
      const handle = h.service.importEnrichmentHandles.get(batchId)
      if (handle) await handle
    }
    const finalBatch = await waitEnrichment(h, batchId)
    const question = h.store.getQuestion(h.space.id, original.id)
    assert.equal(question.explanation, '用户更新解析')
    assert.equal(h.store.countSimilarChildren(h.space.id, [original.id]).get(original.id), 0)
    assert.equal(finalBatch.enrichment.state, 'partial')
    assert.equal(finalBatch.enrichment.retryable, true)
    assert.equal(finalBatch.enrichment.message, '部分补全项未完成，可重试补齐')
    assert.equal(finalBatch.enrichment.similar.created, 0)
    assert.equal(finalBatch.enrichment.similar.failed, 1)
  } finally {
    h.cleanup()
  }
})

test('a no-op rerun recomputes cumulative stats after a provider-failed partial enrichment is completed externally', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_preserve_partial'
    commitDirectly(h, [previewQuestion(h, 'A', {
      content: '历史统计题', subject: '数学', explanation: '已有解析', answerSource: 'missing',
    })], { batchId })
    const original = ownedByContent(h, batchId).get('历史统计题')
    const fake = makeFakeAI({
      answer: () => { throw new LearnError('AI_UNAVAILABLE', '模拟模型不可用') },
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const partial = await waitEnrichment(h, batchId)
    assert.equal(partial.enrichment.state, 'partial')
    assert.equal(partial.enrichment.callsUsed, 1)
    assert.equal(partial.enrichment.answers.unresolved, 1)
    assert.equal(partial.enrichment.budgetBlocked, false)
    await sleep(5)
    h.store.updateQuestion(h.space.id, original.id, {
      answer: { choice: 'A' }, answerText: 'A', answerSource: 'manual', answerStatus: 'ready', status: 'active',
    })
    const rerun = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    assert.equal(rerun.enrichment.state, 'done')
    assert.equal(rerun.enrichment.stage, 'done')
    assert.equal(rerun.enrichment.retryable, false)
    assert.equal(rerun.enrichment.message, '所有可补全项均已具备，无需调用 AI。')
    assert.equal(rerun.enrichment.callsUsed, 1)
    assert.equal(rerun.enrichment.budgetBlocked, false)
    assert.equal(rerun.enrichment.error, undefined)
    assert.equal(rerun.enrichment.answers.total, 0)
    assert.equal(rerun.enrichment.answers.filled, 0)
    assert.equal(rerun.enrichment.answers.conflicts, 0)
    assert.equal(rerun.enrichment.answers.unresolved, 0)
    assert.deepEqual(rerun.enrichment.classification, { total: 1, updated: 1, failed: 0, skipped: 0 })
    assert.equal(fake.calls.answers.length, 1)
  } finally {
    h.cleanup()
  }
})

test('a second run that fills only the last missing question reports cumulative classification, answer and similar totals', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_cumulative'
    commitDirectly(h, [
      previewQuestion(h, 'A', { content: '累计题 A', subject: '', explanation: '', answerSource: 'missing' }),
      previewQuestion(h, 'B', { content: '累计题 B', subject: '', explanation: '', answerSource: 'missing' }),
      previewQuestion(h, 'C', { content: '累计题 C', subject: '', explanation: '', answerSource: 'missing' }),
    ], { batchId })
    let phase = 1
    const fake = makeFakeAI({
      answer: (input) => {
        const passB = String(input.passLabel ?? '').includes('B')
        return {
          jobId: `answer-phase-${phase}`,
          data: input.items.map(item => {
            if (item.content === '累计题 A') return attempt(input, item, answerSpec('single', 'A'))
            if (item.content === '累计题 B') return attempt(input, item, answerSpec('single', passB ? 'B' : 'A'))
            if (phase === 1 && passB) {
              return { id: item.id, solvable: false, answer: null, confidence: 0.2, reasoning: '首轮无法确定' }
            }
            return attempt(input, item, answerSpec('single', 'A'))
          }),
        }
      },
    })
    h.service.ai = fake.ai

    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
    const first = await waitEnrichment(h, batchId)
    assert.equal(first.enrichment.state, 'partial')
    assert.equal(first.enrichment.retryable, true)
    assert.deepEqual(first.enrichment.classification, { total: 3, updated: 3, failed: 0, skipped: 0 })
    assert.deepEqual(first.enrichment.answers, { total: 3, filled: 1, conflicts: 1, unresolved: 1 })
    assert.deepEqual(first.enrichment.similar, {
      perQuestion: 1, requested: 3, created: 3, duplicates: 0, failed: 0,
    })
    assert.equal(first.enrichment.callsUsed, 4)

    phase = 2
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
    const second = await waitEnrichment(h, batchId)
    assert.equal(second.enrichment.state, 'done')
    assert.equal(second.enrichment.retryable, false)
    assert.deepEqual(second.enrichment.classification, { total: 3, updated: 3, failed: 0, skipped: 0 })
    assert.deepEqual(second.enrichment.answers, { total: 3, filled: 2, conflicts: 1, unresolved: 0 })
    assert.deepEqual(second.enrichment.similar, {
      perQuestion: 1, requested: 3, created: 3, duplicates: 0, failed: 0,
    })
    assert.equal(second.enrichment.callsUsed, 6)

    const third = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 1 })
    assert.equal(third.enrichment.state, 'done')
    assert.equal(third.enrichment.message, '所有可补全项均已具备，无需调用 AI。')
    assert.deepEqual(third.enrichment.classification, { total: 3, updated: 3, failed: 0, skipped: 0 })
    assert.deepEqual(third.enrichment.answers, { total: 3, filled: 2, conflicts: 1, unresolved: 0 })
    assert.deepEqual(third.enrichment.similar, {
      perQuestion: 1, requested: 3, created: 3, duplicates: 0, failed: 0,
    })
    assert.equal(third.enrichment.callsUsed, 6)
    assert.equal(fake.calls.classify.length, 1)
    assert.equal(fake.calls.answers.length, 4)
    assert.equal(fake.calls.similar.length, 1)
  } finally {
    h.cleanup()
  }
})

test('classification will not switch to a choice type with fewer than two options, but still fills other fields', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_type_options'
    commitDirectly(h, [previewQuestion(h, 'T', {
      content: '选项不足题', type: 'single', options: [{ key: 'A', text: '唯一选项' }],
      subject: '', explanation: '', answerSource: 'missing',
    })], { batchId })
    const fake = makeFakeAI({
      classify: (input) => ({
        jobId: 'classify-options',
        data: input.items.map(item => ({
          id: item.id, subject: '数学', type: 'multiple', difficulty: 5,
          tags: ['AI标签'], explanation: 'AI解析',
        })),
      }),
      answer: (input) => ({
        jobId: 'answer-unsolvable',
        data: input.items.map(item => ({
          id: item.id, solvable: false, answer: null, confidence: 0.1, reasoning: '无法确定',
        })),
      }),
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    const question = ownedByContent(h, batchId).get('选项不足题')
    assert.equal(question.type, 'single')
    assert.deepEqual(question.options, [{ key: 'A', text: '唯一选项' }])
    assert.equal(question.subject, '数学')
    assert.equal(question.explanation, 'AI解析')
    assert.equal(question.difficulty, 5)
    assert.ok(question.tags.includes('AI标签'))
    assert.equal(question.answerSource, 'missing')
    assert.equal(finalBatch.enrichment.classification.updated, 1)
    assert.equal(finalBatch.enrichment.state, 'partial')
    assert.equal(finalBatch.enrichment.retryable, true)
  } finally {
    h.cleanup()
  }
})

test('a previously archived question is excluded from initial totals and is never revived', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_archived_before'
    commitDirectly(h, [
      previewQuestion(h, 'A', {
        content: '已归档题', subject: '', explanation: '', answerSource: 'missing',
      }),
      previewQuestion(h, 'B', {
        content: '正常完成题', subject: '数学', explanation: '已有解析',
        answerSource: 'material', answerStatus: 'ready', status: 'active', answer: { choice: 'A' }, answerText: 'A',
      }),
    ], { batchId })
    const owned = ownedByContent(h, batchId)
    const archived = owned.get('已归档题')
    h.store.archiveQuestion(h.space.id, archived.id)
    const fake = makeFakeAI()
    h.service.ai = fake.ai
    const rerun = await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    assert.equal(rerun.enrichment.state, 'done')
    assert.equal(rerun.enrichment.classification.total, 1)
    assert.equal(rerun.enrichment.answers.total, 0)
    assert.equal(rerun.enrichment.similar.requested, 0)
    assert.equal(rerun.enrichment.callsUsed, 0)
    const preserved = h.store.getQuestion(h.space.id, archived.id)
    assert.equal(preserved.status, 'archived')
    assert.equal(preserved.subject, '')
    assert.equal(preserved.explanation, '')
    assert.equal(preserved.answerSource, 'missing')
    assert.equal(fake.calls.classify.length, 0)
    assert.equal(fake.calls.answers.length, 0)
    assert.equal(fake.calls.similar.length, 0)
  } finally {
    h.cleanup()
  }
})

test('subjective enrichment auto-activates only at confidence >= 0.85 and leaves lower confidence for review', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_enrich_subjective_confidence'
    commitDirectly(h, [
      previewQuestion(h, 'H', { content: '高置信主观题', type: 'short', options: [], subject: '数学', explanation: '已有解析' }),
      previewQuestion(h, 'L', { content: '低置信主观题', type: 'short', options: [], subject: '数学', explanation: '已有解析' }),
    ], { batchId })
    const fake = makeFakeAI({
      answer: (input) => ({
        jobId: `answer-${input.passLabel}`,
        data: input.items.map(item => attempt(input, item, answerSpec('short', 'A'), {
          confidence: item.content === '高置信主观题' ? 0.9 : 0.82,
          answerText: '参考要点',
        })),
      }),
    })
    h.service.ai = fake.ai
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    const finalBatch = await waitEnrichment(h, batchId)
    assert.equal(finalBatch.enrichment.state, 'done')
    const owned = ownedByContent(h, batchId)
    const high = owned.get('高置信主观题')
    const low = owned.get('低置信主观题')
    assert.equal(high.answerSource, 'ai_verified')
    assert.equal(high.answerConfidence, 0.9)
    assert.equal(high.status, 'active')
    assert.equal(low.answerSource, 'ai_verified')
    assert.equal(low.answerConfidence, 0.82)
    assert.equal(low.status, 'needs_review')
  } finally {
    h.cleanup()
  }
})
