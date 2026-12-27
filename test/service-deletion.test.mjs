import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-service-deletion-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* already closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function makeBatch(h, batchId) {
  const preview = h.store.createImportPreview(h.space.id, {
    batchId, sourceName: `${batchId}.txt`, sourceKind: 'text', textPreview: '即将删除的导入',
    summary: '测试批次', engine: 'pending', warnings: [], questions: [], nodes: [], edges: [],
    parsedAt: new Date().toISOString(),
  })
  return { ...preview, id: preview.batchId }
}

function baseImpact(batchId, fileExists = false) {
  return {
    batchId, status: 'preview', sourceName: `${batchId}.txt`,
    counts: { questions: 0, nodes: 0, edges: 0, documents: 0 }, answerRefs: 0, aiJobs: 0,
    fileExists, canDeleteRecord: true, canDeleteContent: true, canUndo: true,
    blockers: [], messages: ['store message'],
  }
}

function baseDeleteResult() {
  return {
    deletedContent: { questions: 1, nodes: 2, edges: 3, documents: 4 },
    clearedAnswerRefs: 5, hiddenAiJobs: 6, warnings: [],
  }
}

test('imports delete/undo/deleteImpact are blocked while a handle exists and impact flags are forced false', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_busy')
    h.store.getImportDeleteImpact = (spaceId, batchId, fileExists) => baseImpact(batchId, fileExists)
    h.service.importJobHandles.set(batch.id, { pauseRequested: false, cancelRequested: false, promise: Promise.resolve() })

    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(impact.canDeleteRecord, false)
    assert.equal(impact.canDeleteContent, false)
    assert.equal(impact.canUndo, false)
    assert.ok(impact.messages.some(message => /任务仍在运行\/暂停中，请先取消并等待收尾/.test(message)))
    await assert.rejects(
      () => h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id }),
      (error) => error.code === 'IMPORT_BUSY' && /任务仍在运行，请先取消并等待收尾/.test(error.message),
    )
    await assert.rejects(
      () => h.service.dispatch('imports.undo', { spaceId: h.space.id, batchId: batch.id }),
      (error) => error.code === 'IMPORT_BUSY' && /任务仍在运行，请先取消并等待收尾/.test(error.message),
    )
    assert.equal(h.store.getImportBatch(h.space.id, batch.id).id, batch.id)

    h.service.importJobHandles.delete(batch.id)
    h.store.updateImportJob(h.space.id, batch.id, { status: 'paused', stage: 'paused', paused: true })
    const pausedImpact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(pausedImpact.canDeleteRecord, false)
    assert.equal(pausedImpact.canDeleteContent, false)
    assert.equal(pausedImpact.canUndo, false)
    await assert.rejects(
      () => h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id }),
      (error) => error.code === 'IMPORT_BUSY' && /任务仍在运行\/暂停中，请先取消并等待收尾/.test(error.message),
    )
  } finally {
    h.cleanup()
  }
})

test('imports.delete calls store before removing only dataDir/imports/<batchId> and preserves adjacent and external files', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_files')
    const target = path.join(h.dir, 'imports', batch.id)
    const adjacent = path.join(h.dir, 'imports', 'imp_keep_adjacent')
    const dataFile = path.join(h.dir, 'files', 'keep.bin')
    fs.mkdirSync(path.join(target, 'pages'), { recursive: true })
    fs.writeFileSync(path.join(target, 'original.txt'), 'remove me')
    fs.writeFileSync(path.join(target, 'pages', 'page-0001.png'), 'page')
    fs.mkdirSync(adjacent, { recursive: true })
    fs.writeFileSync(path.join(adjacent, 'keep.txt'), 'adjacent')
    fs.mkdirSync(path.dirname(dataFile), { recursive: true })
    fs.writeFileSync(dataFile, 'files dir must stay')

    let captured
    h.store.deleteImportRecord = (spaceId, batchId, removeContent) => {
      captured = { spaceId, batchId, removeContent }
      assert.equal(fs.existsSync(target), true, 'store delete runs before filesystem cleanup')
      return { ...baseDeleteResult(), warnings: ['store warning'] }
    }
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id, removeContent: false })
    assert.deepEqual(captured, { spaceId: h.space.id, batchId: batch.id, removeContent: false })
    assert.equal(result.ok, true)
    assert.equal(result.batchId, batch.id)
    assert.deepEqual(result.deletedContent, baseDeleteResult().deletedContent)
    assert.equal(result.clearedAnswerRefs, 5)
    assert.equal(result.hiddenAiJobs, 6)
    assert.equal(result.filesRemoved, true)
    assert.deepEqual(result.warnings, ['store warning'])
    assert.equal(fs.existsSync(target), false)
    assert.equal(fs.readFileSync(path.join(adjacent, 'keep.txt'), 'utf8'), 'adjacent')
    assert.equal(fs.readFileSync(dataFile, 'utf8'), 'files dir must stay')
  } finally {
    h.cleanup()
  }
})

