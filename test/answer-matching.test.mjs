import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'
import { MAX_IMPORT_FILE_BYTES } from '../src/shared/types.ts'

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-answer-match-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const realNormalizer = Object.create(LearnAI.prototype)

function longText() {
  const parts = []
  for (let i = 0; i < 18; i++) parts.push(`## 第 ${i + 1} 节\n\n` + `复习内容第 ${i + 1} 段。`.repeat(30))
  return parts.join('\n\n')
}

async function waitJob(service, spaceId, jobId, pred, timeoutMs = 8000) {
  const started = Date.now(); let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (pred(last)) return last
    await sleep(15)
  }
  throw new Error('job wait timeout: ' + JSON.stringify(last?.job?.progress))
}

function missingQuestions(input) {
  const base = { spaceId: input.spaceId, options: [{ key: 'A', text: '4' }, { key: 'B', text: '7' }, { key: 'C', text: '9' }, { key: 'D', text: '10' }], difficulty: 1, subject: '数学', tags: [], knowledgeTitles: [], aiGenerated: true, selected: true, status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review', source: { kind: 'file', fileName: input.sourceName, chunkIndex: input.chunk.index } }
  if (input.chunk.index !== 0) return []
  return [
    { ...base, key: 'qAI1', content: '1. 下列哪个是质数？', type: 'single', sourceNumber: '1', sourceSection: '一、选择题', answer: { type: 'single', choice: '' }, answerText: '', explanation: '' },
    { ...base, key: 'qAI2', content: '2. 下列哪个是偶数？', type: 'single', sourceNumber: '2', sourceSection: '一、选择题', answer: { type: 'single', choice: '' }, answerText: '', explanation: '' },
  ]
}

function baseFake(overrides = {}) {
  const calls = { analyze: [], answer: 0, keyMatch: 0, kbMatch: 0 }
  const ai = {
    status: async () => ({ available: true }),
    analyzeImport: async (input) => {
      calls.analyze.push(input.chunk.index)
      return {
        jobId: 'job-' + input.chunk.index,
        data: {
          summary: `第 ${input.chunk.index + 1} 块`, nodes: [], edges: [],
          questions: missingQuestions(input),
          answerKeys: input.chunk.index === 1 ? [
            { key: 'k1', label: '1', section: '一、选择题', typeHint: 'single', answer: { choice: 'B' }, answerText: 'B', explanation: '7 是质数', evidence: '1. B', sourceChunkIndex: 1 },
            { key: 'k2', label: '2', section: '一、选择题', typeHint: 'single', answer: { choice: 'A' }, answerText: 'A', explanation: '4 是偶数', evidence: '2. A', sourceChunkIndex: 1 },
          ] : [],
        },
      }
    },
    normalizeMatchedAnswer: (input) => realNormalizer.normalizeMatchedAnswer(input),
    answerQuestions: async () => { calls.answer += 1; return { jobId: 'answer-noop', data: [] } },
    matchAnswerKeys: async () => { calls.keyMatch += 1; return { jobId: 'key-noop', data: [] } },
    matchKnowledgeAnswers: async () => { calls.kbMatch += 1; return { jobId: 'kb-noop', data: [] } },
    ...overrides,
  }
  return { ai, calls }
}

test('file answer-key entries match across chunks deterministically without model fallback or fill', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = baseFake()
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const sourceName = '答案区.md'
    const first = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '题干内容', chunk: { index: 0, total: 2 }, stage: 'questions',
    })
    const second = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '答案内容', chunk: { index: 1, total: 2 }, stage: 'questions',
    })
    const questions = first.data.questions
    const result = await service.matchFileAnswerKeys({
      spaceId, sourceName, questions, answerKeys: second.data.answerKeys,
    })
    assert.equal(result.matched, 2)
    assert.equal(questions.length, 2)
    for (const q of questions) {
      assert.equal(q.answerSource, 'material_matched')
      assert.equal(q.answerStatus, 'ready')
      assert.equal(q.status, 'active')
      assert.match(q.answerRef, /"matchedFrom":"file_answer_key"/)
      assert.match(q.answerRef, /"matchedBy":"deterministic"/)
      assert.match(q.answerRef, /"sourceChunkIndex":1/)
      assert.ok(q.answerEvidence)
    }
    assert.equal(questions[0].answerText, 'B')
    assert.equal(questions[0].answer.choice, 'B')
    assert.equal(questions[0].explanation, '7 是质数')
    assert.equal(fake.calls.keyMatch, 0)
    assert.equal(fake.calls.kbMatch, 0)
    assert.equal(fake.calls.answer, 0)
  } finally { cleanup() }
})

