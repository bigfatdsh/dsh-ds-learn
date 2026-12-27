import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { parseSourceQuestions, matchSourceQuestion, normalizeSourceStem } from '../src/host/import-source-repair.ts'

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-v016-repair-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const service = new LearnService({ get: () => undefined }, store, dir)
  return {
    dir, store, space, service,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function previewQuestion(spaceId, key, overrides = {}) {
  return {
    key, spaceId, content: `题 ${key} 题干`, type: 'single',
    options: [{ key: 'A', text: '选项 A' }, { key: 'B', text: '选项 B' }],
    answer: {}, answerText: '', explanation: '已有解析', subject: '数学', tags: [],
    difficulty: 3, selected: true, status: 'needs_review',
    answerSource: 'missing', answerStatus: 'ready', sourceNumber: key,
    ...overrides,
  }
}

function commitPreview(h, batchId, questions) {
  const sourceText = '源文档修复测试材料。'
  h.store.createImportPreview(h.space.id, {
    batchId, sourceName: `${batchId}.txt`, sourceKind: 'text', textPreview: sourceText,
    summary: '源修复测试', engine: 'ai', warnings: [], questions, nodes: [], edges: [],
    coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
    documentPlan: { title: '源修复测试', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
    parsedAt: new Date().toISOString(),
  }, sourceText)
  h.store.commitImport(h.space.id, batchId, undefined, { allowPartial: false })
  return h.store.getImportBatch(h.space.id, batchId)
}

function ownedByContent(store, spaceId, batchId, content) {
  return store.listImportOwnedQuestions(spaceId, batchId).find(question => question.content === content)
}

test('source parser extracts numbered choice/subjective/true-false stems, options, answers and prefixes', () => {
  const text = `2.（单选）商品区别于其他物品的特点是(
A. 外观设计
B. 标价
C. 劳动产品
D. 品牌
正确答案：C
3.（判断）地球围绕太阳运动。
正确答案：对
4.（计算）求函数 f(x)=x^2 在 [0,2] 上的最大值。
参考要点答案：
解答要点：先求导，再比较端点值。`
  const sources = parseSourceQuestions(text)
  assert.equal(sources.length, 3)
  assert.equal(sources[0].typeHint, 'single')
  assert.equal(sources[0].options.length, 4)
  assert.deepEqual(sources[0].answerLetters, ['C'])
  assert.equal(sources[1].typeHint, 'true_false')
  assert.equal(sources[1].trueFalseChoice, 'true')
  assert.equal(sources[2].typeHint, 'calculation')
  assert.match(sources[2].answerText, /解答要点/)
  const truncated = sources[0].stem.slice(0, 12)
  assert.equal(matchSourceQuestion({ content: truncated, sourceNumber: '2' }, sources)?.answerText, 'C')
  assert.ok(normalizeSourceStem('2.（单选） 商品 $x$').includes('商品x'))
})

test('source repair restores 7 missing and 2 conflict questions from original document, preserves complete/manual data, and converges enrichment stats', async () => {
  const h = makeHarness()
  try {
    const sourceLines = []
    const previews = []
    const choiceStems = [
      '商品区别于其他物品的特点是(',
      '实践是检验真理的唯一标准说明(',
      '价值规律要求商品交换遵循(',
      '认识的本质是主体对客体的(',
      '社会存在决定社会意识表明(',
      '人民群众是历史的创造者因为(',
    ]
    const choiceAnswers = ['C', 'D', 'A', 'B', 'C', 'D']
    for (let i = 0; i < 6; i++) {
      const n = i + 1
      const stem = choiceStems[i]
      const answer = choiceAnswers[i]
      sourceLines.push(`${n}.（单选）${stem}\nA. 甲${n}\nB. 乙${n}\nC. 丙${n}\nD. 丁${n}\n正确答案：${answer}`)
      previews.push(previewQuestion(h.space.id, String(n), {
        content: stem, options: [{ key: 'A', text: `甲${n}` }, { key: 'B', text: `乙${n}` }],
        answerText: '', answer: {}, status: 'needs_review', answerSource: 'missing', explanation: '已有解析',
      }))
    }
    const calcPrefix = '计算题七：求函数 f(x)=x^2+1 在 [0,2] 上'
    const calcFull = `${calcPrefix}的最大值和最小值，并写出完整步骤。`
    sourceLines.push(`7.（计算）${calcFull}\n参考要点答案：\n解答要点：先求导判断单调性，再比较端点值。`)
    previews.push(previewQuestion(h.space.id, '7', {
      content: calcPrefix, type: 'calculation', options: [], answer: {}, answerText: '',
      status: 'needs_review', answerSource: 'missing', explanation: '已有解析', answerStatus: 'ready',
    }))
    for (let i = 8; i <= 9; i++) {
      const stem = `冲突题 ${i} 的完整题干`
      const answer = i === 8 ? 'C' : 'D'
      sourceLines.push(`${i}.（单选）${stem}\nA. 选项A${i}\nB. 选项B${i}\nC. 选项C${i}\nD. 选项D${i}\n正确答案：${answer}`)
      previews.push(previewQuestion(h.space.id, String(i), {
        content: stem, options: [
          { key: 'A', text: `选项A${i}` }, { key: 'B', text: `选项B${i}` }, { key: 'C', text: `选项C${i}` }, { key: 'D', text: `选项D${i}` },
        ], answerSource: 'ai_conflict', answerStatus: 'conflict', answerText: 'A', answer: { type: 'single', choice: 'A' },
        answerDraft: JSON.stringify({ first: { answer: { choice: 'A' } }, second: { answer: { choice: 'B' } } }),
        status: 'needs_review', explanation: '已有解析',
      }))
    }
    const completeStem = '已完整材料题不需要修改'
    sourceLines.push(`10.（单选）${completeStem}\nA. 完整A\nB. 完整B\nC. 完整C\nD. 完整D\n正确答案：C`)
    previews.push(previewQuestion(h.space.id, '10', {
      content: completeStem, options: [
        { key: 'A', text: '完整A' }, { key: 'B', text: '完整B' }, { key: 'C', text: '完整C' }, { key: 'D', text: '完整D' },
      ], answer: { type: 'single', choice: 'A' }, answerText: 'A', answerSource: 'material', answerStatus: 'ready', status: 'active',
    }))
    const manualStem = '手动答案题保持原样'
    sourceLines.push(`11.（单选）${manualStem}\nA. 手动A\nB. 手动B\nC. 手动C\nD. 手动D\n正确答案：C`)
    previews.push(previewQuestion(h.space.id, '11', {
      content: manualStem, options: [
        { key: 'A', text: '手动A' }, { key: 'B', text: '手动B' }, { key: 'C', text: '手动C' }, { key: 'D', text: '手动D' },
      ], answer: { type: 'single', choice: 'B' }, answerText: 'B', answerSource: 'manual', answerStatus: 'ready', status: 'active',
    }))

    const batchId = 'imp_repair_9'
    commitPreview(h, batchId, previews)
    const sourceFile = path.join(h.dir, 'source-repair.txt')
    fs.writeFileSync(sourceFile, sourceLines.join('\n'))
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)

    const before = h.store.listImportOwnedQuestions(h.space.id, batchId)
    assert.equal(before.length, 11)
    assert.equal(before.filter(q => q.answerSource === 'missing').length, 7)
    assert.equal(before.filter(q => q.answerSource === 'ai_conflict').length, 2)
    const now = new Date().toISOString()
    h.store.setImportEnrichment(h.space.id, batchId, {
      state: 'partial', stage: 'answers', startedAt: now, updatedAt: now, callsUsed: 1, retryable: true,
      budgetBlocked: true, error: '旧失败：仍有缺答案冲突', message: '旧失败消息',
      classification: { total: 11, updated: 11, failed: 0, skipped: 0 },
      answers: { total: 9, filled: 0, conflicts: 2, unresolved: 7 },
      similar: { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 },
    })
    const completeBefore = ownedByContent(h.store, h.space.id, batchId, completeStem)
    const manualBefore = ownedByContent(h.store, h.space.id, batchId, manualStem)

    const result = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.deepEqual(result, { matched: 9, updated: 9, skipped: 0, remaining: 0, messages: ['从原始文档修复 9 道题。'] })

    const after = h.store.listImportOwnedQuestions(h.space.id, batchId)
    const byKey = new Map(after.map(q => [String(q.source?.sourceNumber ?? ''), q]))
    for (let i = 0; i < 6; i++) {
      const n = i + 1
      const repaired = byKey.get(String(n)) ?? ownedByContent(h.store, h.space.id, batchId, choiceStems[i])
      assert.ok(repaired, `choice ${n} must exist`)
      assert.equal(repaired.options.length, 4)
      assert.equal(repaired.answer.choice, choiceAnswers[i])
      assert.equal(repaired.answerText, choiceAnswers[i])
      assert.equal(repaired.answerSource, 'material')
      assert.equal(repaired.answerStatus, 'ready')
      assert.equal(repaired.status, 'active')
    }
    const calc = ownedByContent(h.store, h.space.id, batchId, calcFull)
    assert.ok(calc, 'truncated calculation stem restored to full source stem')
    assert.equal(calc.type, 'calculation')
    assert.equal(calc.answer.type, 'calculation')
    assert.match(String(calc.answer.reference), /解答要点/)
    assert.match(calc.answerText, /解答要点/)
    assert.equal(calc.answerSource, 'material')
    assert.equal(calc.status, 'active')
    for (const n of ['冲突题 8 的完整题干', '冲突题 9 的完整题干']) {
      const conflict = ownedByContent(h.store, h.space.id, batchId, n)
      assert.ok(conflict)
      assert.equal(conflict.answerSource, 'material')
      assert.ok(!conflict.answerDraft)
      assert.equal(conflict.status, 'active')
      assert.equal(conflict.answer.choice, n.includes('8') ? 'C' : 'D')
    }
    const completeAfter = h.store.getQuestion(h.space.id, completeBefore.id)
    assert.equal(completeAfter.answer.choice, 'A')
    assert.equal(completeAfter.answerText, 'A')
    assert.equal(completeAfter.updatedAt, completeBefore.updatedAt)
    const manualAfter = h.store.getQuestion(h.space.id, manualBefore.id)
    assert.equal(manualAfter.answerSource, 'manual')
    assert.equal(manualAfter.answer.choice, 'B')
    assert.equal(manualAfter.answerText, 'B')
    assert.equal(manualAfter.updatedAt, manualBefore.updatedAt)

    const batch = h.store.getImportBatch(h.space.id, batchId)
    assert.equal(batch.enrichment.state, 'done')
    assert.equal(batch.enrichment.retryable, false)
    assert.equal(batch.enrichment.budgetBlocked, false)
    assert.equal(batch.enrichment.error, undefined)
    assert.match(String(batch.enrichment.message), /完成/)
    assert.deepEqual(batch.enrichment.answers, { total: 9, filled: 9, conflicts: 0, unresolved: 0 })
    const audit = h.store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='import.source_repair' ORDER BY at DESC LIMIT 1").get(h.space.id)
    assert.ok(audit)
    const diff = JSON.parse(audit.diff)
    assert.equal(diff.matched, 9)
    assert.equal(diff.updated, 9)
    assert.equal(diff.remaining, 0)

    const repeated = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(repeated.matched, 0)
    assert.equal(repeated.updated, 0)
    assert.equal(repeated.remaining, 0)
    assert.deepEqual(h.store.getImportBatch(h.space.id, batchId).enrichment.answers, { total: 9, filled: 9, conflicts: 0, unresolved: 0 })
  } finally {
    h.cleanup()
  }
})

test('source repair never overwrites a manual answer even when the question is marked needs_review', async () => {
  const h = makeHarness()
  try {
    const stem = '手动答案题不覆盖'
    const batchId = 'imp_repair_manual'
    const batch = commitPreview(h, batchId, [previewQuestion(h.space.id, '1', {
      content: stem, options: [{ key: 'A', text: '手动A' }, { key: 'B', text: '手动B' }],
      answer: { type: 'single', choice: 'B' }, answerText: 'B', answerSource: 'manual', answerStatus: 'ready',
      status: 'needs_review', explanation: '已有解析',
    })])
    const sourceFile = path.join(h.dir, 'manual-source.txt')
    fs.writeFileSync(sourceFile, `1.（单选）${stem}\nA. 手动A\nB. 手动B\nC. 手动C\nD. 手动D\n正确答案：C`)
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    const original = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    const result = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(result.matched, 0)
    assert.equal(result.updated, 0)
    assert.equal(result.skipped, 1)
    assert.equal(result.remaining, 1)
    const after = h.store.getQuestion(h.space.id, original.id)
    assert.equal(after.answerSource, 'manual')
    assert.equal(after.answer.choice, 'B')
    assert.equal(after.answerText, 'B')
    assert.equal(after.options.length, 2)
    assert.equal(batch.status, 'committed')
  } finally {
    h.cleanup()
  }
})

test('commit repairs a truncated preview from original_file before creating questions, so enrichment does not re-answer it', async () => {
  const h = makeHarness()
  try {
    const stem = '跨页被截断的商品题('
    const sourceFile = path.join(h.dir, 'auto-commit-source.txt')
    fs.writeFileSync(sourceFile, `1.（单选）${stem}\nA. 外观设计\nB. 价格标签\nC. 劳动产品\nD. 商品质量\n正确答案：C`)
    const batchId = 'imp_repair_auto_commit'
    const sourceText = '自动提交修复材料。'
    h.store.createImportPreview(h.space.id, {
      batchId, sourceName: '分页材料.pdf', sourceKind: 'text', textPreview: sourceText,
      summary: '自动提交修复', engine: 'ai', warnings: [], questions: [
        previewQuestion(h.space.id, '1', {
          content: stem, options: [{ key: 'A', text: '外观设计' }, { key: 'B', text: '价格标签' }],
          answer: {}, answerText: '', answerSource: 'missing', answerStatus: 'ready', status: 'needs_review',
          explanation: '已有解析', subject: '数学', tags: [],
        }),
      ], nodes: [], edges: [],
      coverage: { totalChunks: 1, analyzedChunks: 1, failedChunks: [] },
      documentPlan: { title: '自动提交修复', kind: 'text', tags: [], chunkCount: 1, charCount: sourceText.length, inputMode: 'text' },
      parsedAt: new Date().toISOString(),
    }, sourceText)
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    let answerCalls = 0
    h.service.ai = {
      classifyQuestions: async (input) => ({ jobId: 'cls', data: input.items.map(item => ({ id: item.id, subject: '数学', type: item.type, explanation: '已有解析' })) }),
      answerQuestions: async () => { answerCalls += 1; return { jobId: 'ans', data: [] } },
      generateSimilarQuestions: async () => ({ jobId: 'sim', data: [] }),
    }
    const result = await h.service.dispatch('imports.commit', { spaceId: h.space.id, batchId })
    assert.equal(result.batch.status, 'committed')
    const question = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    assert.equal(question.content, stem)
    assert.equal(question.options.length, 4)
    assert.equal(question.answer.choice, 'C')
    assert.equal(question.answerSource, 'material')
    assert.equal(question.answerStatus, 'ready')
    assert.equal(question.status, 'active')
    const handle = h.service.importEnrichmentHandles.get(batchId)
    if (handle) await handle
    const batch = h.store.getImportBatch(h.space.id, batchId)
    assert.ok(batch.enrichment)
    assert.equal(batch.enrichment.answers.total, 0, 'the repaired question is not a missing-answer enrichment target')
    assert.equal(answerCalls, 0, 'enrichment must not ask AI to re-answer the repaired question')
    assert.ok(['done', 'partial'].includes(batch.enrichment.state))
  } finally {
    h.cleanup()
  }
})

test('explicitly truncated missing questions are excluded from AI answer enrichment while normal missing questions still run', async () => {
  const h = makeHarness()
  try {
    const batchId = 'imp_repair_truncated_skip'
    commitPreview(h, batchId, [
      previewQuestion(h.space.id, 't1', {
        content: '残缺题干（题干在本页被截断）', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
        answerSource: 'missing', answerText: '', status: 'needs_review', subject: '数学', explanation: '已有解析',
      }),
      previewQuestion(h.space.id, 't2', {
        content: '正常缺答案题', options: [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
        answerSource: 'missing', answerText: '', status: 'needs_review', subject: '数学', explanation: '已有解析',
      }),
    ])
    const seen = []
    h.service.ai = {
      classifyQuestions: async (input) => ({ jobId: 'cls', data: input.items.map(item => ({ id: item.id, subject: '数学', type: item.type, explanation: '已有解析' })) }),
      answerQuestions: async (input) => {
        seen.push(...input.items.map(item => item.content))
        return {
          jobId: `ans-${seen.length}`,
          data: input.items.map(item => ({
            id: item.id, solvable: true, confidence: 0.95, reasoning: '独立解',
            answer: {
              spaceId: input.spaceId, content: item.content, type: item.type, options: item.options,
              answer: { type: 'single', choice: 'A' }, answerText: 'A', explanation: 'AI解析',
            },
          })),
        }
      },
      generateSimilarQuestions: async () => ({ jobId: 'sim', data: [] }),
    }
    await h.service.dispatch('imports.enrich', { spaceId: h.space.id, batchId, similarPerQuestion: 0 })
    await new Promise(resolve => setTimeout(resolve, 10))
    const handle = h.service.importEnrichmentHandles.get(batchId)
    if (handle) await handle
    assert.ok(seen.length >= 1)
    assert.ok(seen.every(content => !content.includes('本页被截断')), 'truncated content must never be sent for AI answering')
    assert.ok(seen.every(content => content === '正常缺答案题'))
    const batch = h.store.getImportBatch(h.space.id, batchId)
    assert.equal(batch.enrichment.answers.total, 1)
    assert.equal(batch.enrichment.answers.filled, 1)
    assert.equal(batch.enrichment.answers.unresolved, 0)
    const truncated = ownedByContent(h.store, h.space.id, batchId, '残缺题干（题干在本页被截断）')
    const normal = ownedByContent(h.store, h.space.id, batchId, '正常缺答案题')
    assert.equal(truncated.answerSource, 'missing')
    assert.equal(normal.answerSource, 'ai_verified')
  } finally {
    h.cleanup()
  }
})

test('original docx and pdf files can be extracted for source repair', async () => {
  const { extractImportSourceText } = await import('../src/host/import-source-repair.ts')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const docx = await extractImportSourceText(path.join(here, 'fixtures', 'sample.docx'))
  const pdf = await extractImportSourceText(path.join(here, 'fixtures', 'sample.pdf'))
  assert.ok(docx && docx.includes('代数'))
  assert.ok(pdf && pdf.includes('2 + 3'))
})

test('ordinary word 截断误差 in a complete active question is not treated as a repair signal, while explicit page-truncation notes still repair', async () => {
  const h = makeHarness()
  try {
    const sourceFile = path.join(h.dir, 'precision-source.txt')
    fs.writeFileSync(sourceFile, [
      '1.（单选）关于误差的理论\nA. 理论A\nB. 理论B\nC. 理论C\nD. 理论D\n正确答案：C',
      '2.（单选）真正的分页修复题\nA. 修复A\nB. 修复B\nC. 修复C\nD. 修复D\n正确答案：B',
    ].join('\n'))
    const batchId = 'imp_repair_precision'
    commitPreview(h, batchId, [
      previewQuestion(h.space.id, '1', {
        content: '关于误差的理论（含截断误差）',
        options: [
          { key: 'A', text: '理论A' }, { key: 'B', text: '理论B' },
          { key: 'C', text: '理论C' }, { key: 'D', text: '理论D' },
        ],
        answer: { type: 'single', choice: 'A' }, answerText: 'A',
        answerSource: 'material', answerStatus: 'ready', status: 'active', explanation: '已有解析',
      }),
      previewQuestion(h.space.id, '2', {
        content: '真正的分页修复题（题干在本页被截断）',
        options: [{ key: 'A', text: '修复A' }, { key: 'B', text: '修复B' }],
        answer: {}, answerText: '', answerSource: 'missing', answerStatus: 'ready', status: 'needs_review', explanation: '已有解析',
      }),
    ])
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    const before = h.store.listImportOwnedQuestions(h.space.id, batchId)
    const userEdited = before.find(q => q.content.includes('截断误差'))
    const truncated = before.find(q => q.content.includes('本页被截断'))
    assert.ok(userEdited && truncated)
    const result = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(result.matched, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.skipped, 0)
    assert.equal(result.remaining, 0)

    const userAfter = h.store.getQuestion(h.space.id, userEdited.id)
    assert.equal(userAfter.content, '关于误差的理论（含截断误差）')
    assert.equal(userAfter.answer.choice, 'A')
    assert.equal(userAfter.answerText, 'A')
    assert.equal(userAfter.status, 'active')
    assert.equal(userAfter.answerSource, 'material')
    assert.equal(userAfter.updatedAt, userEdited.updatedAt)

    const repaired = h.store.getQuestion(h.space.id, truncated.id)
    assert.equal(repaired.content, '真正的分页修复题')
    assert.equal(repaired.options.length, 4)
    assert.equal(repaired.answer.choice, 'B')
    assert.equal(repaired.answerText, 'B')
    assert.equal(repaired.answerSource, 'material')
    assert.equal(repaired.answerStatus, 'ready')
    assert.equal(repaired.status, 'active')
  } finally {
    h.cleanup()
  }
})

test('multi-part calculation source is split into subquestion candidates and repairs an imported subpart with explicit truncation note', async () => {
  const h = makeHarness()
  try {
    const subpart2Full = '（2）甲公司流动资本为50万元，其中货币资金20万元。'
    const sourceFile = path.join(h.dir, 'multi-part-source.txt')
    fs.writeFileSync(sourceFile, [
      '1.（计算）甲公司相关资料如下：',
      '（1）甲公司固定资本为100万元。',
      subpart2Full,
      '（3）甲公司可变资本为30万元。',
      '（4）甲公司剩余价值率为100%。',
      '课本要点答案：',
      '（1）固定资本是不变资本的一部分。',
      '（2）流动资本包括货币资金等。',
    ].join('\n'))
    const batchId = 'imp_repair_multi_part'
    commitPreview(h, batchId, [previewQuestion(h.space.id, '1', {
      content: '（2）甲公司流动资本为50万元（题干在本页被截断）',
      type: 'calculation', options: [], answer: {}, answerText: '',
      answerSource: 'missing', answerStatus: 'ready', status: 'needs_review',
      explanation: '已有解析', sourceNumber: '1',
    })])
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    const result = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(result.matched, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.skipped, 0)
    assert.equal(result.remaining, 0)
    const question = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    assert.equal(question.content, subpart2Full)
    assert.equal(question.content.includes('（1）'), false)
    assert.equal(question.answerSource, 'material')
    assert.equal(question.answerStatus, 'ready')
    assert.equal(question.status, 'active')
    assert.equal(question.answer.type, 'calculation')
    assert.match(String(question.answer.reference), /课本要点答案|固定资本|流动资本/)
    assert.match(question.answerText, /流动资本包括货币资金/)
  } finally {
    h.cleanup()
  }
})

test('课本要点答案/要点答案/解答要点 labels parse answers and an ai_verified needs_review question can be repaired with stats converging', async () => {
  const parsed = parseSourceQuestions([
    '1.（简答）绝对剩余价值的生产。',
    '课本要点答案：',
    '要点一：延长工作日。',
    '要点二：提高劳动强度。',
    '2.（简答）相对剩余价值。',
    '要点答案：',
    '全社会劳动生产率提高。',
    '3.（简答）超额剩余价值。',
    '解答要点：',
    '个别企业率先提高劳动生产率。',
  ].join('\n'))
  assert.equal(parsed.length, 3)
  assert.match(parsed[0].answerText, /延长工作日/)
  assert.equal(parsed[0].stem, '绝对剩余价值的生产。')
  assert.match(parsed[1].answerText, /劳动生产率提高/)
  assert.match(parsed[2].answerText, /个别企业/)
  assert.equal(parsed[2].stem, '超额剩余价值。')

  const h = makeHarness()
  try {
    const sourceFile = path.join(h.dir, 'textbook-answer-source.txt')
    fs.writeFileSync(sourceFile, [
      '1.（简答）绝对剩余价值的生产。',
      '课本要点答案：',
      '要点一：延长工作日。',
      '要点二：提高劳动强度。',
    ].join('\n'))
    const batchId = 'imp_repair_ai_verified_low'
    commitPreview(h, batchId, [previewQuestion(h.space.id, '1', {
      content: '绝对剩余价值的生产。', type: 'short', options: [],
      answer: { type: 'short', reference: '旧 AI 答案' }, answerText: '旧 AI 答案',
      answerSource: 'ai_verified', answerStatus: 'ready', answerConfidence: 0.82,
      status: 'needs_review', explanation: '已有解析',
    })])
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    const now = new Date().toISOString()
    h.store.setImportEnrichment(h.space.id, batchId, {
      state: 'partial', stage: 'answers', startedAt: now, updatedAt: now, callsUsed: 1, retryable: true,
      budgetBlocked: true, error: '旧失败', message: '旧失败消息',
      classification: { total: 1, updated: 1, failed: 0, skipped: 0 },
      answers: { total: 1, filled: 1, conflicts: 0, unresolved: 0 },
      similar: { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 },
    })
    const result = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(result.matched, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.remaining, 0)
    const question = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    assert.equal(question.answerSource, 'material')
    assert.equal(question.answerStatus, 'ready')
    assert.equal(question.status, 'active')
    assert.equal(question.answer.type, 'short')
    assert.match(String(question.answer.reference), /延长工作日/)
    assert.match(question.answerText, /提高劳动强度/)
    assert.equal(question.content, '绝对剩余价值的生产。')
    assert.equal(question.explanation, '已有解析')
    const batch = h.store.getImportBatch(h.space.id, batchId)
    assert.equal(batch.enrichment.state, 'done')
    assert.equal(batch.enrichment.retryable, false)
    assert.equal(batch.enrichment.budgetBlocked, false)
    assert.deepEqual(batch.enrichment.answers, { total: 1, filled: 1, conflicts: 0, unresolved: 0 })
  } finally {
    h.cleanup()
  }
})

test('sequential 39-then-26 source repairs preserve the 54-question answer target and keep state done', async () => {
  const h = makeHarness()
  try {
    const previews = []
    const firstSource = []
    const secondSource = []
    let key = 0
    for (let i = 1; i <= 39; i++) {
      const stem = `第一轮修复选择题${i}的完整题干`
      previews.push(previewQuestion(h.space.id, String(++key), {
        content: stem,
        options: [{ key: 'A', text: `A${i}` }, { key: 'B', text: `B${i}` }, { key: 'C', text: `C${i}` }, { key: 'D', text: `D${i}` }],
        answer: {}, answerText: '', answerSource: 'missing', answerStatus: 'ready', status: 'needs_review',
        explanation: '已有解析', sourceNumber: String(i),
      }))
      firstSource.push(`${i}.（单选）${stem}\nA. A${i}\nB. B${i}\nC. C${i}\nD. D${i}\n正确答案：C`)
    }
    for (let i = 1; i <= 15; i++) {
      const stem = `原有 AI 已答案题${i}`
      previews.push(previewQuestion(h.space.id, String(++key), {
        content: stem,
        options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }, { key: 'D', text: '丁' }],
        answer: { type: 'single', choice: 'A' }, answerText: 'A', answerSource: 'ai_verified', answerStatus: 'ready',
        status: 'active', explanation: '已有解析',
      }))
    }
    for (let i = 1; i <= 26; i++) {
      const full = `第二轮修复选择题${i}的完整题干`
      previews.push(previewQuestion(h.space.id, String(++key), {
        content: `${full}（题干在本页被截断）`,
        options: [{ key: 'A', text: `A${i}` }, { key: 'B', text: `B${i}` }],
        answer: { type: 'single', choice: 'A' }, answerText: 'A', answerSource: 'material', answerStatus: 'ready',
        status: 'active', explanation: '已有解析',
      }))
      secondSource.push(`${i}.（单选）${full}\nA. A${i}\nB. B${i}\nC. C${i}\nD. D${i}\n正确答案：B`)
    }
    for (let i = 1; i <= 3; i++) {
      const stem = `原始完整材料题${i}`
      previews.push(previewQuestion(h.space.id, String(++key), {
        content: stem,
        options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }, { key: 'D', text: '丁' }],
        answer: { type: 'single', choice: 'A' }, answerText: 'A', answerSource: 'material', answerStatus: 'ready',
        status: 'active', explanation: '已有解析',
      }))
    }
    const batchId = 'imp_repair_sequential_54'
    commitPreview(h, batchId, previews)
    const firstFile = path.join(h.dir, 'repair-wave-1.txt')
    const secondFile = path.join(h.dir, 'repair-wave-2.txt')
    fs.writeFileSync(firstFile, firstSource.join('\n'))
    fs.writeFileSync(secondFile, secondSource.join('\n'))
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(firstFile, batchId)
    const now = new Date().toISOString()
    h.store.setImportEnrichment(h.space.id, batchId, {
      state: 'partial', stage: 'answers', startedAt: now, updatedAt: now, callsUsed: 1, retryable: true,
      budgetBlocked: true, error: '旧失败', message: '旧失败消息',
      classification: { total: 83, updated: 83, failed: 0, skipped: 0 },
      answers: { total: 54, filled: 15, conflicts: 0, unresolved: 39 },
      similar: { perQuestion: 0, requested: 0, created: 0, duplicates: 0, failed: 0 },
    })

    const first = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(first.matched, 39)
    assert.equal(first.updated, 39)
    assert.equal(first.skipped, 0)
    assert.equal(first.remaining, 0)
    let batch = h.store.getImportBatch(h.space.id, batchId)
    assert.deepEqual(batch.enrichment.answers, { total: 54, filled: 54, conflicts: 0, unresolved: 0 })
    assert.equal(batch.enrichment.state, 'done')
    assert.equal(batch.enrichment.retryable, false)
    assert.equal(batch.enrichment.answerTargetIds.length, 54)
    assert.equal(batch.enrichment.answerTargetIds.includes(
      h.store.listImportOwnedQuestions(h.space.id, batchId).find(q => q.content.includes('第一轮修复选择题1')).id), true)

    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(secondFile, batchId)
    const second = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(second.matched, 26)
    assert.equal(second.updated, 26)
    assert.equal(second.skipped, 0)
    assert.equal(second.remaining, 0)
    batch = h.store.getImportBatch(h.space.id, batchId)
    assert.deepEqual(batch.enrichment.answers, { total: 54, filled: 54, conflicts: 0, unresolved: 0 })
    assert.equal(batch.enrichment.state, 'done')
    assert.equal(batch.enrichment.retryable, false)
    assert.equal(batch.enrichment.error, undefined)
    assert.equal(batch.enrichment.budgetBlocked, false)
    assert.equal(batch.enrichment.answerTargetIds.length, 54)
    const secondQuestions = h.store.listImportOwnedQuestions(h.space.id, batchId).filter(q => q.content.includes('第二轮修复选择题'))
    assert.equal(secondQuestions.length, 26)
    assert.ok(secondQuestions.every(q => !q.content.includes('本页被截断') && q.options.length === 4 && q.answer.choice === 'B'))

    // A third repair that only changes options/content and leaves every answer complete must keep the same total/state.
    const thirdFile = path.join(h.dir, 'repair-wave-3.txt')
    fs.writeFileSync(thirdFile, secondSource.join('\n'))
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(thirdFile, batchId)
    for (const q of secondQuestions) {
      h.store.updateQuestion(h.space.id, q.id, { content: `${q.content}（题干在本页被截断）`, options: q.options.slice(0, 2) })
    }
    const third = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(third.updated, 26)
    batch = h.store.getImportBatch(h.space.id, batchId)
    assert.deepEqual(batch.enrichment.answers, { total: 54, filled: 54, conflicts: 0, unresolved: 0 })
    assert.equal(batch.enrichment.state, 'done')
    assert.equal(batch.enrichment.retryable, false)
  } finally {
    h.cleanup()
  }
})

