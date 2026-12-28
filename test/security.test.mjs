import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { readUrlText } from '../src/host/importer.ts'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-security-'))
  const store = new LearnStore(path.join(dir, 'test.sqlite'))
  return { store, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('undong an import never deletes an existing concept, edge or question', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const existing = store.createNode({ spaceId: space.id, title: '乘法', contentMarkdown: '原有笔记' })
    const other = store.createNode({ spaceId: space.id, title: '除法' })
    const existingEdge = store.createEdge({ spaceId: space.id, from: existing.id, to: other.id, relation: 'related' })
    const preview = store.createImportPreview(space.id, {
      spaceId: space.id, sourceName: '导入.md', sourceKind: 'file', textPreview: '', summary: '', engine: 'local', warnings: [],
      nodes: [
        { key: 'n1', spaceId: space.id, title: '乘法', kind: 'concept', selected: true },
        { key: 'n2', spaceId: space.id, title: '除法', kind: 'concept', selected: true },
        { key: 'n3', spaceId: space.id, title: '新知识', kind: 'concept', selected: true },
      ],
      edges: [{ key: 'e1', fromKey: 'n1', toKey: 'n2', relation: 'related', selected: true }],
      questions: [{ key: 'q1', spaceId: space.id, content: '3×4=?', type: 'numeric', answer: { type: 'numeric', value: 12 }, knowledgeTitles: ['乘法'], selected: true }],
    })
    const commit = store.commitImport(space.id, preview.batchId)
    assert.equal(commit.created.nodes.length, 1)
    assert.equal(commit.created.edges.length, 0)
    assert.equal(store.getNode(space.id, existing.id).contentMarkdown, '原有笔记')
    assert.equal(store.getNode(space.id, other.id).title, '除法')
    assert.ok(store.listEdges(space.id).some(e => e.id === existingEdge.id))
    store.undoImport(space.id, preview.batchId)
    assert.equal(store.getNode(space.id, existing.id).title, '乘法')
    assert.equal(store.getNode(space.id, other.id).title, '除法')
    assert.ok(store.listEdges(space.id).some(e => e.id === existingEdge.id))
    assert.equal(store.listQuestions(space.id, { search: '3×4' }).total, 0)
  } finally { cleanup() }
})

test('client-supplied AI grades are ignored; grading happens through trusted host API only', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = store.createQuestion({ spaceId: space.id, content: '请证明勾股定理', type: 'proof' in {} ? 'calculation' : 'essay', answer: { type: 'essay', reference: '略' } })
    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 0, mode: 'smart' }, { questionIds: [q.id] })
    const submitted = store.submitQuiz(space.id, quiz.id, {
      answers: { [q.id]: { text: '我的证明' } },
      aiGrades: { [q.id]: { score: 1, correct: true, feedback: '伪造高分' } },
    })
    assert.equal(submitted.status, 'submitted')
    assert.equal(submitted.report.pendingCount, 1)
    assert.equal(submitted.results[0].gradedBy, 'pending')
    assert.equal(submitted.results[0].score, 0)
    const graded = store.applyAiGrades(space.id, quiz.id, { [q.id]: { score: 0.8, feedback: '思路正确' } })
    assert.equal(graded.status, 'graded')
    assert.equal(graded.results[0].gradedBy, 'ai')
    assert.equal(graded.results[0].score, 0.8)
    assert.equal(graded.score, 0.8)
  } finally { cleanup() }
})

test('URL import blocks localhost/private targets before any fetch', async () => {
  await assert.rejects(() => readUrlText('http://127.0.0.1:9/secret'), /只支持 DeepSeek/)
  await assert.rejects(() => readUrlText('http://localhost:9/secret'), /只支持 DeepSeek/)
  await assert.rejects(() => readUrlText('file:///etc/passwd'), /http/)
})