test('matchFileAnswerKeys model fallback can pair an ambiguous question with a leftover file answer-key entry', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = baseFake({
      analyzeImport: async (input) => ({
        jobId: 'job-model', data: {
          summary: '第 1 块', nodes: [], edges: [],
          questions: input.chunk.index === 0 ? [{ ...missingQuestions(input)[0], key: 'qAI1', sourceNumber: 'X-1', sourceSection: '一、选择题' }] : [],
          answerKeys: input.chunk.index === 1 ? [{ key: 'k1', label: 'A卷-1', section: '一、选择题', typeHint: 'single', answer: { choice: 'B' }, answerText: 'B', explanation: '模型复核', evidence: '答案 A卷-1 B', sourceChunkIndex: 1 }] : [],
        },
      }),
      matchAnswerKeys: async (input) => {
        fake.calls.keyMatch += 1
        return { jobId: 'key-model', data: input.questions.map(q => ({ questionId: q.id, keyIndex: 0, confidence: 0.94, reason: '题号和题干与 A 卷一致' })) }
      },
    })
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const sourceName = '模型匹配.md'
    const first = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '题干内容', chunk: { index: 0, total: 2 }, stage: 'questions',
    })
    const second = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '答案内容', chunk: { index: 1, total: 2 }, stage: 'questions',
    })
    const q = first.data.questions[0]
    const result = await service.matchFileAnswerKeys({
      spaceId, sourceName, questions: [q], answerKeys: second.data.answerKeys,
    })
    assert.equal(result.matched, 1)
    assert.equal(fake.calls.keyMatch, 1)
    assert.equal(fake.calls.kbMatch, 0)
    assert.equal(fake.calls.answer, 0)
    assert.equal(q.answerSource, 'material_matched')
    assert.match(q.answerRef, /"matchedBy":"model"/)
    assert.equal(q.answerText, 'B')
  } finally { cleanup() }
})

test('matchKnowledgeBaseAnswers matches the same question with provenance and skips AI fill', async () => {
  const { service, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const doc = service.store.createKnowledgeDoc({
      spaceId, title: '高数练习答案', kind: 'file', tags: ['数学'],
      text: '计算题：1+1=?  答案：2。解析：基础加法。',
    })
    const fake = baseFake({
      analyzeImport: async (input) => ({
        jobId: 'job-kb', data: {
          summary: '缺答案题', nodes: [], edges: [],
          questions: input.chunk.index === 0 ? [{
            key: 'qAI1', spaceId, content: '计算：1+1=?', type: 'numeric', answer: { type: 'numeric', value: 0 }, answerText: '',
            options: [], difficulty: 1, subject: '数学', tags: [], knowledgeTitles: [], aiGenerated: true, selected: true,
            status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review', source: { kind: 'file', fileName: input.sourceName, chunkIndex: 0 },
          }] : [],
          answerKeys: [],
        },
      }),
      matchKnowledgeAnswers: async (input) => {
        fake.calls.kbMatch += 1
        return { jobId: 'kb-model', data: input.items.map(item => ({
          id: item.id, found: true, candidateIndex: 0, answer: { value: 2 }, answerText: '2', explanation: '基础加法',
          confidence: 0.92, evidence: '答案：2', reason: '题干一致',
        })) }
      },
    })
    service.ai = fake.ai
    const sourceName = '知识库匹配.md'
    const extracted = await fake.ai.analyzeImport({
      spaceId, sourceName, sourceKind: 'file', text: '计算：1+1=?', chunk: { index: 0, total: 1 }, stage: 'questions',
    })
    const q = extracted.data.questions[0]
    const result = await service.matchKnowledgeBaseAnswers({
      spaceId, questions: [q], preferredTags: ['数学'], excludeBatchId: 'imp-not-this-doc',
    })
    assert.equal(result.matched, 1)
    assert.equal(fake.calls.kbMatch, 1)
    assert.equal(fake.calls.keyMatch, 0)
    assert.equal(fake.calls.answer, 0)
    assert.equal(q.answerSource, 'knowledge_matched')
    assert.equal(q.answerStatus, 'ready')
    assert.equal(q.answer.value, 2)
    assert.equal(q.answerText, '2')
    assert.match(q.answerRef, /"matchedFrom":"knowledge_base"/)
    const ref = JSON.parse(q.answerRef)
    assert.equal(ref.knowledgeDocId, doc.id)
    assert.equal(ref.knowledgeDocTitle, '高数练习答案')
    assert.equal(ref.knowledgeOrdinal, 0)
    assert.match(q.answerEvidence, /答案：2/)
  } finally { cleanup() }
})

test('answer evidence/ref are persisted and manual edits clear them; 42MB cap is shared', async () => {
  const { service, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const created = service.store.createQuestion({
      spaceId, content: '1+1=?', type: 'numeric', answer: { type: 'numeric', value: 2 }, answerText: '2',
      answerSource: 'material_matched', answerStatus: 'ready', answerConfidence: 0.98,
      answerEvidence: '答案：2', answerRef: '{"matchedFrom":"file_answer_key","keyLabel":"1"}',
    })
    const saved = service.store.getQuestion(spaceId, created.id)
    assert.equal(saved.answerSource, 'material_matched')
    assert.equal(saved.answerEvidence, '答案：2')
    assert.match(saved.answerRef, /file_answer_key/)
    const edited = service.store.updateQuestion(spaceId, created.id, { answerText: '2.0', answer: { type: 'numeric', value: 2 } })
    assert.equal(edited.answerSource, 'manual')
    assert.equal(edited.answerEvidence, undefined)
    assert.equal(edited.answerRef, undefined)
    assert.equal(MAX_IMPORT_FILE_BYTES, 42 * 1024 * 1024)
  } finally { cleanup() }
})
