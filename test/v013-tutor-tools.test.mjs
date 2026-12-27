import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { LearnStore } from '../src/host/store.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const toolsSource = path.join(here, '..', 'src', 'host', 'tools.ts')
let toolsModulePromise

async function loadToolsModule() {
  if (!toolsModulePromise) {
    toolsModulePromise = (async () => {
      const result = await build({
        entryPoints: [toolsSource], bundle: true, format: 'esm', platform: 'node', target: 'node20',
        write: false, logLevel: 'silent',
        plugins: [{
          name: 'stub-dsh-tools',
          setup(buildApi) {
            buildApi.onResolve({ filter: /^@deepseek-ai\/dsh-tools$/ }, () => ({ path: 'dsh-tools', namespace: 'stub' }))
            buildApi.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents: 'export const defineTool = (definition) => definition', loader: 'js',
            }))
          },
        }],
      })
      if (result.errors.length > 0) throw new Error(result.errors.map(error => error.text).join('\n'))
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
    })()
  }
  return toolsModulePromise
}

function makeExec(sessionId = 'sess-tools', cwd) {
  return {
    agent: { session: { id: sessionId, header: { cwd } } },
    signal: { throwIfAborted() {} },
  }
}

async function makeHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-tools-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = options.defaultSpace === false ? null : store.ensureDefaultSpace()
  const service = { store }
  const tools = new Map()
  const harness = { dir, store, space, tools, service, registry: undefined, exec: makeExec }
  harness.ctx = {
    get(name) {
      if (name === 'dsLearn') return service
      if (name === 'workspaceRegistry') return harness.registry
      return undefined
    },
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }
  const mod = await loadToolsModule()
  mod.apply(harness.ctx)
  harness.cleanup = () => {
    try { store.close() } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
  harness.run = (name, args = {}, exec = makeExec('sess-tools')) => {
    const tool = tools.get(name)
    assert.ok(tool, `tool ${name} should be registered`)
    return tool.execute(args, exec)
  }
  return harness
}

