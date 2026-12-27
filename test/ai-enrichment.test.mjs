import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeHarness(handler, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-ai-enrichment-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const resolveCalls = []
  const streamCalls = []
  const savedImages = []
  const attachments = options.attachments === undefined
    ? {
        saveImages: async (items) => items.map((item) => {
          savedImages.push(item)
          return { id: `att-${savedImages.length}`, name: item.name }
        }),
      }
    : options.attachments
  const llm = {
    resolveCallConfig: async (config) => {
      resolveCalls.push({ ...config })
      return { ...config }
    },
    stream: async function* (options) {
      const index = streamCalls.push(options) - 1
      const produced = handler(options, index)
      if (typeof produced === 'string') yield* stopStream(produced)
      else if (produced && typeof produced[Symbol.asyncIterator] === 'function') {
        for await (const chunk of produced) yield chunk
      } else if (produced && typeof produced[Symbol.iterator] === 'function') {
        for (const chunk of produced) yield chunk
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      if (name === 'llm') return llm
      if (name === 'attachments') return attachments
      return undefined
    },
  }
  return {
    ai: new LearnAI(ctx, store, dir), store, spaceId: space.id, selection, resolveCalls, streamCalls, savedImages,
    cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function stopStream(text, usage = { inputTokens: 12, outputTokens: 24 }) {
  return (function* () {
    yield { type: 'text-delta', text }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function readJobs(store, spaceId) {
  return store.db.prepare('SELECT rowid AS seq, * FROM ai_jobs WHERE space_id=? ORDER BY rowid ASC').all(spaceId).map(row => ({
    ...row,
    params: row.params ? JSON.parse(row.params) : {},
    result: row.result ? JSON.parse(row.result) : null,
  }))
}

test('full and structured extraction mark originals as non-AI while full similar questions stay AI-generated', async () => {
  const original = {
    content: '原题：1+1=?', type: 'numeric', options: [], answer: { value: 2 },
    answerText: '2', explanation: '原题解析', difficulty: 2, subject: '数学', tags: ['加法'],
  }
  const generated = {
    content: 'AI 相似题：2+2=?', type: 'numeric', options: [], answer: { value: 4 },
    answerText: '4', explanation: '相似题解析', difficulty: 2, subject: '数学', tags: ['加法'],
  }
  const fullPayload = JSON.stringify({
    summary: '完整提取', nodes: [], edges: [], questions: [original],
    similarQuestions: [generated], answerKeys: [],
  })
  const structuredPayload = JSON.stringify({
    summary: '结构化提取', nodes: [], edges: [], questions: [original],
    similarQuestions: [generated], answerKeys: [],
  })
  const h = makeHarness((_options, index) => index === 0 ? fullPayload : structuredPayload)
  try {
    const full = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: '原题.pdf', sourceKind: 'file', text: '材料', stage: 'full',
    })
    assert.equal(full.data.questions.length, 2)
    assert.equal(full.data.questions[0].aiGenerated, false, 'full original is not AI-generated')
    assert.equal(full.data.questions[0].source.kind, 'file')
    assert.equal(full.data.questions[1].aiGenerated, true, 'AI similar question remains AI-generated')
    assert.equal(full.data.questions[1].source.kind, 'ai')

    const structured = await h.ai.analyzeImport({
      spaceId: h.spaceId, sourceName: '原题.pdf', sourceKind: 'file', text: '材料', stage: 'structured',
    })
    assert.equal(structured.data.questions.length, 1, 'structured stage never promotes similarQuestions')
    assert.equal(structured.data.questions[0].aiGenerated, false, 'structured original is not AI-generated')
    assert.equal(structured.data.questions[0].source.kind, 'file')
    assert.equal(h.streamCalls.length, 2)
  } finally {
    h.cleanup()
  }
})

test('classifyQuestions normalizes valid classifications and ignores unknown or invalid entries', async () => {
  const longExplanation = '解'.repeat(3100)
  const payload = JSON.stringify({
    classifications: [
      {
        id: 'q1', subject: ' 高等数学 ', type: 'calculation', difficulty: 4.6,
        tags: ['极限', '极限', ' ', '导数', '积分', '连续', '可导', '单调', '极值'],
        explanation: longExplanation,
      },
      null,
      { id: 'ghost', subject: '数学', type: 'single', difficulty: 3, tags: [], explanation: '' },
      { id: 'q1', subject: '数学', type: 'essay', difficulty: 1, tags: [], explanation: '重复 id 应忽略' },
      { id: 'q2', subject: '数学', type: 'proof', difficulty: 2, tags: [], explanation: '非法题型' },
      { id: 'q2', subject: '   ', type: 'single', difficulty: 2, tags: [], explanation: '空科目' },
      { id: 'q2', subject: '数学', type: 'single', difficulty: 3.2, tags: '函数、导数,#应用,#应用', explanation: '  简短解析  ' },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.classifyQuestions({
      spaceId: h.spaceId,
      sourceName: '数学试卷.pdf',
      batchId: 'batch-classify', runId: 'run-classify',
      items: [
        { id: 'q1', content: '求极限', type: 'calculation', options: [], subject: '数学', explanation: '旧解析' },
        { id: 'q2', content: '选择正确选项', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], subject: '待定', explanation: '旧解析2' },
      ],
    })
    assert.equal(h.streamCalls.length, 1)
    assert.equal(res.data.length, 2)
    assert.deepEqual(res.data.map(row => row.id), ['q1', 'q2'])
    assert.deepEqual(res.data[0], {
      id: 'q1', subject: '高等数学', type: 'calculation', difficulty: 5,
      tags: ['极限', '导数', '积分', '连续', '可导', '单调'],
      explanation: longExplanation.slice(0, 3000),
    })
    assert.deepEqual(res.data[1], {
      id: 'q2', subject: '数学', type: 'single', difficulty: 3,
      tags: ['函数', '导数', '应用'], explanation: '简短解析',
    })

    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /"subject":"数学"/)
    assert.match(prompt, /"explanation":"旧解析"/)
    assert.match(h.streamCalls[0].system, /\$LaTeX\$/)
    assert.match(h.streamCalls[0].system, /不得改写题干或答案/)
    assert.match(h.streamCalls[0].system, /60–200 字/)
    assert.match(h.streamCalls[0].system, /最多 300 字/)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'import.enrich.classify')
    assert.equal(jobs[0].summary, 'AI 分类科目/题型「数学试卷.pdf」')
    assert.equal(jobs[0].params.maxTokens, 8000)
    assert.equal(h.streamCalls[0].maxTokens, 8000)
    assert.equal(jobs[0].params.reasoningEffort, 'off')
    assert.equal(jobs[0].result.reasoningEffort, 'off')
    assert.equal(jobs[0].batch_id, 'batch-classify')
    assert.equal(jobs[0].run_id, 'run-classify')
    assert.equal(jobs[0].stage, 'classify')
    assert.equal(jobs[0].params.batchId, 'batch-classify')
    assert.equal(jobs[0].status, 'done')
    assert.equal(res.jobId, jobs[0].id)
    assert.equal(h.selection.reasoningEffort, 'max', 'classification must not mutate the user selection')
  } finally {
    h.cleanup()
  }
})

test('classifyQuestions throws when no classification survives validation', async () => {
  const payload = JSON.stringify({
    classifications: [
      { id: 'ghost', subject: '数学', type: 'single', difficulty: 3, tags: [], explanation: '' },
      { id: 'q1', subject: '  ', type: 'single', difficulty: 3, tags: [], explanation: '' },
      { id: 'q1', subject: '数学', type: 'proof', difficulty: 3, tags: [], explanation: '' },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    let caught
    try {
      await h.ai.classifyQuestions({
        spaceId: h.spaceId, sourceName: '无效分类.pdf',
        items: [{ id: 'q1', content: '题干', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(h.streamCalls.length, 1, 'invalid enrichment output fails without a second provider call')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result?.ok, false)
  } finally {
    h.cleanup()
  }
})

test('generateSimilarQuestions validates a batch, enforces per-seed quotas and adds complete provenance', async () => {
  const optionsAB = [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }]
  const optionsABCD = [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }, { key: 'C', text: '丙' }, { key: 'D', text: '丁' }]
  const payload = JSON.stringify({
    similar: [
      {
        sourceId: 's1', content: '数学变式一', type: 'calculation', options: [],
        answer: { reference: '参考一', rubric: '评分一' }, explanation: '解析一',
        difficulty: 5, tags: [' 导数 ', '导数', '计算'],
      },
      {
        sourceId: 's1', content: '数学变式二', type: 'calculation', options: [],
        answer: { reference: '参考二' }, answerText: '答案二', explanation: '解析二',
        subject: '高等数学', difficulty: 3, tags: ['极限'],
      },
      {
        sourceId: 's1', content: '数学超量题', type: 'calculation', options: [],
        answer: { reference: '参考超量' }, answerText: '超量', explanation: '超量解析', difficulty: 3,
      },
      {
        sourceId: 's2', content: '物理变式一', type: 'single', options: optionsABCD,
        answer: { choice: 'B' }, explanation: '解析三', difficulty: 2, tags: ['电场'],
      },
      {
        sourceId: 's2', content: '物理变式一', type: 'single', options: optionsABCD,
        answer: { choice: 'C' }, answerText: 'C', explanation: '重复内容应忽略', difficulty: 2,
      },
      { sourceId: 's2', content: '物理错误答案', type: 'single', options: optionsAB, answer: { choice: 'C' }, answerText: 'C', explanation: '错误答案', difficulty: 2 },
      { sourceId: 's2', content: '物理选项不足', type: 'single', options: [{ key: 'A', text: '甲' }], answer: { choice: 'A' }, answerText: 'A', explanation: '选项不足', difficulty: 2 },
      { sourceId: 's2', content: '物理错误题型', type: 'fill', options: [], answer: { accepted: ['x'] }, answerText: 'x', explanation: '错误题型', difficulty: 2 },
      {
        sourceId: 's2', content: '物理变式二', type: 'single', options: optionsAB,
        answer: { choice: 'A' }, answerText: '选 A', explanation: '解析四', subject: '', difficulty: 2,
      },
      {
        sourceId: 's2', content: '物理超量题', type: 'single', options: optionsAB,
        answer: { choice: 'A' }, answerText: 'A', explanation: '超量解析', difficulty: 2,
      },
      {
        sourceId: 'ghost', content: '未知原题变式', type: 'short', options: [],
        answer: { reference: '不该接受' }, answerText: '不该接受', explanation: '未知 id', difficulty: 2,
      },
      {
        sourceId: 's3', content: '伪造题型', type: 'proof', options: [],
        answer: { reference: '不该接受' }, answerText: '不该接受', explanation: '非法类型', difficulty: 2,
      },
      {
        sourceId: 's3', content: '缺解析题', type: 'short', options: [],
        answer: { reference: '缺解析' }, answerText: '缺解析', explanation: '   ', difficulty: 2,
      },
      {
        sourceId: 's3', content: '缺答案题', type: 'short', options: [],
        answer: {}, answerText: '', explanation: '缺答案', difficulty: 2,
      },
      {
        sourceId: 's3', content: '语文变式一', type: 'short', options: [],
        answer: { reference: '参考五' }, explanation: '解析五', difficulty: 3, tags: ['阅读'],
      },
      {
        sourceId: 's3', content: '语文变式二', type: 'short', options: [],
        answer: { reference: '参考六', rubric: '评分六' }, answerText: '展示答案六', explanation: '解析六',
        subject: '高中语文', difficulty: 4, tags: ['文言文'],
      },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.generateSimilarQuestions({
      spaceId: h.spaceId, sourceName: '原题册.pdf', perSeed: 2, batchId: 'batch-similar', runId: 'run-similar',
      seeds: [
        {
          id: 's1', content: '原计算题', type: 'calculation', options: [], answer: { type: 'calculation', reference: '原解' },
          answerText: '原解', explanation: '原解析', subject: '数学', tags: ['导数'], difficulty: 4,
        },
        {
          id: 's2', content: '原单选题', type: 'single', options: optionsAB, answer: { type: 'single', choice: 'A' },
          answerText: 'A', explanation: '原解析', subject: '物理', difficulty: 2,
        },
        {
          id: 's3', content: '原简答题', type: 'short', options: [], answer: { type: 'short', reference: '原参考' },
          answerText: '原参考', explanation: '原解析', subject: '语文', difficulty: 3,
        },
      ],
    })
    assert.equal(h.streamCalls.length, 1)
    assert.equal(res.data.length, 6)
    assert.deepEqual(res.data.map(q => q.parentQuestionId), ['s1', 's1', 's2', 's2', 's3', 's3'])
    assert.deepEqual(res.data.map(q => q.content), ['数学变式一', '数学变式二', '物理变式一', '物理变式二', '语文变式一', '语文变式二'])
    for (const q of res.data) {
      assert.equal(q.spaceId, h.spaceId)
      assert.deepEqual(q.source, { kind: 'ai', fileName: '原题册.pdf', note: 'AI 根据原题生成相似题' })
      assert.equal(q.aiGenerated, true)
      assert.equal(q.answerSource, 'ai_generated')
      assert.equal(q.answerStatus, 'ready')
      assert.equal(q.status, 'active')
      assert.equal(q.answer?.type, q.type)
      assert.ok(q.answerText?.trim(), `${q.content} must have displayable answer text`)
      assert.ok(q.explanation?.trim(), `${q.content} must retain its explanation`)
    }

    const byContent = new Map(res.data.map(q => [q.content, q]))
    const s1a = byContent.get('数学变式一')
    assert.equal(s1a.parentQuestionId, 's1')
    assert.equal(s1a.type, 'calculation')
    assert.equal(s1a.subject, '数学', 'missing subject falls back to seed subject')
    assert.equal(s1a.difficulty, 5)
    assert.equal(s1a.answerText, '参考一', 'subjective answerText falls back to reference')
    assert.equal(s1a.answer.reference, '参考一')
    assert.equal(s1a.explanation, '解析一')
    assert.deepEqual(s1a.tags, ['导数', '计算'])

    const s1b = byContent.get('数学变式二')
    assert.equal(s1b.subject, '高等数学')
    assert.equal(s1b.difficulty, 3)
    assert.equal(s1b.answerText, '答案二')

    const s2a = byContent.get('物理变式一')
    assert.equal(s2a.parentQuestionId, 's2')
    assert.equal(s2a.type, 'single')
    assert.equal(s2a.subject, '物理')
    assert.equal(s2a.difficulty, 2)
    assert.equal(s2a.answer.choice, 'B')
    assert.equal(s2a.answerText, 'B', 'objective answerText is derived from the validated answer when omitted')

    const s2b = byContent.get('物理变式二')
    assert.equal(s2b.subject, '物理', 'blank subject falls back to seed subject')
    assert.equal(s2b.answerText, '选 A')

    const s3a = byContent.get('语文变式一')
    assert.equal(s3a.subject, '语文')
    assert.equal(s3a.type, 'short')
    assert.equal(s3a.answerText, '参考五')
    assert.equal(s3a.answer.reference, '参考五')

    const s3b = byContent.get('语文变式二')
    assert.equal(s3b.subject, '高中语文')
    assert.equal(s3b.difficulty, 4)
    assert.equal(s3b.answerText, '展示答案六')
    assert.equal(s3b.explanation, '解析六')
    assert.equal(s3b.answer.reference, '参考六')

    assert.equal(res.data.some(q => /超量|错误|选项不足|缺解析|缺答案|伪造|未知/.test(q.content)), false)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'import.similar')
    assert.match(jobs[0].summary, /AI 生成相似题/)
    assert.equal(jobs[0].params.maxTokens, 7200)
    assert.equal(jobs[0].params.maxTokens, h.streamCalls[0].maxTokens)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
    assert.equal(jobs[0].result.reasoningEffort, 'off')
    assert.equal(jobs[0].batch_id, 'batch-similar')
    assert.equal(jobs[0].run_id, 'run-similar')
    assert.equal(jobs[0].stage, 'similar')
    assert.equal(jobs[0].params.batchId, 'batch-similar')
    assert.equal(jobs[0].status, 'done')
    assert.equal(res.jobId, jobs[0].id)
    assert.match(h.streamCalls[0].system, /不得照抄原题/)
    assert.match(h.streamCalls[0].system, /\$LaTeX\$/)
    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /每道原题 id 必须生成 2 道相似题/)
    assert.match(prompt, /"id":"s3"/)
    assert.equal(h.selection.reasoningEffort, 'max', 'similar generation must not mutate the user selection')
  } finally {
    h.cleanup()
  }
})

test('generateSimilarQuestions clamps perSeed to three even if the model returns more', async () => {
  const payload = JSON.stringify({
    similar: Array.from({ length: 5 }, (_, i) => ({
      sourceId: 'seed-1', content: `超长批次变式 ${i}`, type: 'fill', options: [],
      answer: { accepted: [`${i}`] }, answerText: `${i}`, explanation: '解析', difficulty: 2,
    })),
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.generateSimilarQuestions({
      spaceId: h.spaceId, sourceName: '原题.txt', perSeed: 99,
      seeds: [{ id: 'seed-1', content: '原填空题', type: 'fill', options: [], answer: { accepted: ['0'] }, subject: '数学' }],
    })
    assert.equal(res.data.length, 3)
    assert.deepEqual(res.data.map(q => q.content), ['超长批次变式 0', '超长批次变式 1', '超长批次变式 2'])
    assert.equal(new Set(res.data.map(q => q.parentQuestionId)).size, 1)
    assert.equal(res.data[0].subject, '数学')
  } finally {
    h.cleanup()
  }
})

test('generateSimilarQuestions throws when every generated candidate is invalid', async () => {
  const payload = JSON.stringify({
    similar: [
      { sourceId: 'ghost', content: '未知来源', type: 'fill', options: [], answer: { accepted: ['1'] }, answerText: '1', explanation: '解析' },
      { sourceId: 'seed-1', content: '错误题型', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }], answer: { choice: 'A' }, answerText: 'A', explanation: '解析' },
      { sourceId: 'seed-1', content: '不完整答案', type: 'fill', options: [], answer: {}, answerText: '', explanation: '解析' },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    let caught
    try {
      await h.ai.generateSimilarQuestions({
        spaceId: h.spaceId, sourceName: '无效结果.txt', perSeed: 1,
        seeds: [{ id: 'seed-1', content: '原填空题', type: 'fill', options: [], answer: { accepted: ['0'] }, subject: '数学' }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(h.streamCalls.length, 1, 'invalid enrichment output fails without a second provider call')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result?.ok, false)
  } finally {
    h.cleanup()
  }
})

test('classifyQuestions disables reasoning and does not retry a truncated response', async () => {
  const h = makeHarness(function* () {
    yield { type: 'text-delta', text: '{"classifications":[{"id":"q1","subject":"数学"' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  try {
    let caught
    try {
      await h.ai.classifyQuestions({
        spaceId: h.spaceId, sourceName: '截断分类.pdf',
        items: [{ id: 'q1', content: '题干', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(h.streamCalls.length, 1, 'truncated classify output must not be retried')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.ok(h.streamCalls[0].maxTokens >= 8000)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result?.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
  } finally {
    h.cleanup()
  }
})

test('generateSimilarQuestions disables reasoning and does not retry a truncated response', async () => {
  const h = makeHarness(function* () {
    yield { type: 'text-delta', text: '{"similar":[{"sourceId":"seed-1","content":"半截' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  try {
    let caught
    try {
      await h.ai.generateSimilarQuestions({
        spaceId: h.spaceId, sourceName: '截断相似题.pdf', perSeed: 1,
        seeds: [{ id: 'seed-1', content: '原填空题', type: 'fill', options: [], answer: { accepted: ['0'] }, subject: '数学' }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(h.streamCalls.length, 1, 'truncated similar output must not be retried')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.ok(h.streamCalls[0].maxTokens >= 6000)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[0].result?.code, 'AI_OUTPUT_TRUNCATED')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
  } finally {
    h.cleanup()
  }
})

test('generateSimilarQuestions accepts a valid subset and keeps a 6000-token floor for four seeds', async () => {
  const seeds = Array.from({ length: 4 }, (_, i) => ({
    id: `seed-${i}`, content: `原填空题 ${i}`, type: 'fill', options: [], answer: { accepted: ['0'] },
    answerText: '0', subject: '数学', difficulty: 2,
  }))
  const payload = JSON.stringify({
    similar: [
      {
        sourceId: 'seed-0', content: '部分变式一', type: 'fill', options: [],
        answer: { accepted: ['1'] }, answerText: '1', explanation: '解析一', subject: '数学', difficulty: 2,
      },
      {
        sourceId: 'seed-2', content: '部分变式二', type: 'fill', options: [],
        answer: { accepted: ['2'] }, answerText: '2', explanation: '解析二', subject: '数学', difficulty: 2,
      },
    ],
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.generateSimilarQuestions({
      spaceId: h.spaceId, sourceName: '部分有效.pdf', perSeed: 1, seeds,
    })
    assert.equal(res.data.length, 2, 'a non-empty valid subset is returned instead of throwing')
    assert.deepEqual(res.data.map(q => q.parentQuestionId), ['seed-0', 'seed-2'])
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 6000)
    for (const q of res.data) {
      assert.ok(q.answer && Object.keys(q.answer).length > 1)
      assert.ok(q.answerText)
    }
  } finally {
    h.cleanup()
  }
})

test('answerQuestions attaches page images to the model message and attributes its job', async () => {
  const payload = JSON.stringify({
    answers: [{ id: 'q1', solvable: true, answer: { choice: 'A' }, answerText: 'A', explanation: '根据页面图形', confidence: 0.9 }],
  })
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.answerQuestions({
      spaceId: h.spaceId, sourceName: '有图题.pdf', context: '题目上下文',
      items: [{ id: 'q1', content: '根据图选择正确选项', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      pages: [{ data: bytes, mediaType: 'image/png', name: 'page-1.png', pageNumber: 1 }],
      batchId: 'batch-answer', runId: 'run-answer', passLabel: '独立解 A',
    })
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.selection.reasoningEffort, 'max', 'answer override must not mutate the user selection')
    assert.equal(h.savedImages.length, 1)
    assert.equal(h.savedImages[0].mediaType, 'image/png')
    assert.equal(h.savedImages[0].name, 'page-1.png')
    assert.deepEqual(h.savedImages[0].data, bytes)
    const content = h.streamCalls[0].messages[0].content
    assert.equal(content[0].type, 'text')
    assert.match(content[0].text, /随消息附有本组题目所在页面的图片，请结合图片与题目解答，不要凭空猜测不可见图形/)
    assert.equal(content.filter(block => block.type === 'image').length, 1)
    assert.deepEqual(content[1], { type: 'image', attachment: { id: 'att-1', name: 'page-1.png' } })
    assert.equal(res.data[0].solvable, true)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs[0].kind, 'import.answer')
    assert.equal(jobs[0].batch_id, 'batch-answer')
    assert.equal(jobs[0].run_id, 'run-answer')
    assert.equal(jobs[0].params.batchId, 'batch-answer')
    assert.equal(jobs[0].params.runId, 'run-answer')
  } finally {
    h.cleanup()
  }
})

test('answerQuestions degrades honestly when page images cannot be attached', async () => {
  const payload = JSON.stringify({
    answers: [{ id: 'q1', solvable: true, answer: { choice: 'A' }, answerText: 'A', explanation: '仅据可见文字', confidence: 0.8 }],
  })
  const h = makeHarness(() => payload, { attachments: null })
  try {
    const res = await h.ai.answerQuestions({
      spaceId: h.spaceId, sourceName: '无附件服务.pdf', context: '题目上下文',
      items: [{ id: 'q1', content: '如图选择正确选项', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      pages: [{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'page-1.png', pageNumber: 1 }],
    })
    assert.equal(h.streamCalls.length, 1, 'missing attachment service must degrade instead of failing')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.savedImages.length, 0)
    const content = h.streamCalls[0].messages[0].content
    assert.equal(content.length, 1, 'no image block is sent when attachments are unavailable')
    assert.equal(content[0].type, 'text')
    assert.doesNotMatch(content[0].text, /随消息附有本组题目所在页面的图片/)
    assert.match(content[0].text, /本组页面图片未能随消息附带，请勿假设自己看到了图片/)
    assert.equal(res.data[0].solvable, true)
  } finally {
    h.cleanup()
  }
})

test('answerQuestions scales maxTokens for a large calculation batch while keeping reasoning off', async () => {
  const items = Array.from({ length: 18 }, (_, i) => ({
    id: `calc-${i + 1}`, content: `计算题 ${i + 1}`, type: 'calculation', options: [],
  }))
  const payload = JSON.stringify({
    answers: items.map((item, i) => ({
      id: item.id, solvable: true, answer: { reference: `参考步骤 ${i + 1}` },
      answerText: `参考步骤 ${i + 1}`, explanation: '简要推导', confidence: 0.9,
    })),
  })
  const h = makeHarness(() => payload)
  try {
    const res = await h.ai.answerQuestions({
      spaceId: h.spaceId, sourceName: '计算题组.pdf', context: '计算题上下文', items,
      batchId: 'batch-calc-18',
    })
    assert.equal(res.data.length, 18)
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 9000)
    assert.ok(h.streamCalls[0].maxTokens >= 9000)
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs[0].batch_id, 'batch-calc-18')
    assert.equal(jobs[0].params.maxTokens, 9000)
    assert.equal(jobs[0].params.reasoningEffort, 'off')
  } finally {
    h.cleanup()
  }
})

test('judgeAnswerAgreement disables reasoning and attributes its job to the batch', async () => {
  const h = makeHarness(() => JSON.stringify({ agree: true, reason: '核心步骤一致' }))
  try {
    const res = await h.ai.judgeAnswerAgreement({
      spaceId: h.spaceId, content: '证明题', type: 'essay', first: '解法一', second: '解法二',
      batchId: 'batch-judge', runId: 'run-judge',
    })
    assert.deepEqual(res.data, { agree: true, reason: '核心步骤一致' })
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.selection.reasoningEffort, 'max')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs[0].kind, 'import.answer.verify')
    assert.equal(jobs[0].batch_id, 'batch-judge')
    assert.equal(jobs[0].run_id, 'run-judge')
    assert.equal(jobs[0].params.batchId, 'batch-judge')
    assert.equal(jobs[0].params.runId, 'run-judge')
  } finally {
    h.cleanup()
  }
})