test('true_false repair is idempotent when canonical options=[] even if source lists A.对/B.错', async () => {
  const h = makeHarness()
  try {
    const stem = '地球围绕太阳运动。'
    const batchId = 'imp_repair_true_false_idempotent'
    commitPreview(h, batchId, [previewQuestion(h.space.id, '1', {
      content: stem, type: 'true_false', options: [], answer: {}, answerText: '',
      answerSource: 'missing', answerStatus: 'ready', status: 'needs_review', explanation: '已有解析',
    })])
    const sourceFile = path.join(h.dir, 'true-false-source.txt')
    fs.writeFileSync(sourceFile, `1.（判断）${stem}\nA. 对\nB. 错\n正确答案：对`)
    h.store.db.prepare('UPDATE import_batches SET original_file=? WHERE id=?').run(sourceFile, batchId)
    const original = h.store.listImportOwnedQuestions(h.space.id, batchId)[0]
    const first = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(first.matched, 1)
    assert.equal(first.updated, 1)
    assert.equal(first.remaining, 0)
    const afterFirst = h.store.getQuestion(h.space.id, original.id)
    assert.equal(afterFirst.type, 'true_false')
    assert.equal(afterFirst.answerSource, 'material')
    assert.equal(afterFirst.answerStatus, 'ready')
    assert.equal(afterFirst.status, 'active')
    assert.equal(afterFirst.answer.choice, 'true')
    assert.equal(afterFirst.answerText, '对')
    assert.deepEqual(afterFirst.options, [])
    const second = await h.service.dispatch('imports.repairSource', { spaceId: h.space.id, batchId })
    assert.equal(second.matched, 0)
    assert.equal(second.updated, 0)
    assert.equal(second.remaining, 0)
    const afterSecond = h.store.getQuestion(h.space.id, original.id)
    assert.equal(afterSecond.updatedAt, afterFirst.updatedAt)
    assert.deepEqual(afterSecond.options, [])
    assert.equal(afterSecond.answer.choice, 'true')
  } finally {
    h.cleanup()
  }
})