function createQuestion(h, overrides = {}) {
  return h.store.createQuestion({
    spaceId: h.space.id,
    content: overrides.content ?? `题目 ${Math.random()}`,
    type: 'single',
    options: [
      { key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' },
      { key: 'C', text: '选项 C' }, { key: 'D', text: '选项 D' },
    ],
    answer: { type: 'single', choice: 'B' },
    answerText: 'B',
    difficulty: 3,
    ...overrides,
  })
}

function attemptCount(h) {
  return Number(h.store.db.prepare('SELECT COUNT(*) AS n FROM attempts').get().n)
}

function questionCount(h, spaceId = h.space.id) {
  return h.store.listQuestions(spaceId, { limit: 100000 }).total
}

test('learn_* tools register with updated search and tag parameters', async () => {
  const h = await makeHarness()
  try {
    assert.deepEqual([...h.tools.keys()].sort(), [
      'learn_add_knowledge', 'learn_add_question', 'learn_link_knowledge', 'learn_record_answer',
      'learn_search_bank', 'learn_search_knowledge', 'learn_study_overview',
    ])
    const search = h.tools.get('learn_search_bank')
    assert.ok(search.parameters.tag)
    assert.ok(search.parameters.needsReviewOnly)
    assert.ok(search.parameters.origin)
    assert.ok(h.tools.get('learn_study_overview').parameters.tag)
    assert.equal(typeof search.execute, 'function')
  } finally { h.cleanup() }
})

test('learn_record_answer rejects missing/conflict/non-auto questions without writing pending attempts', async () => {
  const h = await makeHarness()
  try {
    const auto = createQuestion(h, { content: '自动判分题' })
    const conflict = createQuestion(h, {
      content: '冲突题', type: 'single', answer: { type: 'single' }, answerText: '',
      status: 'needs_review', answerSource: 'ai_conflict', answerStatus: 'conflict',
    })
    const missing = createQuestion(h, {
      content: '缺答案题', type: 'fill', answer: { type: 'fill', accepted: [] }, answerText: '',
      status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review',
    })
    const subjective = createQuestion(h, {
      content: '主观题', type: 'calculation', answer: { type: 'calculation', reference: '参考过程' }, answerText: '参考过程',
    })
    for (const question of [conflict, missing, subjective]) {
      await assert.rejects(
        () => h.run('learn_record_answer', { questionId: question.id, answer: 'B' }),
        error => error?.code === 'QUESTION_NOT_AUTO_GRADABLE',
      )
    }
    assert.equal(attemptCount(h), 0)
    for (const question of [conflict, missing, subjective]) {
      assert.equal(h.store.getQuestion(h.space.id, question.id).stats.attempts, 0)
    }

    const correct = await h.run('learn_record_answer', { questionId: auto.id, answer: ' b ' })
    assert.equal(correct.ok, true)
    assert.equal(correct.correct, true)
    assert.equal(correct.gradedBy, 'code')
    assert.equal(correct.score, 1)

    const wrong = await h.run('learn_record_answer', { questionId: auto.id, answer: 'A' })
    assert.equal(wrong.ok, true)
    assert.equal(wrong.correct, false)
    assert.equal(wrong.wrong, true)
    const stats = h.store.getQuestion(h.space.id, auto.id).stats
    assert.equal(stats.attempts, 2)
    assert.equal(stats.correct, 1)
    assert.equal(stats.wrong.unresolved, true)

    h.store.archiveQuestion(h.space.id, auto.id)
    await assert.rejects(
      () => h.run('learn_record_answer', { questionId: auto.id, answer: 'B' }),
      error => error?.code === 'QUESTION_ARCHIVED',
    )
    assert.equal(attemptCount(h), 2)
  } finally { h.cleanup() }
})

test('choice answers are strict: no first-letter guessing, canonical forms still work', async () => {
  const h = await makeHarness()
  try {
    const single = createQuestion(h, { content: '单选严格解析' })
    for (const bad of ['我觉得A项错误，应选B', '选B', 'AB', 'B、', '']) {
      await assert.rejects(
        () => h.run('learn_record_answer', { questionId: single.id, answer: bad }),
        error => error?.code === 'BAD_ANSWER',
        `expected BAD_ANSWER for ${JSON.stringify(bad)}`,
      )
    }
    assert.equal(attemptCount(h), 0)
    for (const good of [' b ', 'B。', 'Ｂ']) {
      const result = await h.run('learn_record_answer', { questionId: single.id, answer: good })
      assert.equal(result.correct, true, `expected ${JSON.stringify(good)} to be accepted`)
    }

    const multiple = createQuestion(h, {
      content: '多选严格解析', type: 'multiple', answer: { type: 'multiple', choice: ['A', 'C'] }, answerText: 'A,C',
    })
    for (const bad of ['A和C', 'A,,C', 'A,A', 'A,Z', 'A项、C项']) {
      await assert.rejects(
        () => h.run('learn_record_answer', { questionId: multiple.id, answer: bad }),
        error => error?.code === 'BAD_ANSWER',
        `expected BAD_ANSWER for ${JSON.stringify(bad)}`,
      )
    }
    for (const good of ['A,C', 'AC', 'a, c', 'C,A', 'A C']) {
      const result = await h.run('learn_record_answer', { questionId: multiple.id, answer: good })
      assert.equal(result.correct, true, `expected ${JSON.stringify(good)} to be accepted`)
    }
    assert.equal(attemptCount(h), 8)

    const numeric = createQuestion(h, {
      content: '数值严格解析', type: 'numeric', options: [], answer: { type: 'numeric', value: 12 }, answerText: '12',
    })
    await assert.rejects(
      () => h.run('learn_record_answer', { questionId: numeric.id, answer: 'abc' }),
      error => error?.code === 'BAD_ANSWER',
    )
    assert.equal(attemptCount(h), 8)
    const numericOk = await h.run('learn_record_answer', { questionId: numeric.id, answer: '1,2' })
    assert.equal(numericOk.correct, true)
    assert.equal(attemptCount(h), 9)
  } finally { h.cleanup() }
})

test('learn_search_bank returns options, review fields, draft summary, AI parent and knowledge links', async () => {
  const h = await makeHarness()
  try {
    const node = h.store.createNode({ spaceId: h.space.id, kind: 'concept', title: 'KP-SEARCH' })
    const base = createQuestion(h, { content: 'BASE-SEARCH 原题' })
    const variant = createQuestion(h, {
      content: 'VARIANT-SEARCH 变式', aiGenerated: true, answerSource: 'ai_generated',
      parentQuestionId: base.id, knowledgeNodeIds: [node.id],
    })
    const draft = {
      first: { answer: { type: 'single', choice: 'B' }, answerText: 'B', confidence: 0.91, reasoning: '甲'.repeat(500) },
      second: { answer: { type: 'single', choice: 'C' }, answerText: 'C', confidence: 0.72, reasoning: '乙'.repeat(500) },
    }
    const conflict = createQuestion(h, {
      content: 'CONFLICT-SEARCH 冲突题', type: 'single', answer: { type: 'single' }, answerText: '',
      status: 'needs_review', answerSource: 'ai_conflict', answerStatus: 'conflict',
      answerDraft: JSON.stringify(draft), answerEvidence: '证据'.repeat(400),
    })

    const conflictResult = await h.run('learn_search_bank', { query: 'CONFLICT-SEARCH', needsReviewOnly: true })
    assert.equal(conflictResult.total, 1)
    const conflictItem = conflictResult.items[0]
    assert.equal(conflictItem.id, conflict.id)
    assert.equal(conflictItem.status, 'needs_review')
    assert.equal(conflictItem.answerSource, 'ai_conflict')
    assert.equal(conflictItem.answerStatus, 'conflict')
    assert.equal(conflictItem.options.length, 4)
    assert.deepEqual(conflictItem.options[0], { key: 'A', text: '选项 A' })
    assert.equal(conflictItem.answerDraft.first.answerText, 'B')
    assert.equal(conflictItem.answerDraft.second.answerText, 'C')
    assert.ok(conflictItem.answerDraft.first.reasoning.length <= 180)
    assert.ok(conflictItem.answerEvidence.length <= 300)
    assert.equal(conflictItem.answerDraft.first.confidence, 0.91)

    const aiResult = await h.run('learn_search_bank', { query: 'VARIANT-SEARCH', origin: 'ai' })
    assert.equal(aiResult.total, 1)
    const variantItem = aiResult.items[0]
    assert.equal(variantItem.id, variant.id)
    assert.equal(variantItem.status, 'active')
    assert.equal(variantItem.answerSource, 'ai_generated')
    assert.equal(variantItem.parentQuestionId, base.id)
    assert.deepEqual(variantItem.knowledgeNodeIds, [node.id])
    assert.equal(variantItem.answerDraft, null)
    assert.equal(variantItem.autoGradable, true)
    assert.equal(variantItem.aiGenerated, true)
  } finally { h.cleanup() }
})

test('learn_search_bank and learn_study_overview prefer session tags, then explicit tags, then activeTag', async () => {
  const h = await makeHarness()
  try {
    createQuestion(h, { content: 'TAGSCOPE-HIGH', tags: ['高数'] })
    createQuestion(h, { content: 'TAGSCOPE-MATH-1', tags: ['数学'] })
    createQuestion(h, { content: 'TAGSCOPE-MATH-2', tags: ['数学'] })
    h.store.tagSession(h.space.id, 'sess-high', ['高数'], '高数课')
    h.store.setActiveTag('数学')
    const highExec = makeExec('sess-high')

    const bySession = await h.run('learn_search_bank', { query: 'TAGSCOPE' }, highExec)
    assert.equal(bySession.tagScopeSource, 'session')
    assert.deepEqual(bySession.tagScope, ['高数'])
    assert.equal(bySession.total, 1)
    assert.match(bySession.items[0].content, /TAGSCOPE-HIGH/)

    const sessionWins = await h.run('learn_search_bank', { query: 'TAGSCOPE', tag: ['数学'] }, highExec)
    assert.deepEqual(sessionWins.tagScope, ['高数'])
    assert.equal(sessionWins.total, 1)

    const overview = await h.run('learn_study_overview', { tag: ['数学'] }, highExec)
    assert.deepEqual(overview.tagScope, ['高数'])
    assert.equal(overview.tagScopeSource, 'session')
    assert.equal(overview.stats.questions, 1)

    const noSessionExplicit = await h.run('learn_search_bank', { query: 'TAGSCOPE', tag: ['数学'] }, makeExec('sess-none'))
    assert.equal(noSessionExplicit.tagScopeSource, 'explicit')
    assert.equal(noSessionExplicit.total, 2)
    const noSessionActive = await h.run('learn_search_bank', { query: 'TAGSCOPE' }, makeExec('sess-none'))
    assert.equal(noSessionActive.tagScopeSource, 'active')
    assert.equal(noSessionActive.total, 2)
    assert.equal(h.store.getActiveTag(), '数学')

    createQuestion(h, { content: 'TAGSCOPE-PHYS', tags: ['物理'] })
    h.store.tagSession(h.space.id, 'sess-both', ['高数', '物理'], '多标签')
    const both = await h.run('learn_search_bank', { query: 'TAGSCOPE' }, makeExec('sess-both'))
    assert.deepEqual(both.tagScope, ['高数', '物理'])
    assert.equal(both.total, 2)

    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: 'KN-HIGH', kind: 'text', tags: ['高数'], text: 'TAGDOC unique token' })
    h.store.createKnowledgeDoc({ spaceId: h.space.id, title: 'KN-MATH', kind: 'text', tags: ['数学'], text: 'TAGDOC unique token' })
    const knowledge = await h.run('learn_search_knowledge', { query: 'TAGDOC', tag: ['数学'] }, highExec)
    assert.deepEqual(knowledge.tagScope, ['高数'])
    assert.equal(knowledge.hitCount, 1)
    assert.equal(knowledge.hits[0].title, 'KN-HIGH')
  } finally { h.cleanup() }
})

