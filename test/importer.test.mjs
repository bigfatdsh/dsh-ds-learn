import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseQuestionsFromText, buildLocalPreview, textFromBuffer, stripHtml, resolveInputText } from '../src/host/importer.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

test('text parser extracts numbered questions with options, answers, explanations', () => {
  const text = [
    '1. 下列哪个是质数？', 'A. 4', 'B. 6', 'C. 7', 'D. 9', '答案：C', '解析：7 只有 1 和它本身。',
    '2. 2 + 3 = ?', '答案：5', '解析：加法。',
    '3. 判断：地球是平的。', '答案：错误',
  ].join('\n')
  const qs = parseQuestionsFromText(text)
  assert.equal(qs.length, 3)
  assert.equal(qs[0].type, 'single')
  assert.equal(qs[0].options.length, 4)
  assert.equal(qs[0].answer.choice, 'C')
  assert.match(qs[0].explanation, /只有 1/)
  assert.equal(qs[1].type, 'numeric')
  assert.equal(qs[1].answer.value, 5)
  assert.equal(qs[2].type, 'true_false')
  assert.equal(qs[2].answer.choice, 'false')
})

test('fill and inline option parsing', () => {
  const qs = parseQuestionsFromText('1. 中国的首都是____。\n答案：北京/北平\n2. 选出偶数 A. 2 B. 3 C. 4 D. 5\n答案：A,C')
  assert.equal(qs.length, 2)
  assert.equal(qs[0].type, 'fill')
  assert.deepEqual(qs[0].answer.accepted, ['北京', '北平'])
  assert.equal(qs[1].type, 'multiple')
  assert.deepEqual(qs[1].answer.choice, ['A', 'C'])
  assert.equal(qs[1].options.length, 4)
})

test('local preview warnings, dedupe and heading nodes', () => {
  const preview = buildLocalPreview('sp1', {
    name: '数学练习.md', kind: 'file', engine: 'local', warnings: [],
    text: '# 函数\n1. 函数 $f(x)=x^2$ 的导数？\n答案：2x\n2. 未给答案的题\nA. 1\nB. 2\n## 导数\n文字说明',
  })
  assert.ok(preview.questions.length >= 1)
  assert.equal(preview.questions[0].type, 'short')
  assert.equal(preview.questions[0].answer.reference, '2x')
  assert.equal(preview.questions[0].subject, '数学')
  assert.ok(preview.nodes.some(n => n.title === '函数'))
  assert.ok(preview.warnings.some(w => w.includes('待确认')))
  assert.equal(preview.engine, 'local')
  assert.equal(preview.sourceName, '数学练习.md')
})

test('html stripping removes scripts and keeps block text', () => {
  const out = stripHtml('<html><head><title>导数 · 分享</title><script>alert(1)</script></head><body><h1>导数</h1><p>切线斜率 &amp; 变化率</p><ul><li>定义</li></ul></body></html>')
  assert.equal(out.title, '导数 · 分享')
  assert.ok(out.text.includes('切线斜率 & 变化率'))
  assert.ok(out.text.includes('- 定义'))
  assert.ok(!out.text.includes('alert'))
})

test('DOCX fixture parses into a preview', async () => {
  const buf = fs.readFileSync(path.join(here, 'fixtures', 'sample.docx'))
  const { text, warnings } = await textFromBuffer('sample.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf)
  assert.ok(text.includes('质数'))
  assert.ok(Array.isArray(warnings))
  const preview = buildLocalPreview('sp1', { name: 'sample.docx', kind: 'file', text, warnings, engine: 'local' })
  assert.ok(preview.questions.length >= 2)
  assert.equal(preview.questions[0].type, 'numeric')
  assert.equal(preview.questions[1].type, 'single')
})

test('resolveInputText handles pasted text and rejects empty', async () => {
  const res = await resolveInputText({ text: '1+1=?\n答案：2' })
  assert.equal(res.kind, 'text')
  assert.ok(res.text.includes('1+1'))
  await assert.rejects(() => resolveInputText({ text: '   ' }), /没有可解析/)
})

test('PDF, XLSX and CSV fixtures parse through the production import path', async () => {
  const pdf = fs.readFileSync(path.join(here, 'fixtures', 'sample.pdf'))
  const pdfOut = await textFromBuffer('sample.pdf', 'application/pdf', pdf)
  assert.match(pdfOut.text, /What is|2 \+ 3/i)
  for (const [file, mime] of [['sample.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], ['sample.csv', 'text/csv']]) {
    const buf = fs.readFileSync(path.join(here, 'fixtures', file))
    const out = await textFromBuffer(file, mime, buf)
    const qs = parseQuestionsFromText(out.text)
    assert.equal(qs.length, 2, `${file} should yield two questions`)
    assert.equal(qs[0].type, 'single')
    assert.equal(qs[0].answer.choice, 'C')
    assert.equal(qs[1].type, 'numeric')
    assert.equal(qs[1].answer.value, 7)
  }
})