test('deleting a batch whose import directory is a symlink does not follow it and merges a cleanup warning', async (t) => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_symlink')
    const external = path.join(h.dir, 'external-keep')
    const target = path.join(h.dir, 'imports', batch.id)
    fs.mkdirSync(external, { recursive: true })
    fs.writeFileSync(path.join(external, 'keep.txt'), 'outside import root')
    fs.mkdirSync(path.join(h.dir, 'imports'), { recursive: true })
    try { fs.symlinkSync(external, target, 'dir') } catch (error) {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') { t.skip('symlink creation not permitted'); return }
      throw error
    }
    let observedFileExists
    h.store.getImportDeleteImpact = (_spaceId, batchId, fileExists) => {
      observedFileExists = fileExists
      return baseImpact(batchId, fileExists)
    }
    h.store.deleteImportRecord = () => ({
      ...baseDeleteResult(), warnings: ['store warning'],
    })

    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(observedFileExists, false)
    assert.equal(impact.fileExists, false)
    assert.ok(impact.messages.some(message => /符号链接，已跳过清理/.test(message)))
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id, removeContent: true })
    assert.equal(result.ok, true)
    assert.equal(result.filesRemoved, false)
    assert.ok(result.warnings.includes('store warning'))
    assert.ok(result.warnings.some(message => /符号链接，已跳过清理/.test(message)))
    assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'outside import root')
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true)
    assert.ok(h.store.listAudit(h.space.id, 10).some(entry => entry.kind === 'import.file_cleanup'))
  } finally {
    h.cleanup()
  }
})

test('deletion and impact report a safe existing import directory and pass removeContent through', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_flag')
    const target = path.join(h.dir, 'imports', batch.id)
    fs.mkdirSync(target, { recursive: true })
    let observedFileExists
    h.store.getImportDeleteImpact = (_spaceId, batchId, fileExists) => {
      observedFileExists = fileExists
      return baseImpact(batchId, fileExists)
    }
    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(observedFileExists, true)
    assert.equal(impact.fileExists, true)
    let removeContent
    h.store.deleteImportRecord = (_spaceId, _batchId, value) => {
      removeContent = value
      return baseDeleteResult()
    }
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id, removeContent: true })
    assert.equal(removeContent, true)
    assert.equal(result.filesRemoved, true)
    assert.deepEqual(result.warnings, [])
    assert.equal(fs.existsSync(target), false)
  } finally {
    h.cleanup()
  }
})