test('learn_search_knowledge exposes indexOnly/inputMode and keeps non-full-text meaning for legacy page chunks', async () => {
  const h = await makeHarness()
  try {
    const legacyPage = h.store.createKnowledgeDoc({
      spaceId: h.space.id, title: '旧页面索引资料', kind: 'text', tags: ['索引'],
      text: 'LEGACYIDXTOKEN 第一题索引；第二题索引。', source: { inputMode: 'pages' },
    })
    const chunks = h.store.db.prepare('SELECT id, text FROM knowledge_chunks WHERE doc_id=?').all(legacyPage.id)
    assert.ok(chunks.length > 0)
    for (const chunk of chunks) {
      h.store.db.prepare('UPDATE knowledge_chunks SET text=? WHERE id=?')
        .run(String(chunk.text).replace(/^【题目索引｜非全文】\n?/, ''), chunk.id)
    }
    h.store.createKnowledgeDoc({
      spaceId: h.space.id, title: '全文资料', kind: 'text', tags: ['索引'],
      text: 'LEGACYIDXTOKEN 这是一份完整资料正文。',
    })

    const result = await h.run('learn_search_knowledge', { query: 'LEGACYIDXTOKEN' }, makeExec(''))
    assert.equal(result.hitCount, 2)
    const pageHit = result.hits.find(hit => hit.title === '旧页面索引资料')
    const textHit = result.hits.find(hit => hit.title === '全文资料')
    assert.equal(pageHit.indexOnly, true)
    assert.equal(pageHit.inputMode, 'pages')
    assert.doesNotMatch(pageHit.text, /^【题目索引｜非全文】/)
    assert.equal(textHit.indexOnly, false)
    assert.equal(textHit.inputMode, null)
    assert.match(result.note, /非全文/)
    assert.match(result.note, /indexOnly=true/)

    h.store.createKnowledgeDoc({
      spaceId: h.space.id, title: '新页面索引资料', kind: 'text', tags: ['索引'],
      text: 'NEWPAGEIDXTOKEN 新页面索引入口。', source: { inputMode: 'pages' },
    })
    const newPage = await h.run('learn_search_knowledge', { query: 'NEWPAGEIDXTOKEN' }, makeExec(''))
    assert.equal(newPage.hitCount, 1)
    assert.equal(newPage.hits[0].indexOnly, true)
    assert.equal(newPage.hits[0].inputMode, 'pages')
    assert.match(newPage.hits[0].text, /^【题目索引｜非全文】/)
  } finally { h.cleanup() }
})

