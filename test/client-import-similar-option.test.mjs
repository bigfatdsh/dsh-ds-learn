import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const importSource = fs.readFileSync(path.join(here, '..', 'src', 'client', 'pages', 'Import.tsx'), 'utf8')
const apiSource = fs.readFileSync(path.join(here, '..', 'src', 'client', 'api.ts'), 'utf8')
const rpcSource = fs.readFileSync(path.join(here, '..', 'src', 'shared', 'rpc.ts'), 'utf8')

test('import preview offers an opt-out for AI similar questions', () => {
  assert.match(importSource, /const \[generateAiSimilar, setGenerateAiSimilar\] = React\.useState\(true\)/)
  assert.match(importSource, /同时生成 AI 相似题/)
  assert.match(importSource, /不勾选时只做分类与缺答案 AI 补全，不生成相似题/)
  assert.match(importSource, /checked=\{generateAiSimilar\}/)
  assert.match(importSource, /setGenerateAiSimilar\(true\)/)
  assert.match(importSource, /setGenerateAiSimilar\(true\); setPreviewOpen\(true\)/)
})

test('the commit request sends the opt-out flag only when unchecked', () => {
  assert.match(importSource, /const wantsAiSimilar = generateAiSimilar/)
  assert.match(importSource, /\}, partialConfirm, wantsAiSimilar\)/)
  assert.match(importSource, /\$\{similarNote\}。/)
  assert.match(apiSource, /generateAiSimilar = true/)
  assert.match(apiSource, /\.\.\.\(generateAiSimilar \? \{\} : \{ generateAiSimilar: false \}\)/)
  assert.match(rpcSource, /'imports\.commit':.*generateAiSimilar\?: boolean/)
})
