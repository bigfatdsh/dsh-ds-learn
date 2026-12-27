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