test('learn_add_question validates numeric answers and parents, and writes answerSource provenance', async () => {
  const h = await makeHarness()
  try {
    const before = questionCount(h)
    await assert.rejects(
      () => h.run('learn_add_question', { content: '非法数值题', type: 'numeric', answer: 'abc' }),
      error => error?.code === 'BAD_ANSWER',
    )
    assert.equal(questionCount(h), before)
    await assert.rejects(
      () => h.run('learn_add_question', { content: '非法选项题', type: 'single', options: ['A. 1', 'B. 2'], answer: '选B' }),
      error => error?.code === 'BAD_ANSWER',
    )
    await assert.rejects(
      () => h.run('learn_add_question', { content: '重复选项题', type: 'single', options: ['A. 1', 'A. 2'], answer: 'A' }),
      error => error?.code === 'BAD_REQUEST',
    )
    await assert.rejects(
      () => h.run('learn_add_question', { content: '孤儿父题', type: 'single', options: ['A. 1', 'B. 2'], answer: 'B', parentQuestionId: 'q_missing' }),
      error => error?.code === 'BAD_REQUEST',
    )
    assert.equal(questionCount(h), before)

    const parent = createQuestion(h, { content: '有效原题' })
    const variant = await h.run('learn_add_question', {
      content: '有效 AI 变式', type: 'single', options: ['A. 1', 'B. 2'], answer: 'B',
      aiGenerated: true, parentQuestionId: parent.id, knowledge: ['KP-ADDQ'],
    })
    assert.equal(variant.ok, true)
    assert.equal(variant.answerSource, 'ai_generated')
    assert.equal(variant.parentQuestionId, parent.id)
    const storedVariant = h.store.getQuestion(h.space.id, variant.questionId)
    assert.equal(storedVariant.answerSource, 'ai_generated')
    assert.equal(storedVariant.parentQuestionId, parent.id)
    assert.equal(storedVariant.autoGradable, true)
    assert.equal(storedVariant.source.kind, 'ai')

    const manual = await h.run('learn_add_question', {
      content: '有效手动题', type: 'numeric', answer: '12',
    })
    assert.equal(manual.answerSource, 'manual')
    assert.equal(h.store.getQuestion(h.space.id, manual.questionId).answerSource, 'manual')
    assert.equal(h.store.getQuestion(h.space.id, manual.questionId).autoGradable, true)

    const archivedParent = createQuestion(h, { content: '归档原题' })
    h.store.archiveQuestion(h.space.id, archivedParent.id)
    await assert.rejects(
      () => h.run('learn_add_question', {
        content: '挂到归档题', type: 'single', options: ['A. 1', 'B. 2'], answer: 'B', parentQuestionId: archivedParent.id,
      }),
      error => error?.code === 'BAD_REQUEST',
    )

    const other = h.store.createSpace({ name: '其他区' })
    const otherParent = h.store.createQuestion({
      spaceId: other.id, content: '跨区原题', type: 'single', options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
      answer: { type: 'single', choice: 'B' }, answerText: 'B',
    })
    h.store.updateSettings({ activeSpaceId: h.space.id })
    await assert.rejects(
      () => h.run('learn_add_question', {
        content: '跨区父题', type: 'single', options: ['A. 1', 'B. 2'], answer: 'B', parentQuestionId: otherParent.id,
      }),
      error => error?.code === 'BAD_REQUEST',
    )
  } finally { h.cleanup() }
})