test('question, knowledge and graph deletion RPCs dispatch to the new store APIs and preserve result fields', async () => {
  const h = makeHarness()
  try {
    const calls = []
    const undoBatch = makeBatch(h, 'imp_delete_undo_dispatch')
    h.store.getQuestionDeleteImpact = (spaceId, id) => {
      calls.push(['questionImpact', spaceId, id])
      return { questionId: id, attempts: 1, quizItems: 2, childQuestions: 0, nodeLinks: 3, canDelete: true, blockers: [] }
    }
    h.store.deleteQuestion = (spaceId, id) => {
      calls.push(['questionDelete', spaceId, id])
      return { ok: true, questionId: id, detachedChildren: 2 }
    }
    h.store.getKnowledgeDocDeleteImpact = (spaceId, id) => {
      calls.push(['knowledgeImpact', spaceId, id])
      return { docId: id, title: 'doc', chunks: 2, answerRefs: 1, canDelete: true, messages: [] }
    }
    h.store.deleteKnowledgeDoc = (spaceId, id) => {
      calls.push(['knowledgeDelete', spaceId, id])
      return { ok: true, clearedAnswerRefs: 1, deletedChunks: 2 }
    }
    h.store.getNodeDeleteImpact = (spaceId, id) => {
      calls.push(['nodeImpact', spaceId, id])
      return { nodeId: id, title: 'node', questionLinks: 1, edges: 2, children: 0, quizRefs: 0, messages: [] }
    }
    h.store.deleteNode = (spaceId, id) => {
      calls.push(['nodeDelete', spaceId, id])
      return { ok: true, detachedQuestions: 1 }
    }
    h.store.getEdgeDeleteImpact = (spaceId, id) => {
      calls.push(['edgeImpact', spaceId, id])
      return { edgeId: id, fromTitle: 'A', toTitle: 'B', relation: 'related' }
    }
    h.store.deleteEdge = (spaceId, id) => {
      calls.push(['edgeDelete', spaceId, id])
      return { ok: true, detached: 1 }
    }
    h.store.undoImport = (spaceId, id) => { calls.push(['undo', spaceId, id]) }

    assert.equal((await h.service.dispatch('questions.deleteImpact', { spaceId: h.space.id, id: 'q1' })).quizItems, 2)
    assert.deepEqual(await h.service.dispatch('questions.delete', { spaceId: h.space.id, id: 'q1' }), { ok: true, questionId: 'q1', detachedChildren: 2 })
    assert.equal((await h.service.dispatch('knowledge.deleteImpact', { spaceId: h.space.id, id: 'd1' })).chunks, 2)
    assert.deepEqual(await h.service.dispatch('knowledge.delete', { spaceId: h.space.id, id: 'd1' }), { ok: true, clearedAnswerRefs: 1, deletedChunks: 2 })
    assert.equal((await h.service.dispatch('graph.deleteNodeImpact', { spaceId: h.space.id, nodeId: 'n1' })).title, 'node')
    const nodeDeleted = await h.service.dispatch('graph.deleteNode', { spaceId: h.space.id, nodeId: 'n1' })
    assert.equal(nodeDeleted.ok, true)
    assert.equal(nodeDeleted.detachedQuestions, 1)
    assert.equal((await h.service.dispatch('graph.deleteEdgeImpact', { spaceId: h.space.id, edgeId: 'e1' })).relation, 'related')
    const edgeDeleted = await h.service.dispatch('graph.deleteEdge', { spaceId: h.space.id, edgeId: 'e1' })
    assert.equal(edgeDeleted.ok, true)
    assert.equal(edgeDeleted.detached, 1)
    assert.deepEqual(await h.service.dispatch('imports.undo', { spaceId: h.space.id, batchId: undoBatch.id }), { ok: true })
    assert.ok(calls.some(call => call[0] === 'undo'))
    assert.equal(calls.filter(call => call[0] === 'questionImpact')[0][2], 'q1')
    assert.equal(calls.filter(call => call[0] === 'knowledgeDelete')[0][2], 'd1')
    assert.equal(calls.filter(call => call[0] === 'nodeDelete')[0][2], 'n1')
    assert.equal(calls.filter(call => call[0] === 'edgeDelete')[0][2], 'e1')
  } finally {
    h.cleanup()
  }
})

test('imports.job and imports.listPage preserve liveCounts supplied by the store', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_live_counts')
    const live = { questions: 9, nodes: 8, edges: 7, documents: 6 }
    const getBatch = h.store.getImportBatch.bind(h.store)
    h.store.getImportBatch = (spaceId, id) => ({ ...getBatch(spaceId, id), liveCounts: { ...live } })
    const state = await h.service.dispatch('imports.job', { spaceId: h.space.id, jobId: batch.id })
    assert.deepEqual(state.job.liveCounts, live)

    const listPage = h.store.listImportBatchesPage.bind(h.store)
    h.store.listImportBatchesPage = (spaceId, options) => {
      const page = listPage(spaceId, options)
      return { ...page, items: page.items.map(item => ({ ...item, liveCounts: { ...live } })) }
    }
    const page = await h.service.dispatch('imports.listPage', { spaceId: h.space.id, limit: 10 })
    assert.equal(page.items.length, 1)
    assert.deepEqual(page.items[0].liveCounts, live)
  } finally {
    h.cleanup()
  }
})