test('a late submission cannot bypass the deadline by claiming autoSubmit', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = store.createQuestion({ spaceId: space.id, content: '6×7=?', type: 'numeric', answer: { type: 'numeric', value: 42 } })
    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 60, mode: 'basic' })
    const past = new Date(Date.now() - 60_000).toISOString()
    store.db.prepare('UPDATE quizzes SET deadline_at=? WHERE id=?').run(past, quiz.id)
    // Even with autoSubmit:true and the right answer supplied after the deadline, only saved drafts count.
    const submitted = store.submitQuiz(space.id, quiz.id, { answers: { [q.id]: { text: '42' } }, autoSubmit: true })
    assert.equal(submitted.status, 'graded')
    assert.equal(submitted.score, 0)
    assert.equal(submitted.results[0].correct, false)
  } finally { cleanup() }
})

test('draft saves are rejected after the deadline and cannot pollute auto-submit', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    const q = store.createQuestion({ spaceId: space.id, content: '9×9=?', type: 'numeric', answer: { type: 'numeric', value: 81 } })
    const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 60, mode: 'basic' })
    store.db.prepare('UPDATE quizzes SET deadline_at=? WHERE id=?').run(new Date(Date.now() - 60_000).toISOString(), quiz.id)
    const after = store.saveQuizDraft(space.id, quiz.id, { [q.id]: { text: '81' } })
    assert.notEqual(after.status, 'active')
    assert.equal(after.score, 0)
    assert.equal(after.results[0].correct, false)
  } finally { cleanup() }
})

test('session-scoped graph with no matches is empty, not the whole graph', () => {
  const { store, cleanup } = tmpStore()
  try {
    const space = store.ensureDefaultSpace()
    store.createNode({ spaceId: space.id, title: '集合' })
    const graph = store.getGraphPayload(space.id, { sessionId: 'session-with-no-data' })
    assert.equal(graph.nodes.length, 0)
    assert.equal(graph.edges.length, 0)
  } finally { cleanup() }
})

test('undo hard-deletes questions referenced by quizzes but is still blocked by external node references', () => {
  {
    const { store, cleanup } = tmpStore()
    try {
      const space = store.ensureDefaultSpace()
      const preview = store.createImportPreview(space.id, {
        spaceId: space.id, sourceName: '题目.md', sourceKind: 'file', textPreview: '', summary: '', engine: 'local', warnings: [],
        nodes: [], edges: [],
        questions: [{ key: 'q1', spaceId: space.id, content: '8+8=?', type: 'numeric', answer: { type: 'numeric', value: 16 }, selected: true }],
      })
      const commit = store.commitImport(space.id, preview.batchId)
      const qid = commit.created.questions[0]
      const quiz = store.createQuiz(space.id, { count: 1, timeLimitSec: 300, mode: 'basic' }, { questionIds: [qid] })
      store.undoImport(space.id, preview.batchId)
      assert.equal(store.getImportBatch(space.id, preview.batchId).status, 'undone')
      assert.throws(() => store.getQuestion(space.id, qid), error => error.code === 'QUESTION_NOT_FOUND')
      assert.throws(() => store.getQuiz(space.id, quiz.id, { expire: false }), error => error.code === 'QUIZ_NOT_FOUND')
      assert.equal(store.listQuestions(space.id, { limit: 100 }).items.length, 0)
    } finally { cleanup() }
  }
  {
    const { store, cleanup } = tmpStore()
    try {
      const space = store.ensureDefaultSpace()
      const preview = store.createImportPreview(space.id, {
        spaceId: space.id, sourceName: '知识点.md', sourceKind: 'file', textPreview: '', summary: '', engine: 'local', warnings: [],
        nodes: [{ key: 'n1', spaceId: space.id, title: '被引用的新知识点', kind: 'concept', selected: true }], edges: [], questions: [],
      })
      const commit = store.commitImport(space.id, preview.batchId)
      const nid = commit.created.nodes[0]
      store.createQuestion({ spaceId: space.id, content: '旧题链接新知识点', type: 'short', answer: { type: 'short' }, knowledgeNodeIds: [nid] })
      assert.throws(() => store.undoImport(space.id, preview.batchId), /其他题目关联/)
      assert.equal(store.getNode(space.id, nid).title, '被引用的新知识点')
    } finally { cleanup() }
  }
})
