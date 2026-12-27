import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const page = name => fs.readFileSync(path.join(clientDir, 'pages', name), 'utf8')

test('questionOrigin labels original imports as 原题 and generated variants as AI 生成', () => {
  const bank = page('Bank.tsx')
  assert.match(bank, /function questionOrigin\(question: Pick<Question, 'aiGenerated' \| 'source'>\)/)
  assert.match(bank, /const ai = Boolean\(question\.aiGenerated\) \|\| question\.source\?\.kind === 'ai'/)
  assert.match(bank, /label: 'AI 生成'[\s\S]*detail: 'AI 生成或 AI 生成的相似题\/变式，不是原始题目'/)
  assert.match(bank, /label: '原题'[\s\S]*detail: '原题：手动录入、导入资料或会话录入；AI 仅用于识读\/整理，不改变原题来源'/)
  assert.doesNotMatch(bank, /AI 生成或 AI 提取的题目/)
  assert.doesNotMatch(bank, /不是 AI 生成的变式/)
})

test('the bank keeps AI filtering backend-driven and never badges original imports as AI-generated', () => {
  const bank = page('Bank.tsx')
  const quiz = page('Quiz.tsx')
  assert.match(bank, /\{ value: 'ai', label: 'AI 生成' \}/)
  assert.match(bank, /view: bankTab/)
  assert.match(bank, /const origin = questionOrigin\(question\)/)
  assert.doesNotMatch(bank, /items\.filter\([^)]*aiGenerated/)
  assert.match(quiz, /question\.aiGenerated && <Badge tone="ai" icon="sparkles">AI 生成<\/Badge>/)
  assert.match(quiz, /item\.aiGenerated && <Badge tone="ai" icon="sparkles">AI 生成<\/Badge>/)
  assert.doesNotMatch(quiz, /source\?\.kind === 'ai'/)
})

test('the confirm toast only calls an AI-generated question AI-generated', () => {
  const bank = page('Bank.tsx')
  assert.match(bank, /origin\.ai \? '已确认采用这道 AI 生成的题目，可用于测验。' : '已确认采用这道题目，可用于测验。'/)
})

test('a generated variant shows its original-question id with the correct explanation', () => {
  const bank = page('Bank.tsx')
  assert.match(bank, /<dt>原题 ID<\/dt>/)
  assert.doesNotMatch(bank, /<dt>父题 ID<\/dt>/)
  assert.match(bank, /<code className="dsl-bank-parent-id">\{question\.parentQuestionId\}<\/code>/)
  assert.match(bank, /由 AI 根据原题生成的相似题\/变式/)
})
