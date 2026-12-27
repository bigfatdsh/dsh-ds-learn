import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-import-ai-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

function fakeChunkAi(calls, failIndex) {
  return {
    status: async () => ({ available: true }),
    analyzeImport: async (input) => {
      const index = input.chunk?.index ?? 0
      calls.push({ index, total: input.chunk?.total, chars: input.text.length })
      if (index === failIndex) throw new Error('simulated chunk failure')
      return {
        jobId: `job-${index}`,
        data: {
          summary: `第 ${index + 1} 块摘要`,
          nodes: [{
            key: 'n1', spaceId: input.spaceId, kind: 'concept', title: `分块知识点 ${index + 1}`,
            summary: '摘要', contentMarkdown: '内容', tags: ['测试'], aiGenerated: true, status: 'confirmed', selected: true, confidence: 0.8,
            source: { kind: 'ai', fileName: input.sourceName, note: `AI 解析 · 第 ${index + 1}/${input.chunk.total} 块` },
          }],
          edges: [],
          questions: [{
            key: 'q1', spaceId: input.spaceId, content: `第 ${index + 1} 块 AI 题：1+1=?`, type: 'numeric', options: [],
            answer: { type: 'numeric', value: index + 2 }, answerText: String(index + 2), explanation: '测试', difficulty: 1,
            subject: '数学', tags: [], aiGenerated: true, selected: true,
            source: { kind: 'ai', fileName: input.sourceName, note: `AI 从材料中提取 · 第 ${index + 1}/${input.chunk.total} 块` },
          }],
        },
      }
    },
  }
}

test('imports.preview sends every chunk to AI and merges all chunk results (no truncation)', async () => {
  const { service, cleanup } = makeService()
  try {
    const calls = []
    service.ai = fakeChunkAi(calls)
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const paragraphs = []
    for (let i = 0; i < 90; i++) paragraphs.push(`## 小节 ${i + 1}\n\n` + `第 ${i + 1} 段的知识内容，用于验证分块覆盖。`.repeat(30))
    const text = paragraphs.join('\n\n')
    assert.ok(text.length > 30000)
    const preview = await service.dispatch('imports.preview', { spaceId, text, fileName: 'long-textbook.md' })
    assert.equal(preview.engine, 'ai')
    assert.ok(preview.coverage.totalChunks > 1)
    assert.equal(calls.length, preview.coverage.totalChunks)
    assert.deepEqual(calls.map(c => c.index), Array.from({ length: preview.coverage.totalChunks }, (_, i) => i))
    assert.ok(calls.every(c => c.total === preview.coverage.totalChunks && c.chars <= 7000))
    assert.equal(preview.coverage.analyzedChunks, preview.coverage.totalChunks)
    assert.deepEqual(preview.coverage.failedChunks, [])
    assert.equal(preview.questions.length, preview.coverage.totalChunks)
    assert.equal(preview.nodes.length, preview.coverage.totalChunks)
    assert.ok(preview.questions.some(q => /第 1 块/.test(q.content)))
    assert.ok(preview.questions.some(q => new RegExp(`第 ${preview.coverage.totalChunks} 块`).test(q.content)))
    assert.ok(preview.nodes.every(n => !String(n.source?.note ?? '').includes('截断')))
  } finally { cleanup() }
})

test('imports.preview keeps analyzed chunks and reports failed chunk coverage without local fallback', async () => {
  const { service, cleanup } = makeService()
  try {
    const calls = []
    service.ai = fakeChunkAi(calls, 1)
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const text = Array.from({ length: 60 }, (_, i) => `## 小节 ${i + 1}\n\n` + `内容 ${i + 1} `.repeat(80)).join('\n\n')
    const preview = await service.dispatch('imports.preview', { spaceId, text, fileName: 'long-textbook.md' })
    assert.ok(preview.coverage.totalChunks >= 3)
    assert.deepEqual(preview.coverage.failedChunks, [1])
    assert.equal(preview.coverage.analyzedChunks, preview.coverage.totalChunks - 1)
    assert.ok(preview.warnings.some(w => /未完成模型分析/.test(w) && /没有用本地规则替代/.test(w)))
    assert.equal(preview.questions.length, preview.coverage.analyzedChunks)
  } finally { cleanup() }
})

test('AI normalization keeps unanswered source questions for review but never accepts incomplete generated variants', () => {
  const normalize = (raw, opts = {}) => LearnAI.prototype.normalizeVariant.call({}, raw, {}, opts)
  const fill = normalize({ content: '当 x→0 时，cos2x−1 与 sin²kx 为等价无穷小，则 k = ____。', type: 'fill', answer: {}, answerText: '' }, { allowIncomplete: true })
  assert.ok(fill)
  assert.equal(fill.type, 'fill')
  assert.equal(fill.status, 'needs_review')
  assert.deepEqual(fill.answer.accepted, [])
  assert.equal(normalize({ content: '未作答填空题', type: 'fill', answer: {}, answerText: '' }), null)

  const multi = normalize({
    content: '下列哪些是偶数？', type: 'multiple',
    options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }, { key: 'C', text: '4' }],
    answer: {}, answerText: '',
  }, { allowIncomplete: true })
  assert.ok(multi)
  assert.equal(multi.status, 'needs_review')
  assert.equal(normalize({ content: '多选', type: 'multiple', options: [{ key: 'A', text: 'x' }, { key: 'B', text: 'y' }], answer: { choice: ['A'] } }), null)
})