test('learn_add_knowledge updates provided fields, preserves omitted fields, and reports no-op explicitly', async () => {
  const h = await makeHarness()
  try {
    const noSession = makeExec('')
    const parent = await h.run('learn_add_knowledge', { title: '更新测试父级', kind: 'concept', summary: '父级' }, noSession)
    const created = await h.run('learn_add_knowledge', {
      title: '更新测试子级', kind: 'concept', summary: '旧摘要', content: '旧正文', tags: ['a'],
    }, noSession)
    assert.equal(created.created, true)
    assert.equal(created.updated, false)
    const updated = await h.run('learn_add_knowledge', {
      title: '更新测试子级', kind: 'concept', summary: '新摘要', content: '新正文',
      parent: '更新测试父级', tags: ['b'],
    }, makeExec('sess-kp'))
    assert.equal(updated.created, false)
    assert.equal(updated.updated, true)
    assert.equal(updated.nodeId, created.nodeId)
    let node = h.store.getNode(h.space.id, created.nodeId)
    assert.equal(node.summary, '新摘要')
    assert.equal(node.contentMarkdown, '新正文')
    assert.equal(node.parentId, parent.nodeId)
    assert.deepEqual(node.tags, ['a', 'b'])
    assert.deepEqual(node.sessionIds, ['sess-kp'])

    const noop = await h.run('learn_add_knowledge', {
      title: '更新测试子级', kind: 'concept', summary: '新摘要', content: '新正文',
      parent: '更新测试父级', tags: ['b'],
    }, makeExec('sess-kp'))
    assert.equal(noop.updated, false)
    assert.match(noop.reason, /未修改/)

    const partial = await h.run('learn_add_knowledge', {
      title: '更新测试子级', kind: 'concept', summary: '仅改摘要',
    }, makeExec('sess-kp'))
    assert.equal(partial.updated, true)
    node = h.store.getNode(h.space.id, created.nodeId)
    assert.equal(node.summary, '仅改摘要')
    assert.equal(node.contentMarkdown, '新正文')
    assert.equal(node.parentId, parent.nodeId)
    assert.deepEqual(node.tags, ['a', 'b'])

    await assert.rejects(
      () => h.run('learn_add_knowledge', { title: '更新测试子级', kind: 'concept', parent: '更新测试子级' }),
      error => error?.code === 'INVALID_PARENT',
    )
  } finally { h.cleanup() }
})

