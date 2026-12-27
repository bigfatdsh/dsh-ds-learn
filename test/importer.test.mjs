import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { textFromBuffer, stripHtml, resolveInputText } from '../src/host/importer.ts'
import { chunkSourceText } from '../src/host/chunking.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

test('chunkSourceText covers the whole long document without dropping the middle', () => {
  const parts = []
  for (let i = 1; i <= 120; i++) parts.push(`## 第 ${i} 节 知识点${i}\n\n这是第 ${i} 节的正文，包含一个标记 MIDDLE-${i}。` + '内容'.repeat(60))
  const text = parts.join('\n\n')
  assert.ok(text.length > 15000)
  const chunks = chunkSourceText(text, 3000, 200)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks[0].start, 0)
  assert.equal(chunks[chunks.length - 1].end, text.length)
  for (let i = 0; i < chunks.length; i++) {
    assert.ok(chunks[i].text.trim().length > 0)
    if (i > 0) {
      assert.ok(chunks[i].start <= chunks[i - 1].end, 'adjacent chunks must overlap or touch')
      assert.ok(chunks[i].end > chunks[i - 1].end, 'chunks must advance without gaps')
    }
  }
  const all = chunks.map(c => c.text).join('\n')
  for (const token of ['MIDDLE-1。', 'MIDDLE-40。', 'MIDDLE-80。', 'MIDDLE-120。']) assert.ok(all.includes(token), `missing ${token}`)
  assert.ok(!all.includes('中间已截断'))
})

test('chunkSourceText keeps a small document in one chunk', () => {
  const chunks = chunkSourceText('短讲义。\n\n只有一个段落。', 3000, 200)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].start, 0)
  assert.equal(chunks[0].end, chunks[0].text.length)
})

test('html stripping removes scripts and keeps block text', () => {
  const out = stripHtml('<html><head><title>导数 · 分享</title><script>alert(1)</script></head><body><h1>导数</h1><p>切线斜率 &amp; 变化率</p><ul><li>定义</li></ul></body></html>')
  assert.equal(out.title, '导数 · 分享')
  assert.ok(out.text.includes('切线斜率 & 变化率'))
  assert.ok(out.text.includes('- 定义'))
  assert.ok(!out.text.includes('alert'))
})

test('DOCX fixture decodes to raw text without local question parsing', async () => {
  const buf = fs.readFileSync(path.join(here, 'fixtures', 'sample.docx'))
  const { text, warnings } = await textFromBuffer('sample.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf)
  assert.ok(text.includes('质数'))
  assert.ok(Array.isArray(warnings))
  // The decoder must hand the whole text to AI rather than pre-classifying questions.
  assert.ok(!text.includes('【本地解析】'))
})

test('resolveInputText handles pasted text and rejects empty', async () => {
  const res = await resolveInputText({ text: '1+1=?\n答案：2' })
  assert.equal(res.kind, 'text')
  assert.match(res.text, /1\+1/)
  await assert.rejects(() => resolveInputText({ text: '   ' }), /没有可解析/)
})

test('PDF/XLSX/CSV fixtures decode format only — tables stay tables for the model', async () => {
  const pdf = fs.readFileSync(path.join(here, 'fixtures', 'sample.pdf'))
  const pdfOut = await textFromBuffer('sample.pdf', 'application/pdf', pdf)
  assert.match(pdfOut.text, /What is|2 \+ 3/i)
  for (const [file, mime] of [['sample.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], ['sample.csv', 'text/csv']]) {
    const buf = fs.readFileSync(path.join(here, 'fixtures', file))
    const out = await textFromBuffer(file, mime, buf)
    assert.ok(out.text.includes('| 题目 |'), `${file} should keep the table header`)
    assert.ok(out.text.includes('下列哪个是质数'), `${file} should keep the raw table row`)
    assert.ok(out.text.includes('3+4=?'), `${file} should keep all rows`)
    // No local semantic conversion: the answer column must not be rewritten into "答案：..." question blocks.
    assert.ok(!out.text.includes('1. 下列哪个是质数'))
    assert.ok(!out.text.includes('答案：C'))
  }
})