function answerFillFake(secondAccepted) {
  const passes = []
  return {
    passes,
    ai: {
      status: async () => ({ available: true }),
      analyzeImport: async (input) => ({
        jobId: 'job-extract',
        data: {
          summary: '带无答案题的块', nodes: [], edges: [],
          questions: [{
            key: 'qAI1', spaceId: input.spaceId, content: '填空题：2 的平方根中正的近似值是多少？', type: 'fill', options: [],
            answer: { type: 'fill', accepted: [] }, answerText: '', difficulty: 1, subject: '数学', tags: [],
            aiGenerated: true, selected: true, status: 'needs_review',
            answerSource: 'missing', answerStatus: 'needs_review',
            source: { kind: 'file', fileName: input.sourceName, chunkIndex: input.chunk?.index ?? 0 },
            warning: '材料原题缺少答案',
          }],
        },
      }),
      answerQuestions: async (input) => {
        const pass = input.passLabel?.includes(' A') ? 'A' : 'B'
        passes.push(pass)
        const accepted = pass === 'A' ? ['1.414'] : secondAccepted
        return {
          jobId: `job-answer-${pass}`,
          data: input.items.map(item => ({
            id: item.id, solvable: true, confidence: 0.9, evidence: '原文上下文',
            reasoning: `${pass} 的推导`, error: undefined,
            answer: {
              spaceId: '', content: item.content, type: 'fill', options: [],
              answer: { type: 'fill', accepted }, answerText: accepted[0] ?? '',
              explanation: `${pass} 的解析`, aiGenerated: true, status: 'active',
            },
          })),
        }
      },
      judgeAnswerAgreement: async () => ({ jobId: 'j', data: { agree: true, reason: '一致' } }),
    },
  }
}

test('fillMissingAnswers fills missing answers only when two independent AI solves agree (ai_verified)', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = answerFillFake(['1.414'])
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const sourceName = 'fill.md'
    const extracted = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '无答案的填空复习题。',
      chunk: { index: 0, total: 1 }, stage: 'questions',
    })
    const questions = extracted.data.questions
    const result = await service.fillMissingAnswers({
      spaceId, sourceName, questions,
      chunks: [{ index: 0, start: 0, end: 10, text: '无答案的填空复习题。' }],
      fullText: '无答案的填空复习题。',
    })
    assert.deepEqual(fake.passes, ['A', 'B'])
    assert.equal(result.filled, 1)
    assert.equal(result.conflicts, 0)
    assert.equal(questions.length, 1)
    const q = questions[0]
    assert.equal(q.answerSource, 'ai_verified')
    assert.equal(q.answerStatus, 'ready')
    assert.equal(q.status, 'active')
    assert.deepEqual(q.answer.accepted, ['1.414'])
    assert.equal(q.answerText, '1.414')
    assert.equal(q.answerReasoning, 'A 的推导')
  } finally { cleanup() }
})

test('fillMissingAnswers stores conflicting independent AI solves as ai_conflict with no graded answer', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = answerFillFake(['9.9'])
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const sourceName = 'fill.md'
    const extracted = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '无答案的填空复习题。',
      chunk: { index: 0, total: 1 }, stage: 'questions',
    })
    const questions = extracted.data.questions
    const result = await service.fillMissingAnswers({
      spaceId, sourceName, questions,
      chunks: [{ index: 0, start: 0, end: 10, text: '无答案的填空复习题。' }],
      fullText: '无答案的填空复习题。',
    })
    assert.equal(result.filled, 0)
    assert.equal(result.conflicts, 1)
    const q = questions[0]
    assert.equal(q.answerSource, 'ai_conflict')
    assert.equal(q.answerStatus, 'conflict')
    assert.equal(q.status, 'needs_review')
    assert.equal(q.answerText, '')
    assert.deepEqual(q.answer.accepted, [])
    const draft = JSON.parse(q.answerDraft)
    assert.deepEqual(draft.first.answer.accepted, ['1.414'])
    assert.deepEqual(draft.second.answer.accepted, ['9.9'])
    assert.match(q.warning, /两次独立 AI 解答不一致/)
  } finally { cleanup() }
})

test('answer provenance survives SQLite persistence and a manual answer edit becomes manual', async () => {
  const { service, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const created = service.store.createQuestion({
      spaceId, content: '1+1=?', type: 'numeric', answer: { type: 'numeric', value: 2 }, answerText: '2',
      answerSource: 'ai_verified', answerStatus: 'ready', answerConfidence: 0.91, answerVerifiedAt: '2026-12-27T04:30:00.000Z', answerReasoning: '加法',
    })
    const saved = service.store.getQuestion(spaceId, created.id)
    assert.equal(saved.answerSource, 'ai_verified')
    assert.equal(saved.answerStatus, 'ready')
    assert.equal(saved.answerConfidence, 0.91)
    assert.equal(saved.answerReasoning, '加法')
    const edited = service.store.updateQuestion(spaceId, created.id, { answerText: '两', answer: { type: 'numeric', value: 2 } })
    assert.equal(edited.answerSource, 'manual')
    assert.equal(edited.answerStatus, 'ready')
    const conflicted = service.store.createQuestion({
      spaceId, content: '1+2=?', type: 'numeric', answer: { type: 'numeric', value: 3 }, answerSource: 'ai_conflict', answerStatus: 'conflict',
      answerDraft: '{"first":1,"second":2}',
    })
    const draft = service.store.getQuestion(spaceId, conflicted.id)
    assert.equal(draft.answerSource, 'ai_conflict')
    assert.equal(draft.answerStatus, 'conflict')
    assert.match(draft.answerDraft, /first/)
  } finally { cleanup() }
})
