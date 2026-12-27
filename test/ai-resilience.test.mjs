import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore, LearnError } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-ai-resilience-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const ctx = { get: () => undefined }
  const ai = new LearnAI(ctx, store, dir)
  const service = new LearnService(ctx, store, dir)
  service.ai = ai
  return { dir, store, ctx, ai, service, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const numericVariant = (call, index) => ({
  content: `分批变式 ${call}-${index}`, type: 'numeric', options: [],
  answer: { value: index + 1 }, answerText: String(index + 1), explanation: '测试',
  difficulty: 2, subject: '数学', tags: [], knowledgeTitles: [],
})

test('generateQuizVariants batches up to 12, keeps quota across batches and preserves partial output on a failed batch', async () => {
  const { store, ai, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    let call = 0
    const batchSizes = []
    ai.callJson = async (opts) => {
      call += 1
      if (call === 2) throw new LearnError('AI_FAILED', '模拟第二批模型失败')
      const plan = [...opts.input.matchAll(/(single|multiple|true_false|fill|numeric|short|calculation|essay) (\d+) 道/g)]
        .map(m => ({ type: m[1], count: Number(m[2]) }))
      const needMatch = opts.input.match(/请生成 (\d+) 道新题/)
      const count = Number(needMatch?.[1] ?? 0)
      batchSizes.push(count)
      const questions = []
      if (plan.length > 0) {
        for (const item of plan) {
          for (let i = 0; i < item.count; i++) {
            const base = { content: `配额变式 ${call}-${item.type}-${i}`, type: item.type, options: [], answerText: '答案', explanation: '测试', difficulty: 2, subject: '数学', tags: [], knowledgeTitles: [] }
            if (item.type === 'numeric') questions.push({ ...base, answer: { value: i + 1, type: 'numeric' } })
            else if (item.type === 'fill') questions.push({ ...base, answer: { accepted: [`答案${i}`], type: 'fill' } })
            else questions.push({ ...base, answer: { reference: `参考 ${i}`, type: item.type } })
          }
        }
      } else {
        for (let i = 0; i < count; i++) questions.push(numericVariant(call, i))
      }
      const data = opts.validate({ questions })
      return { data, jobId: `job-${call}` }
    }
    const result = await ai.generateQuizVariants({
      spaceId: space.id, config: { count: 60, timeLimitSec: 0, mode: 'smart', subject: '数学' }, need: 60, seeds: [],
      typePlan: [{ type: 'numeric', count: 20 }, { type: 'fill', count: 20 }, { type: 'short', count: 20 }],
    })
    assert.equal(result.data.length, 60)
    assert.equal(new Set(result.data.map(q => q.content)).size, 60)
    assert.deepEqual(
      ['numeric', 'fill', 'short'].map(type => result.data.filter(q => q.type === type).length),
      [20, 20, 20],
    )
    assert.ok(batchSizes.every(n => n > 0 && n <= 12))
    assert.ok(batchSizes.length >= 5)
    assert.ok(result.warnings?.some(w => /第 2 批变式生成失败/.test(w)))
    assert.equal(result.jobId, 'job-1')
  } finally { cleanup() }
})

test('generateQuizVariants without a type plan also supports 60 questions in bounded batches', async () => {
  const { store, ai, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    let call = 0
    const sizes = []
    ai.callJson = async (opts) => {
      call += 1
      const count = Number(opts.input.match(/请生成 (\d+) 道新题/)?.[1] ?? 0)
      sizes.push(count)
      const data = opts.validate({ questions: Array.from({ length: count }, (_, i) => numericVariant(call, i)) })
      return { data, jobId: `job-${call}` }
    }
    const result = await ai.generateQuizVariants({
      spaceId: space.id, config: { count: 60, timeLimitSec: 0, mode: 'smart', subject: '数学' }, need: 60, seeds: [],
    })
    assert.equal(result.data.length, 60)
    assert.equal(new Set(result.data.map(q => q.content)).size, 60)
    assert.deepEqual(sizes, [12, 12, 12, 12, 12])
  } finally { cleanup() }
})

test('quizzes.submit keeps a fatal partial grading result and persists a bounded report warning', async () => {
  const { store, ai, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const q1 = store.createQuestion({ spaceId: space.id, content: '主观题一', type: 'essay', answer: { type: 'essay', reference: '略' } })
    const q2 = store.createQuestion({ spaceId: space.id, content: '主观题二', type: 'essay', answer: { type: 'essay', reference: '略' } })
    const quiz = store.createQuiz(space.id, { count: 2, timeLimitSec: 0, mode: 'smart' }, { questionIds: [q1.id, q2.id] })
    let calls = 0
    ai.callJson = async (opts) => {
      calls += 1
      if (calls === 1) return { data: opts.validate({ score: 0.8, feedback: '步骤完整', errorTags: [] }), jobId: 'grade-1' }
      throw new LearnError('AI_OUTPUT_TRUNCATED', '模型输出被截断：finish.kind=max-tokens')
    }
    const submitted = await service.dispatch('quizzes.submit', {
      spaceId: space.id, id: quiz.id,
      submission: { answers: { [q1.id]: { text: '作答一' }, [q2.id]: { text: '作答二' } } },
    })
    const first = submitted.results.find(r => r.questionId === q1.id)
    const second = submitted.results.find(r => r.questionId === q2.id)
    assert.equal(first.gradedBy, 'ai')
    assert.equal(first.score, 0.8)
    assert.equal(second.gradedBy, 'pending')
    assert.equal(submitted.report.pendingCount, 1)
    assert.match(submitted.report.headline, /批改提示/)
    assert.match(submitted.report.headline, /AI 批改中断/)
    assert.match(submitted.report.headline, /仍有 1 道待批改/)
    const refreshed = await service.dispatch('quizzes.get', { spaceId: space.id, id: quiz.id })
    assert.equal(refreshed.results.find(r => r.questionId === q1.id).gradedBy, 'ai')
    assert.match(refreshed.report.headline, /批改提示/)
    assert.ok(store.listAudit(space.id, 20).some(a => a.kind === 'ai.warning' && a.entityId === quiz.id))
  } finally { cleanup() }
})

test('a non-fatal grading failure stays pending with a visible reason while later items still grade', async () => {
  const { store, ai, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const questions = [1, 2, 3].map(n => store.createQuestion({
      spaceId: space.id, content: `主观题 ${n}`, type: 'essay', answer: { type: 'essay', reference: '略' },
    }))
    const quiz = store.createQuiz(space.id, { count: 3, timeLimitSec: 0, mode: 'smart' }, { questionIds: questions.map(q => q.id) })
    let calls = 0
    ai.callJson = async (opts) => {
      calls += 1
      if (calls === 2) throw new LearnError('AI_FAILED', '模型返回的 JSON 无法解析')
      return { data: opts.validate({ score: 0.75, feedback: '有效作答', errorTags: [] }), jobId: `grade-${calls}` }
    }
    const submitted = await service.dispatch('quizzes.submit', {
      spaceId: space.id, id: quiz.id,
      submission: { answers: Object.fromEntries(questions.map(q => [q.id, { text: '作答' }])) },
    })
    assert.equal(calls, 3)
    assert.equal(submitted.results[0].gradedBy, 'ai')
    assert.equal(submitted.results[1].gradedBy, 'pending')
    assert.equal(submitted.results[2].gradedBy, 'ai')
    assert.equal(submitted.report.pendingCount, 1)
    assert.match(submitted.report.headline, /第 2 题 AI 批改失败/)
    assert.match(submitted.report.headline, /JSON 无法解析/)
  } finally { cleanup() }
})

test('generateHandout records explicit truncated coverage metadata, visible source note and prompt warning', async () => {
  const { store, ai, service, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    store.setActiveTag('数学')
    for (let i = 1; i <= 5; i++) {
      store.createKnowledgeDoc({
        spaceId: space.id, title: `超长资料 ${i}`, kind: 'text', tags: ['数学'],
        text: `第${i}份资料开头。` + '资料正文。'.repeat(2600) + `第${i}份资料结尾。`,
      })
    }
    let captured
    ai.generateHandout = async (input) => {
      captured = input
      return { jobId: 'handout-job', data: { title: '覆盖测试讲义', markdown: '# 覆盖测试讲义\n\n' + '讲义正文。'.repeat(60) } }
    }
    const handout = await service.dispatch('knowledge.generateHandout', { spaceId: space.id, title: '覆盖测试讲义' })
    assert.ok(captured.corpus.length <= 30000, `corpus length ${captured.corpus.length}`)
    assert.equal(captured.coverage.truncated, true)
    assert.equal(captured.coverage.totalDocs, 5)
    assert.ok(captured.coverage.includedDocs < 5)
    assert.equal(captured.coverage.omittedTitles.length, 1)
    assert.match(captured.coverage.omittedTitles[0], /^超长资料 [1-5]$/)
    assert.equal(handout.source.truncated, true)
    assert.ok(Array.isArray(handout.source.omittedSources) && handout.source.omittedSources.length === 1)
    assert.equal(handout.meta.truncated, true)
    assert.equal(handout.meta.omittedSources.length, 1)
    assert.equal(handout.meta.includedDocIds.length, captured.coverage.includedDocs)
    assert.match(String(handout.source.note), /覆盖不完整/)
    assert.match(String(handout.source.note), /4\/5 份资料/)
    assert.match(handout.text, /^> \*\*覆盖提示\*\*/)
    assert.equal(handout.text.includes('讲义正文。'), true)
  } finally { cleanup() }
})

test('analyzeTurn reports input truncation, clips output to the advertised limits and records audit/job warnings', async () => {
  const { store, ai, ctx, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const warnings = []
    ctx.logger = { warn: (message) => warnings.push(message) }
    const job = store.createAiJob({ spaceId: space.id, kind: 'session.organize', summary: '整理会话中的知识点' })
    let capturedInput = ''
    ai.callJson = async (opts) => {
      capturedInput = opts.input
      const data = opts.validate({
        nodes: [{ title: '极限', kind: 'concept', summary: '摘要'.repeat(200), contentMarkdown: '正文'.repeat(700) }],
        edges: [],
      })
      return { data, jobId: job.id }
    }
    const result = await ai.analyzeTurn({
      spaceId: space.id, sessionId: 'sess-long', sessionTitle: '长会话',
      text: `开头-${'中间内容'.repeat(4000)}-结尾`, turn: 2,
    })
    assert.ok(capturedInput.split('本轮内容：\n')[1].length <= 12500)
    assert.ok(result.warnings?.some(w => /超过 12500 字上限/.test(w)))
    assert.ok(result.warnings?.some(w => /单节点上限/.test(w)))
    assert.equal(result.data.warnings.length, result.warnings.length)
    assert.equal(result.data.nodes[0].summary.length, 240)
    assert.equal(result.data.nodes[0].contentMarkdown.length, 1000)
    const savedJob = store.getAiJob(job.id)
    assert.match(savedJob.summary, /有警告|警告|超过/)
    assert.match(savedJob.summary, /超过 12500|单节点上限/)
    const audit = store.listAudit(space.id, 20).find(a => a.kind === 'ai.warning')
    assert.ok(audit)
    assert.equal(audit.entityId, 'sess-long')
    assert.ok(warnings.length > 0)
  } finally { cleanup() }
})

test('analyzeTurn failures leave an audit warning and a logger warning', async () => {
  const { store, ai, ctx, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    const logs = []
    ctx.logger = { warn: (message) => logs.push(message) }
    ai.callJson = async () => { throw new LearnError('AI_FAILED', '模型通道故障') }
    await assert.rejects(
      () => ai.analyzeTurn({ spaceId: space.id, sessionId: 'sess-fail', text: '一轮会话内容'.repeat(20) }),
      /模型通道故障/,
    )
    const audit = store.listAudit(space.id, 20).find(a => a.kind === 'ai.warning')
    assert.ok(audit)
    assert.match(audit.summary, /会话知识点整理失败/)
    assert.match(audit.summary, /模型通道故障/)
    assert.ok(logs.some(line => /模型通道故障/.test(line)))
  } finally { cleanup() }
})

test('legacy knowledge.generateQuestions RPC is disabled in favor of the Import Center', async () => {
  const { service, cleanup } = makeEnv()
  try {
    const boot = await service.dispatch('app.bootstrap', {})
    await assert.rejects(
      () => service.dispatch('knowledge.generateQuestions', { spaceId: boot.spaces[0].id, id: 'doc-legacy' }),
      error => error?.code === 'IMPORT_CENTER_ONLY' && /导入中心/.test(error.message),
    )
  } finally { cleanup() }
})

test('answer matching validators reject incomplete id coverage so the model can repair', async () => {
  const { store, ai, cleanup } = makeEnv()
  try {
    const space = store.ensureDefaultSpace()
    ai.callJson = async (opts) => {
      const data = opts.validate({ matches: [{ questionId: 'q1', keyIndex: 0, confidence: 1 }] })
      return { data, jobId: 'match-job' }
    }
    await assert.rejects(
      () => ai.matchAnswerKeys({
        spaceId: space.id, sourceName: '答案.md',
        questions: [
          { id: 'q1', content: '题一', type: 'single', options: [{ key: 'A', text: '1' }] },
          { id: 'q2', content: '题二', type: 'single', options: [{ key: 'A', text: '1' }] },
        ],
        keys: [{ key: 'k1', label: '1', answer: { choice: 'A' }, answerText: 'A' }],
      }),
      /缺少这些题目的匹配结果/,
    )
    ai.callJson = async (opts) => {
      const data = opts.validate({ matches: [{ id: 'i1', found: false, confidence: 0 }] })
      return { data, jobId: 'kb-match-job' }
    }
    await assert.rejects(
      () => ai.matchKnowledgeAnswers({
        spaceId: space.id,
        items: [
          { id: 'i1', question: { id: 'i1', content: '题一', type: 'single', options: [] }, candidates: [] },
          { id: 'i2', question: { id: 'i2', content: '题二', type: 'single', options: [] }, candidates: [] },
        ],
      }),
      /缺少这些题目的匹配结果/,
    )
  } finally { cleanup() }
})
