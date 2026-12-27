import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-quiz-variants-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const ai = new LearnAI({ get: () => undefined }, store, dir)
  return {
    ai, store, dir,
    cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

function numericVariant(content, extra = {}) {
  return {
    content, type: 'numeric', options: [], answer: { value: 1 }, answerText: '1',
    explanation: '解析', difficulty: 2, subject: '数学', tags: [], ...extra,
  }
}

function queueCallJson(ai, batches) {
  const calls = []
  ai.callJson = async (opts) => {
    calls.push(opts)
    const raw = batches[Math.min(calls.length - 1, batches.length - 1)]
    const data = opts.validate({ questions: raw })
    return { data, jobId: `job-${calls.length}` }
  }
  return calls
}

function baseInput(overrides = {}) {
  return {
    spaceId: 'space-variants',
    config: { count: 2, timeLimitSec: 0, mode: 'smart', subject: '数学' },
    need: 2,
    seeds: [],
    ...overrides,
  }
}

test('generateQuizVariants enforces target subject and easy difficulty, then refills the quota', async () => {
  const h = makeEnv()
  try {
    const calls = queueCallJson(h.ai, [
      [
        numericVariant('错科目题', { subject: 'Physics', difficulty: 2 }),
        numericVariant('难度越界题', { subject: 'Math', difficulty: 5 }),
        numericVariant('合格变式一', { subject: ' math ', difficulty: 2 }),
      ],
      [numericVariant('合格变式二', { subject: '', difficulty: 1 })],
    ])
    const res = await h.ai.generateQuizVariants(baseInput({
      subject: 'Math',
      difficulty: 'easy',
      config: { count: 2, timeLimitSec: 0, mode: 'smart', subject: 'Math', difficulty: 'easy' },
      typePlan: [{ type: 'numeric', count: 2 }],
    }))
    assert.equal(res.data.length, 2)
    assert.deepEqual(res.data.map(q => q.content), ['合格变式一', '合格变式二'])
    assert.equal(res.data[0].subject, 'math', 'comparison is trim/case-insensitive and preserves candidate casing')
    assert.equal(res.data[1].subject, 'Math', 'blank candidate subject falls back to the resolved target subject')
    for (const q of res.data) {
      assert.equal(q.answerSource, 'ai_generated')
      assert.equal(q.answerStatus, 'ready')
      assert.equal(q.status, 'active')
      assert.equal(q.aiGenerated, true)
      assert.equal(q.source?.kind, 'ai')
    }
    assert.equal(calls.length, 2, 'invalid candidates must not consume the numeric quota')
    assert.match(calls[0].input, /^请生成 2 道新题，科目：Math。/)
    assert.match(calls[0].input, /目标科目：Math/)
    assert.match(calls[0].input, /easy（难度 ≤ 2\.5）/)
    assert.match(calls[0].system, /subject 必须为「Math」/)
    assert.match(calls[1].input, /^请生成 1 道新题，科目：Math。/)
  } finally {
    h.cleanup()
  }
})

test('generateQuizVariants applies the medium and hard difficulty bands', async () => {
  for (const [target, acceptedDifficulty, rejectedDifficulty] of [
    ['medium', 3, 4],
    ['hard', 4, 3],
  ]) {
    const h = makeEnv()
    try {
      queueCallJson(h.ai, [[
        numericVariant('越界题', { difficulty: rejectedDifficulty }),
        numericVariant('合格题', { difficulty: acceptedDifficulty }),
      ]])
      const res = await h.ai.generateQuizVariants(baseInput({
        subject: '数学', difficulty: target, need: 1,
        config: { count: 1, timeLimitSec: 0, mode: 'smart', subject: '数学', difficulty: target },
        typePlan: [{ type: 'numeric', count: 1 }],
      }))
      assert.deepEqual(res.data.map(q => q.content), ['合格题'])
      assert.equal(res.data[0].difficulty, acceptedDifficulty)
    } finally {
      h.cleanup()
    }
  }
})

test('generateQuizVariants rejects unknown raw types instead of coercing to short, while retaining legal aliases', async () => {
  const h = makeEnv()
  try {
    const calls = queueCallJson(h.ai, [[
      {
        content: '伪造题型变式', type: 'proof', options: [], answer: { reference: '伪造' },
        answerText: '伪造', explanation: '解析', difficulty: 2, subject: '数学',
      },
      {
        content: '合法简答变式', type: 'short', options: [], answer: { reference: '参考答案' },
        answerText: '参考答案', explanation: '解析', difficulty: 2, subject: '数学',
      },
    ]])
    const shortRes = await h.ai.generateQuizVariants(baseInput({
      subject: '数学', need: 1,
      config: { count: 1, timeLimitSec: 0, mode: 'smart', subject: '数学' },
      typePlan: [{ type: 'short', count: 1 }],
    }))
    assert.deepEqual(shortRes.data.map(q => q.content), ['合法简答变式'])
    assert.equal(calls.length, 1)
    assert.equal(shortRes.data[0].type, 'short')
  } finally {
    h.cleanup()
  }

  const alias = makeEnv()
  try {
    queueCallJson(alias.ai, [[
      {
        content: '单选别名变式', type: 'single-choice',
        options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }],
        answer: { choice: 'A' }, answerText: 'A', explanation: '解析',
        difficulty: 2, subject: '数学',
      },
    ]])
    const res = await alias.ai.generateQuizVariants(baseInput({
      subject: '数学', need: 1,
      config: { count: 1, timeLimitSec: 0, mode: 'smart', subject: '数学' },
      typePlan: [{ type: 'single', count: 1 }],
    }))
    assert.equal(res.data.length, 1)
    assert.equal(res.data[0].type, 'single')
  } finally {
    alias.cleanup()
  }
})

