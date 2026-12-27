import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeHarness(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-explanation-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const resolveCalls = []
  const streamCalls = []
  const llm = {
    resolveCallConfig: async (config) => {
      resolveCalls.push({ ...config })
      return { ...config }
    },
    stream: async function* (options) {
      const index = streamCalls.push(options) - 1
      const produced = handler(options, index)
      if (typeof produced === 'string') {
        yield { type: 'text-delta', text: produced }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else if (produced && typeof produced[Symbol.asyncIterator] === 'function') {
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
      return undefined
    },
  }
  return {
    ai: new LearnAI(ctx, store, dir), store, spaceId: space.id, selection, resolveCalls, streamCalls,
    cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function readJobs(store, spaceId) {
  return store.db.prepare('SELECT rowid AS seq, * FROM ai_jobs WHERE space_id=? ORDER BY rowid ASC').all(spaceId).map(row => ({
    ...row,
    params: row.params ? JSON.parse(row.params) : {},
    result: row.result ? JSON.parse(row.result) : null,
  }))
}

function validExplanation(overrides = {}) {
  return {
    schemaVersion: 7,
    solvable: true,
    goal: '求方程的解并说明依据',
    given: ['已知 x + 1 = 2'],
    formulas: [{ id: 'f1', name: '等式性质', statement: '等式两边同减一个数仍相等', when: '等式两边同时运算' }],
    steps: [
      { index: 9, title: '明确目标', what: '看清要解 x', why: '先确定未知量', math: ['$x+1=2$'], result: '目标是求 x' },
      { index: 3, title: '两边减 1', what: '两边同时减 1', why: '利用等式性质', math: ['$x+1-1=2-1$'], result: '$x=1$', formulaIds: ['f1'] },
      { index: 1, title: '写出结果', what: '整理结果', why: '完成求解', math: ['$x=1$'], result: '$x=1$' },
    ],
    verification: [{ method: '代入检验', text: '把 x=1 代回原式', math: ['$1+1=2$'] }],
    commonMistakes: [{ mistake: '只在一个数上减 1', why: '破坏等式平衡', fix: '两边同时减 1' }],
    finalAnswer: { text: 'x = 1', math: ['$x=1$'], choice: 'A' },
    answerCheck: { status: 'agrees', note: '与独立推导一致' },
    knowledgePoints: [{ key: 'kp1', title: '等式性质', kind: 'concept', summary: '等式两边同加减同一个数仍相等', confidence: 0.9 }],
    ...overrides,
  }
}

test('explainQuestion normalizes steps, handles contradictions and attributes its job', async () => {
  const raw = {
    ...validExplanation(),
    formulas: [
      { id: 'f1', name: '等式性质', statement: '等式两边同减一个数仍相等', when: '等式两边同时运算' },
      { id: 'f2', name: '验算', statement: '代入原式检查', when: '得到候选解后' },
    ],
    steps: [
      { index: 99, title: '明确目标', what: '看清要解 x', why: '确定未知量', math: ['$x+1=2$'], result: '目标是求 x', formulaIds: ['f1'] },
      { index: 42, title: '两边减 1', what: '两边同时减 1', why: '利用等式性质', math: ['$x+1-1=2-1$'], result: '$x=1$', formulaIds: ['f2', 'f1'] },
      { index: 7, title: '整理', what: '整理等式', why: '得到最终答案', math: ['$x=1$'], result: '$x=1$' },
      { index: 2, title: '说明', what: '写出答案', why: '完成题目', math: ['$x=1$'], result: 'x=1' },
    ],
    answerCheck: { status: 'contradicts', note: '参考答案 x=2 与独立推导 x=1 矛盾，代入不成立。' },
    knowledgePoints: [
      { key: 'kp1', title: '等式性质', kind: 'concept', summary: '等式两边同减一个数仍相等', aliases: ['等式两边同加同减'], stepIndexes: [4, 1, 99], confidence: 1.3 },
      { key: 'kp1', title: '重复 key', kind: 'formula', summary: '应被去重', stepIndexes: [2], confidence: 0.5 },
      { key: 'kp2', title: '代入检验', kind: 'technique', summary: '把结果代回原式验证', stepIndexes: ['3', 2, 0], confidence: 0.7 },
    ],
  }
  const h = makeHarness(() => JSON.stringify(raw))
  try {
    const res = await h.ai.explainQuestion({
      spaceId: h.spaceId, sourceName: '一元一次方程.pdf', batchId: 'batch-explain', runId: 'run-explain',
      question: {
        content: '解方程 x + 1 = 2', type: 'calculation', options: [],
        answerText: 'x=2', explanation: '参考答案解析', subject: '数学', difficulty: 2, tags: ['方程'],
        reference: { reference: 'x=2' },
      },
    })
    const doc = res.data
    assert.equal(doc.schemaVersion, 1)
    assert.equal(doc.solvable, true)
    assert.equal(doc.steps.length, 4)
    assert.deepEqual(doc.steps.map(step => step.index), [1, 2, 3, 4], 'steps are renumbered from one')
    assert.deepEqual(doc.steps[1].formulaIds, ['f2', 'f1'])
    assert.equal(doc.answerCheck.status, 'contradicts')
    assert.match(doc.answerCheck.note, /矛盾/)
    assert.equal(doc.knowledgePoints.length, 2, 'duplicate key is removed')
    assert.deepEqual(doc.knowledgePoints[0].stepIndexes, [1, 4], 'invalid/out-of-range step indexes are removed')
    assert.equal(doc.knowledgePoints[0].confidence, 1, 'confidence is clamped')
    assert.deepEqual(doc.knowledgePoints[1].stepIndexes, [2, 3])
    assert.equal(doc.finalAnswer.text, 'x = 1')
    assert.deepEqual(doc.finalAnswer.math, ['$x=1$'])
    assert.equal(doc.verification.length, 1)
    assert.equal(doc.commonMistakes.length, 1)

    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 12000, 'calculation questions get the larger output budget')
    assert.equal(h.selection.reasoningEffort, 'max')
    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /x \+ 1 = 2/)
    assert.match(prompt, /"reference":\{"reference":"x=2"\}/)
    assert.match(h.streamCalls[0].system, /读者基础很差/)
    assert.match(h.streamCalls[0].system, /先独立推导/)
    assert.match(h.streamCalls[0].system, /不能假设或编造/)
    assert.match(h.streamCalls[0].system, /contradicts/)
    assert.match(h.streamCalls[0].system, /显然/)
    assert.match(h.streamCalls[0].system, /Markdown 表格或 HTML/)
    assert.match(h.streamCalls[0].system, /不要输出内部思考/)

    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'question.explain')
    assert.match(jobs[0].summary, /生成详细解析/)
    assert.equal(jobs[0].batch_id, 'batch-explain')
    assert.equal(jobs[0].run_id, 'run-explain')
    assert.equal(jobs[0].status, 'done')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
    assert.equal(jobs[0].params.maxTokens, 12000)
    assert.equal(res.jobId, jobs[0].id)
  } finally {
    h.cleanup()
  }
})

test('explainQuestion accepts solvable=false with limitation and empty steps', async () => {
  const raw = validExplanation({
    solvable: false,
    limitation: '题目缺少图形，无法确定图形关系。',
    given: [],
    formulas: [],
    steps: [],
    verification: [],
    commonMistakes: [],
    finalAnswer: { text: '无法确定' },
    answerCheck: { status: 'reference_incomplete', note: '参考答案不完整' },
    knowledgePoints: [],
  })
  const h = makeHarness(() => JSON.stringify(raw))
  try {
    const res = await h.ai.explainQuestion({
      spaceId: h.spaceId,
      question: { content: '图中角是多少？', type: 'calculation', options: [] },
    })
    assert.equal(res.data.schemaVersion, 1)
    assert.equal(res.data.solvable, false)
    assert.match(res.data.limitation, /缺少图形/)
    assert.deepEqual(res.data.steps, [])
    assert.deepEqual(res.data.knowledgePoints, [])
    assert.equal(res.data.answerCheck.status, 'reference_incomplete')
    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.ok(h.streamCalls[0].maxTokens >= 8000 && h.streamCalls[0].maxTokens <= 16000)
  } finally {
    h.cleanup()
  }
})

test('explainQuestion repairs one invalid structure but throws AI_FAILED when invalid persists', async () => {
  const badFormulaRef = validExplanation({
    steps: [
      { title: '第一步', what: '说明', why: '理由', math: ['$x+1=2$'], result: '结果', formulaIds: ['unknown-formula'] },
      { title: '第二步', what: '说明', why: '理由', math: ['$x=1$'], result: '结果' },
      { title: '第三步', what: '说明', why: '理由', math: ['$x=1$'], result: '结果' },
    ],
  })
  const good = validExplanation()
  const repaired = makeHarness((_options, index) => JSON.stringify(index === 0 ? badFormulaRef : good))
  try {
    const res = await repaired.ai.explainQuestion({
      spaceId: repaired.spaceId, question: { content: '解方程', type: 'numeric', options: [] },
    })
    assert.equal(res.data.schemaVersion, 1)
    assert.equal(res.data.steps.length, 3)
    assert.equal(repaired.streamCalls.length, 2, 'callJson repairs one validation failure')
    const jobs = readJobs(repaired.store, repaired.spaceId)
    assert.equal(jobs.length, 2)
    assert.equal(jobs[0].status, 'failed')
    assert.equal(jobs[1].status, 'done')
    assert.equal(res.jobId, jobs[1].id)
  } finally {
    repaired.cleanup()
  }

  const noMath = validExplanation({
    steps: validExplanation().steps.map(step => ({ ...step, math: [] })),
    verification: [{ method: '复核', text: '只做文字核验' }],
    finalAnswer: { text: 'x=1' },
  })
  const failed = makeHarness(() => JSON.stringify(noMath))
  try {
    let caught
    try {
      await failed.ai.explainQuestion({
        spaceId: failed.spaceId, question: { content: '解方程 x+1=2', type: 'calculation', options: [] },
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(failed.streamCalls.length, 2, 'one repair attempt, then fail on persistent invalid output')
    const jobs = readJobs(failed.store, failed.spaceId)
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every(job => job.status === 'failed'))
    assert.equal(jobs[1].result?.ok, false)
  } finally {
    failed.cleanup()
  }
})

test('classifyWrongKnowledge normalizes aliases, filters generic/duplicate points and keeps low confidence', async () => {
  const raw = {
    results: [
      {
        id: 'q1',
        points: [
          {
            title: '一元二次方程的判别式', summary: '判别式决定实根个数', aliases: ['判别式', 'Δ'],
            role: 'primary', confidence: 1.4, evidence: '题面要求判断根的情况',
          },
          { title: '判别式', aliases: ['一元二次方程的判别式'], role: 'secondary', confidence: 0.7, summary: '同义重复' },
          { title: '韦达定理', summary: '根与系数关系', aliases: ['根与系数关系'], role: 'primary', confidence: 0.6, evidence: '解题用了两根和' },
          { title: '数学', role: 'primary', confidence: 0.9 },
          { title: '粗心', role: 'secondary', confidence: 0.5 },
          { title: '配方法', summary: '通过配方求根', role: 'secondary', confidence: -0.2 },
          { title: '公式法', role: 'secondary', confidence: 0.9, aliases: ['韦达定理'] },
          { title: '求根公式', summary: '第四个有效点应被截掉', role: 'secondary', confidence: 0.8 },
        ],
      },
      {
        id: 'q2',
        points: [
          { title: '函数单调性', summary: '判断增减关系', aliases: ['单调性'], role: 'secondary', confidence: 0.4 },
          { title: '错误角色', role: 'main', confidence: 0.9 },
        ],
      },
      { id: 'q3', points: [] },
      { id: 'ghost', points: [{ title: '未知题目点', role: 'primary', confidence: 0.9 }] },
      { id: 'q1', points: [{ title: '重复结果', role: 'primary', confidence: 0.9 }] },
    ],
  }
  const h = makeHarness(() => JSON.stringify(raw))
  try {
    const res = await h.ai.classifyWrongKnowledge({
      spaceId: h.spaceId, batchId: 'batch-knowledge', runId: 'run-knowledge',
      items: [
        {
          id: 'q1', content: '判断方程 x²-3x+2=0 的根', type: 'single',
          options: [{ key: 'A', text: '两个不等实根' }, { key: 'B', text: '没有实根' }],
          answerText: '略', reference: { choice: 'A' }, rubric: '看判别式符号', explanation: 'Δ=1>0',
          studentAnswer: { choice: 'B' }, feedback: '选错', subject: '数学', tags: ['方程'],
        },
        {
          id: 'q2', content: '判断函数单调性', type: 'short', options: [], answerText: '增函数',
          explanation: '导数大于 0', studentAnswer: '减函数', feedback: '方向相反',
        },
        { id: 'q3', content: '无明显知识点的题', type: 'essay', options: [] },
      ],
    })
    assert.deepEqual(res.data.map(row => row.id), ['q1', 'q2', 'q3'])
    const q1 = res.data.find(row => row.id === 'q1')
    assert.deepEqual(q1.points.map(p => p.title), ['一元二次方程的判别式', '韦达定理', '配方法'])
    assert.deepEqual(q1.points.map(p => p.role), ['primary', 'secondary', 'secondary'])
    assert.equal(q1.points[0].confidence, 1)
    assert.deepEqual(q1.points[0].aliases, ['判别式', 'Δ'])
    assert.equal(q1.points[0].evidence, '题面要求判断根的情况')
    assert.equal(q1.points[2].confidence, 0, 'negative confidence is clamped')
    const q2 = res.data.find(row => row.id === 'q2')
    assert.equal(q2.points.length, 1)
    assert.equal(q2.points[0].role, 'secondary', 'no primary point is allowed')
    assert.equal(q2.points[0].confidence, 0.4)
    assert.deepEqual(q2.points[0].aliases, ['单调性'])
    assert.deepEqual(res.data.find(row => row.id === 'q3').points, [])

    assert.equal(h.streamCalls.length, 1)
    assert.equal(h.resolveCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].reasoningEffort, 'off')
    assert.equal(h.streamCalls[0].maxTokens, 3000)
    assert.equal(h.selection.reasoningEffort, 'max')
    const prompt = h.streamCalls[0].messages[0].content[0].text
    assert.match(prompt, /"answerText":"略"/)
    assert.match(prompt, /"reference":\{"choice":"A"\}/)
    assert.match(prompt, /"rubric":"看判别式符号"/)
    assert.match(h.streamCalls[0].system, /必须继续读取 reference、rubric、explanation/)
    assert.match(h.streamCalls[0].system, /粗心/)
    assert.match(h.streamCalls[0].system, /最多 1 个/)

    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].kind, 'question.knowledge_classify')
    assert.match(jobs[0].summary, /归类错题知识点/)
    assert.equal(jobs[0].batch_id, 'batch-knowledge')
    assert.equal(jobs[0].run_id, 'run-knowledge')
    assert.equal(jobs[0].status, 'done')
    assert.equal(jobs[0].params.reasoningEffort, 'off')
    assert.equal(jobs[0].params.maxTokens, 3000)
    assert.equal(res.jobId, jobs[0].id)
  } finally {
    h.cleanup()
  }
})

test('classifyWrongKnowledge throws AI_FAILED when no valid point survives', async () => {
  const raw = {
    results: [
      {
        id: 'q1',
        points: [
          { title: '高等数学', role: 'primary', confidence: 0.9 },
          { title: '计算失误', role: 'secondary', confidence: 0.8 },
          { title: '错误角色', role: 'main', confidence: 0.9 },
        ],
      },
      { id: 'ghost', points: [{ title: '未知题目', role: 'primary', confidence: 0.9 }] },
    ],
  }
  const h = makeHarness(() => JSON.stringify(raw))
  try {
    let caught
    try {
      await h.ai.classifyWrongKnowledge({
        spaceId: h.spaceId,
        items: [{ id: 'q1', content: '题目', type: 'single', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] }],
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LearnError)
    assert.equal(caught.code, 'AI_FAILED')
    assert.equal(h.streamCalls.length, 2, 'callJson repairs once, then rejects the all-invalid result')
    const jobs = readJobs(h.store, h.spaceId)
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every(job => job.status === 'failed'))
  } finally {
    h.cleanup()
  }
})
