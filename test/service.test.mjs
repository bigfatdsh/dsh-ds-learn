import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { APP_VERSION, LearnService } from '../src/host/service.ts'

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-service-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const ctx = { get: () => undefined }
  const service = new LearnService(ctx, store, dir)
  return { service, store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('RPC service flow: bootstrap → create → quiz → report → backup', async () => {
  const { service, dir, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    assert.equal(boot.version, APP_VERSION)
    assert.equal(boot.spaces.length, 1)
    assert.equal(boot.aiAvailable, false)
    const space = boot.spaces[0]
    assert.ok(space.id)
    const created = await service.dispatch('spaces.create', { name: '数学', subjectTags: ['数学'] })
    assert.equal(created.name, '数学')
    const q1 = await service.dispatch('questions.create', { spaceId: created.id, input: { content: '2+2=?', type: 'numeric', answer: { type: 'numeric', value: 4 }, subject: '数学', knowledgeTitles: ['加法'] } })
    const q2 = await service.dispatch('questions.create', { spaceId: created.id, input: { content: '3+3=?', type: 'numeric', answer: { type: 'numeric', value: 6 }, subject: '数学', knowledgeTitles: ['加法'] } })
    assert.equal((await service.dispatch('questions.list', { spaceId: created.id, filters: {} })).total, 2)
    const quiz = await service.dispatch('quizzes.create', { spaceId: created.id, config: { mode: 'basic', subject: '数学', count: 2, timeLimitSec: 600 } })
    assert.equal(quiz.status, 'active')
    assert.equal(quiz.questions.length, 2)
    assert.equal('answer' in quiz.questions[0], false)
    const submitted = await service.dispatch('quizzes.submit', { spaceId: created.id, id: quiz.id, submission: { answers: { [q1.id]: { text: '4' }, [q2.id]: { text: '5' } }, confidence: { [q1.id]: 'sure', [q2.id]: 'sure' } } })
    assert.equal(submitted.status, 'graded')
    assert.equal(submitted.report.correctCount, 1)
    assert.equal(submitted.report.wrongCount, 1)
    assert.ok(submitted.report.masteryDelta.length >= 1)
    const wrong = await service.dispatch('questions.list', { spaceId: created.id, filters: { view: 'wrong' } })
    assert.equal(wrong.total, 1)
    const today = await service.dispatch('today.get', { spaceId: created.id })
    assert.equal(today.stats.questions, 2)
    assert.equal(today.stats.wrong, 1)
    const report = await service.dispatch('report.get', { spaceId: created.id })
    assert.equal(report.totalAttempts, 2)
    const backup = await service.dispatch('backup.export', { spaceId: created.id })
    assert.equal(backup.format, 'ds-learn-backup')
    assert.equal(backup.tables.questions.length, 2)
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const file = await service.dispatch('files.upload', { spaceId: created.id, name: 'answer.png', mime: 'image/png', base64: pngHeader.toString('base64'), kind: 'answer' })
    assert.equal(file.size, 8)
    assert.ok(fs.existsSync(path.join(dir, 'files', file.id + '.png')))
    await assert.rejects(() => service.dispatch('files.upload', { spaceId: created.id, name: 'x.html', mime: 'text/html', base64: Buffer.from('<script>').toString('base64') }), /只支持上传/)
  } finally { cleanup() }
})

test('AI-only import: without the model nothing is semantically parsed and no local fallback runs', async () => {
  const { service, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const space = boot.spaces[0]
    const preview = await service.dispatch('imports.preview', { spaceId: space.id, text: '# 力学\n1. 力等于质量乘什么？\n答案：加速度\n解析：F=ma。\n2. 1+1=?\n答案：2', fileName: '物理.md' })
    assert.equal(preview.engine, 'pending')
    assert.equal(preview.questions.length, 0)
    assert.equal(preview.nodes.length, 0)
    assert.ok(preview.coverage.totalChunks >= 1)
    assert.equal(preview.coverage.analyzedChunks, 0)
    assert.deepEqual(preview.coverage.failedChunks, [0])
    assert.ok(preview.warnings.some(w => /未完成模型分析|没有用本地规则替代|AI 分析未成功/.test(w)))
  } finally { cleanup() }
})

test('RPC import preview → commit → undo with AI analysis (mock model)', async () => {
  const { service, cleanup } = makeService()
  try {
    service.ai = {
      status: async () => ({ available: true }),
      analyzeImport: async (input) => ({
        jobId: 'job-import-test',
        data: {
          summary: '力学基础',
          nodes: [{ key: 'n1', spaceId: input.spaceId, kind: 'concept', title: '牛顿第二定律', summary: 'F=ma', contentMarkdown: 'F=ma', tags: ['力学'], aiGenerated: true, status: 'confirmed', selected: true, confidence: 0.86 }],
          edges: [],
          questions: [{ key: 'qAI1', spaceId: input.spaceId, content: '1+1=?', type: 'numeric', options: [], answer: { type: 'numeric', value: 2 }, answerText: '2', explanation: '加法', difficulty: 1, subject: '数学', tags: [], knowledgeTitles: [], aiGenerated: true, selected: true, source: { kind: 'file', fileName: input.sourceName, note: 'AI 从材料中提取' } }],
        },
      }),
    }
    const boot = await service.dispatch('app.bootstrap', {})
    const space = boot.spaces[0]
    await service.dispatch('tags.select', { tag: '数学' })
    const preview = await service.dispatch('imports.preview', { spaceId: space.id, text: '# 力学\n1. 力等于质量乘什么？\n答案：加速度\n解析：F=ma。\n2. 1+1=?\n答案：2', fileName: '物理.md' })
    assert.equal(preview.engine, 'ai')
    assert.ok(preview.questions.length >= 1)
    assert.ok(preview.nodes.length >= 1)
    assert.equal(preview.documentPlan.title, '物理.md')
    assert.deepEqual(preview.documentPlan.tags, ['数学'])
    assert.ok(preview.documentPlan.chunkCount >= 1)
    assert.equal((await service.dispatch('knowledge.list', { spaceId: space.id })).length, 0)
    const commit = await service.dispatch('imports.commit', { spaceId: space.id, batchId: preview.batchId })
    assert.equal(commit.batch.status, 'committed')
    assert.ok(commit.created.questions.length >= 1)
    assert.equal(commit.created.documents.length, 1)
    assert.equal(commit.batch.counts.documents, 1)
    const docs = await service.dispatch('knowledge.list', { spaceId: space.id })
    assert.equal(docs.length, 1)
    assert.equal(docs[0].importBatchId, preview.batchId)
    assert.deepEqual(docs[0].tags, ['数学'])
    assert.ok(docs[0].chunkCount >= 1)
    const doc = await service.dispatch('knowledge.get', { spaceId: space.id, id: docs[0].id })
    assert.ok(doc.text.includes('1+1'))
    assert.ok(doc.text.includes('力等于质量'))
    assert.equal((await service.dispatch('imports.list', { spaceId: space.id }))[0].status, 'committed')
    assert.ok((await service.dispatch('questions.list', { spaceId: space.id, filters: { search: '1+1' } })).total >= 1)
    await service.dispatch('imports.undo', { spaceId: space.id, batchId: preview.batchId })
    assert.equal((await service.dispatch('imports.list', { spaceId: space.id }))[0].status, 'undone')
    assert.equal((await service.dispatch('knowledge.list', { spaceId: space.id })).length, 0)
    assert.equal((await service.dispatch('questions.list', { spaceId: space.id, filters: { search: '1+1' } })).total, 0)
  } finally { cleanup() }
})

test('errors map to LearnError codes and cross-space isolation', async () => {
  const { service, cleanup } = makeService()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    const a = boot.spaces[0]
    const b = await service.dispatch('spaces.create', { name: '物理', subjectTags: ['物理'] })
    await assert.rejects(() => service.dispatch('quizzes.create', { spaceId: a.id, config: { mode: 'basic', count: 5, timeLimitSec: 0 } }), /不够 5 道|可用题目不足|只有/)
    await assert.rejects(() => service.dispatch('quizzes.create', { spaceId: a.id, config: { mode: 'smart', count: 5, timeLimitSec: 0 } }), /不够 5 道|AI 补题/)
    await assert.rejects(() => service.dispatch('graph.get', { spaceId: 'nope' }), /学习区不存在/)
    const x = await service.dispatch('graph.createNode', { spaceId: a.id, input: { title: '集合', summary: '数学' } })
    await assert.rejects(() => service.dispatch('graph.node', { spaceId: b.id, nodeId: x.id }), /知识点不存在/)
    await assert.rejects(() => service.dispatch('no.such.method', {}), /未知操作/)
  } finally { cleanup() }
})