test('space isolation rejects cross-workspace reads and writes, with active-space fallback', async () => {
  const h = await makeHarness({ defaultSpace: false })
  try {
    const a = h.store.createSpace({ name: '学习区 A', workspaceId: 'ws-a' })
    const b = h.store.createSpace({ name: '学习区 B', workspaceId: 'ws-b' })
    h.space = a
    h.store.updateSettings({ activeSpaceId: a.id })
    h.store.setActiveTag('')
    createQuestion(h, { content: 'SPACE-A-UNIQUE', spaceId: a.id })
    createQuestion(h, { content: 'SPACE-B-UNIQUE', spaceId: b.id })
    h.registry = {
      async resolveByPath(cwd) {
        if (cwd === '/tmp/ws-a') return { id: 'ws-a' }
        if (cwd === '/tmp/ws-b') return { id: 'ws-b' }
        return undefined
      },
    }

    const aResult = await h.run('learn_search_bank', { query: 'SPACE-A-UNIQUE' }, makeExec('sess-a', '/tmp/ws-a'))
    assert.equal(aResult.total, 1)
    const bResult = await h.run('learn_search_bank', { query: 'SPACE-B-UNIQUE' }, makeExec('sess-b', '/tmp/ws-b'))
    assert.equal(bResult.total, 1)

    await assert.rejects(
      () => h.run('learn_search_bank', { query: 'SPACE-B-UNIQUE', spaceId: b.id }, makeExec('sess-a', '/tmp/ws-a')),
      error => error?.code === 'FORBIDDEN_SPACE',
    )
    await assert.rejects(
      () => h.run('learn_add_knowledge', { title: '跨区写入', spaceId: b.id }, makeExec('sess-a', '/tmp/ws-a')),
      error => error?.code === 'FORBIDDEN_SPACE',
    )

    h.registry = undefined
    h.store.updateSettings({ activeSpaceId: a.id })
    const fallback = await h.run('learn_search_bank', { query: 'SPACE-A-UNIQUE' }, makeExec('sess-no-ws', '/tmp/unmapped'))
    assert.equal(fallback.total, 1)
    await assert.rejects(
      () => h.run('learn_search_bank', { query: 'SPACE-B-UNIQUE', spaceId: b.id }, makeExec('sess-no-ws', '/tmp/unmapped')),
      error => error?.code === 'FORBIDDEN_SPACE',
    )
    const explicitAllowed = await h.run('learn_search_bank', { query: 'SPACE-A-UNIQUE', spaceId: a.id }, makeExec('sess-no-ws', '/tmp/unmapped'))
    assert.equal(explicitAllowed.total, 1)
  } finally { h.cleanup() }
})

test('tool sources prefer the stored session_meta title and fall back when no title exists', async () => {
  const h = await makeHarness()
  try {
    h.store.tagSession(h.space.id, 'sess-titled', [], '资料库会话标题')
    const titledExec = makeExec('sess-titled')
    titledExec.agent.session.header.title = '不应优先的旧标题'
    const recorded = await h.run('learn_add_question', {
      content: '带会话标题来源的题', type: 'numeric', answer: '7',
    }, titledExec)
    assert.equal(h.store.getQuestion(h.space.id, recorded.questionId).source.sessionTitle, '资料库会话标题')

    const untitledExec = makeExec('sess-untitled')
    const fallback = await h.run('learn_add_question', {
      content: '无标题来源的题', type: 'numeric', answer: '8',
    }, untitledExec)
    assert.equal(h.store.getQuestion(h.space.id, fallback.questionId).source.sessionTitle, '学习会话')
  } finally { h.cleanup() }
})