test('missing import directory is idempotent: filesRemoved false and no extra warning', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_missing_dir')
    h.store.getImportDeleteImpact = (_spaceId, batchId, fileExists) => baseImpact(batchId, fileExists)
    h.store.deleteImportRecord = () => baseDeleteResult()
    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(impact.fileExists, false)
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(result.filesRemoved, false)
    assert.deepEqual(result.warnings, [])
    assert.equal(fs.existsSync(path.join(h.dir, 'imports', batch.id)), false)
  } finally {
    h.cleanup()
  }
})

test('a regular file at the batch import path is not removed and yields a non-directory warning', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_regular_file')
    const target = path.join(h.dir, 'imports', batch.id)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'must not be treated as import directory')
    let observedFileExists
    h.store.getImportDeleteImpact = (_spaceId, batchId, fileExists) => {
      observedFileExists = fileExists
      return baseImpact(batchId, fileExists)
    }
    h.store.deleteImportRecord = () => baseDeleteResult()
    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(observedFileExists, false)
    assert.equal(impact.fileExists, false)
    assert.ok(impact.messages.some(message => /不是目录，已跳过清理/.test(message)))
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(result.filesRemoved, false)
    assert.ok(result.warnings.some(message => /不是目录，已跳过清理/.test(message)))
    assert.equal(fs.readFileSync(target, 'utf8'), 'must not be treated as import directory')
    assert.ok(h.store.listAudit(h.space.id, 10).some(entry => entry.kind === 'import.file_cleanup'))
  } finally {
    h.cleanup()
  }
})

test('imports.delete removes a real stored batch and its temp import directory end-to-end', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_delete_real_store')
    const target = path.join(h.dir, 'imports', batch.id)
    fs.mkdirSync(path.join(target, 'pages'), { recursive: true })
    fs.writeFileSync(path.join(target, 'original.txt'), 'real delete')
    fs.writeFileSync(path.join(target, 'pages', 'page-0001.png'), 'page')
    const impact = await h.service.dispatch('imports.deleteImpact', { spaceId: h.space.id, batchId: batch.id })
    assert.equal(impact.fileExists, true)
    assert.equal(impact.batchId, batch.id)
    const result = await h.service.dispatch('imports.delete', { spaceId: h.space.id, batchId: batch.id, removeContent: false })
    assert.equal(result.ok, true)
    assert.equal(result.batchId, batch.id)
    assert.equal(result.filesRemoved, true)
    assert.deepEqual(result.warnings, [])
    assert.equal(fs.existsSync(target), false)
    assert.throws(
      () => h.store.getImportBatch(h.space.id, batch.id),
      (error) => error.code === 'IMPORT_NOT_FOUND',
    )
  } finally {
    h.cleanup()
  }
})

test('cross-space imports.delete/undo return IMPORT_NOT_FOUND before handle busy checks and delete nothing', async () => {
  const h = makeHarness()
  try {
    const batch = makeBatch(h, 'imp_cross_space_active')
    h.store.updateImportJob(h.space.id, batch.id, { status: 'analyzing', stage: 'analyzing', paused: false })
    const target = path.join(h.dir, 'imports', batch.id)
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'keep.txt'), 'must remain')
    const other = h.store.createSpace({ name: '另一个学习空间', subjectTags: [], description: '', color: '#123456' })
    h.service.importJobHandles.set(batch.id, { pauseRequested: false, cancelRequested: false, promise: Promise.resolve() })

    for (const action of ['delete', 'undo']) {
      await assert.rejects(
        () => h.service.dispatch(`imports.${action}`, { spaceId: other.id, batchId: batch.id, removeContent: true }),
        (error) => error.code === 'IMPORT_NOT_FOUND',
      )
    }
    await assert.rejects(
      () => h.service.dispatch('imports.deleteImpact', { spaceId: other.id, batchId: batch.id }),
      (error) => error.code === 'IMPORT_NOT_FOUND',
    )
    assert.equal(h.store.getImportBatch(h.space.id, batch.id).status, 'analyzing')
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'must remain')
  } finally {
    h.service.importJobHandles.delete('imp_cross_space_active')
    h.cleanup()
  }
})
