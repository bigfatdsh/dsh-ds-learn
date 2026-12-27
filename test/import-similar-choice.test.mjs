import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-similar-choice-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  const space = store.ensureDefaultSpace()
  return { dir, store, service, space, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

function makePreview(store, space, content) {
  return store.createImportPreview(space.id, {
    spaceId: space.id, sourceName: 'choice.txt', sourceKind: 'file', textPreview: '预览',
    summary: '相似题选项测试', engine: 'ai', warnings: [], nodes: [], edges: [],
    questions: [{
      key: 'q1', spaceId: space.id, content, type: 'numeric',
      answer: { type: 'numeric', value: 2 }, answerText: '2',
      explanation: '1+1=2', subject: '数学', tags: ['数学'], selected: true,
    }],
  })
}

test('imports.commit generateAiSimilar=false stores perQuestion 0 and does not create similar questions', async () => {
  const h = harness()
  try {
    const preview = makePreview(h.store, h.space, '相似题选项测试 不生成：1+1=?')
    const result = await h.service.dispatch('imports.commit', {
      spaceId: h.space.id, batchId: preview.batchId, generateAiSimilar: false,
    })
    assert.equal(result.created.questions.length, 1)
    assert.equal(result.batch.enrichment?.similar?.perQuestion, 0)
    assert.equal(result.batch.enrichment?.similar?.requested, 0)
    assert.equal(result.batch.enrichment?.state, 'done')
    assert.equal(h.store.countSimilarChildren(h.space.id, result.created.questions).get(result.created.questions[0]) ?? 0, 0)
  } finally { h.cleanup() }
})

test('imports.commit defaults generateAiSimilar to true (perQuestion 1) and forwards an explicit false as 0', async () => {
  const h = harness()
  try {
    const seen = []
    h.service.maybeStartImportEnrichment = (_spaceId, batchId, perQuestion) => {
      seen.push(perQuestion)
      return h.store.getImportBatch(h.space.id, batchId)
    }
    const first = makePreview(h.store, h.space, '默认生成相似题：1+1=?')
    await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: first.batchId })
    const second = makePreview(h.store, h.space, '不生成相似题：2+2=?')
    await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId: second.batchId, generateAiSimilar: false })
    assert.deepEqual(seen, [1, 0])
  } finally { h.cleanup() }
})

test('imports.commit rejects a non-boolean generateAiSimilar', async () => {
  const h = harness()
  try {
    const preview = makePreview(h.store, h.space, '非法参数：1+1=?')
    await assert.rejects(
      () => h.service.dispatch('imports.commit', {
        spaceId: h.space.id, batchId: preview.batchId, generateAiSimilar: 'no',
      }),
      error => error.code === 'BAD_REQUEST',
    )
    assert.equal(h.store.getImportBatch(h.space.id, preview.batchId).status, 'preview')
  } finally { h.cleanup() }
})
