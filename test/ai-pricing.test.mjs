import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { calculateAiCost, isPeakAiTime, normalizeAiModelId, resolveAiModelId, roundAiCost } from '../src/shared/ai-pricing.ts'

const M = 1_000_000

test('AI pricing uses Beijing weekday peak windows and idle weekends/boundaries', () => {
  // 2026-12-28 is a Monday in Beijing; 2026-12-27 is Sunday.
  assert.equal(isPeakAiTime('2026-12-28T00:59:00.000Z'), false) // 08:59
  assert.equal(isPeakAiTime('2026-12-28T01:00:00.000Z'), true) // 09:00
  assert.equal(isPeakAiTime('2026-12-28T03:59:00.000Z'), true) // 11:59
  assert.equal(isPeakAiTime('2026-12-28T04:00:00.000Z'), false) // 12:00
  assert.equal(isPeakAiTime('2026-12-28T06:00:00.000Z'), true) // 14:00
  assert.equal(isPeakAiTime('2026-12-28T09:59:00.000Z'), true) // 17:59
  assert.equal(isPeakAiTime('2026-12-28T10:00:00.000Z'), false) // 18:00
  assert.equal(isPeakAiTime('2026-12-27T02:00:00.000Z'), false) // Sunday 10:00
  assert.equal(isPeakAiTime('2026-12-26T02:00:00.000Z'), false) // Saturday 10:00
})

test('AI pricing applies model, cache-hit/cache-write/miss/output prices and unknown-model fallback', () => {
  const usage = { inputTokens: M, cacheWriteTokens: M, cacheReadTokens: M, outputTokens: M }
  const flashIdle = '2026-12-27T02:00:00.000Z'
  const flashPeak = '2026-12-28T02:00:00.000Z'
  assert.equal(calculateAiCost('deepseek-flash', flashIdle, usage), 6.02)
  assert.equal(calculateAiCost('provider/deepseek-v4-flash', flashPeak, usage), 12.04)
  assert.equal(calculateAiCost('provider/deepseek-v4-pro', flashIdle, usage), 22.65)
  assert.equal(calculateAiCost('deepseek-v4-pro', flashPeak, usage), 45.3)
  assert.equal(calculateAiCost('some/unknown-model', flashIdle, usage), 6.02)
  assert.equal(calculateAiCost('deepseek-v4-pro-20260101', flashIdle, usage), 22.65)
  assert.equal(calculateAiCost('provider/deepseek-v4-pro-20260101', flashPeak, usage), 45.3)
  assert.equal(calculateAiCost('deepseek-v4-flash-20260101', flashPeak, usage), 12.04)
  assert.equal(calculateAiCost('deepseek-flash-20260101', flashIdle, usage), 6.02)
  assert.equal(calculateAiCost('deepseek-flash-v4', flashIdle, usage), 6.02)
  assert.equal(calculateAiCost('provider/deepseek-v4-pro', flashIdle, null), 0)
  assert.equal(calculateAiCost('deepseek-flash', flashIdle, {}), 0)
  assert.equal(normalizeAiModelId('Provider/DeepSeek-V4-Pro'), 'deepseek-v4-pro')
  assert.equal(resolveAiModelId('provider/deepseek-v4-pro-20260101'), 'deepseek-v4-pro')
  assert.equal(resolveAiModelId('deepseek-v4-flash-20260601'), 'deepseek-v4-flash')
  assert.equal(resolveAiModelId('deepseek-flash-20260101'), 'deepseek-flash')
  assert.equal(resolveAiModelId('unknown/model-20260101'), 'deepseek-flash')
  assert.equal(roundAiCost(0.0001234567, 6), 0.000123)
})

test('getAiBudgetInfo aggregates today token usage and estimated CNY cost with new fields only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-pricing-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  try {
    const space = store.ensureDefaultSpace()
    const job1 = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', model: 'provider/deepseek-v4-pro' })
    const usage1 = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 100, totalTokens: 1800 }
    store.updateAiJob(job1.id, { status: 'done', usage: usage1 })
    const created1 = store.getAiJob(job1.id).createdAt
    const job2 = store.createAiJob({ spaceId: space.id, kind: 'import.analyze', model: 'deepseek-v4-flash' })
    store.updateAiJob(job2.id, { status: 'done' })
    const job3 = store.createAiJob({ spaceId: space.id, kind: 'manual.test', model: 'unknown/model-x' })
    const usage3 = { inputTokens: 2000, outputTokens: 1000 }
    store.updateAiJob(job3.id, { status: 'failed', usage: usage3 })
    const created3 = store.getAiJob(job3.id).createdAt
    const budget = store.getAiBudgetInfo()
    assert.equal(budget.usedToday, 3)
    assert.equal(budget.runningToday, 0)
    assert.equal(budget.failedToday, 1)
    assert.equal(budget.inputTokens, 3000)
    assert.equal(budget.outputTokens, 1500)
    assert.equal(budget.cacheReadTokens, 200)
    assert.equal(budget.cacheWriteTokens, 100)
    assert.equal(budget.totalTokens, 1800 + 3000)
    assert.equal(budget.estimatedCost, roundAiCost(
      calculateAiCost('provider/deepseek-v4-pro', created1, usage1)
      + calculateAiCost('unknown/model-x', created3, usage3), 6))
    assert.ok(budget.estimatedCost > 0)
    assert.equal(Object.hasOwn(budget, 'dailyLimit'), false)
    assert.equal(Object.hasOwn(budget, 'remainingToday'), false)
    assert.ok(budget.resetAt)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