test('generateQuizVariants deduplicates seed originals and prior variants by fingerprint normalization without consuming quota', async () => {
  const h = makeEnv()
  try {
    const calls = queueCallJson(h.ai, [
      [
        numericVariant('原始题: 1+1 = ?', { subject: '数学', difficulty: 2 }),
        numericVariant('合格变式A。', { subject: '数学', difficulty: 2 }),
      ],
      [
        numericVariant(' 合格变式a！！！', { subject: '数学', difficulty: 2 }),
        numericVariant('合格变式B。', { subject: '数学', difficulty: 2 }),
      ],
    ])
    const res = await h.ai.generateQuizVariants(baseInput({
      subject: '数学', need: 2,
      seeds: [{ content: '原始题：1+1=？。', subject: '数学' }],
      typePlan: [{ type: 'numeric', count: 2 }],
    }))
    assert.equal(res.data.length, 2)
    assert.deepEqual(res.data.map(q => q.content), ['合格变式A。', '合格变式B。'])
    assert.equal(calls.length, 2, 'duplicates in batch 1 and batch 2 must leave quota to refill')
    assert.match(calls[1].input, /以下题目已生成，请勿重复/)
  } finally {
    h.cleanup()
  }
})

test('generateQuizVariants ignores forged model parent ids and uses only the verified seedParent fallback', async () => {
  const withParent = makeEnv()
  try {
    queueCallJson(withParent.ai, [[numericVariant('有父题变式', { parentQuestionId: 'forged-parent' })]])
    const res = await withParent.ai.generateQuizVariants(baseInput({
      subject: '数学', need: 1, seedParent: 'verified-parent',
      config: { count: 1, timeLimitSec: 0, mode: 'smart', subject: '数学' },
      typePlan: [{ type: 'numeric', count: 1 }],
    }))
    assert.equal(res.data[0].parentQuestionId, 'verified-parent')
  } finally {
    withParent.cleanup()
  }

  const withoutParent = makeEnv()
  try {
    queueCallJson(withoutParent.ai, [[numericVariant('无父题变式', { parentQuestionId: 'ghost-parent' })]])
    const res = await withoutParent.ai.generateQuizVariants(baseInput({
      subject: '数学', need: 1,
      config: { count: 1, timeLimitSec: 0, mode: 'smart', subject: '数学' },
      typePlan: [{ type: 'numeric', count: 1 }],
    }))
    assert.equal(res.data[0].parentQuestionId, undefined)
  } finally {
    withoutParent.cleanup()
  }
})
