import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { LearnAI } from '../src/host/ai.ts'

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-page-import-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir)
  return { service, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const realNormalizer = Object.create(LearnAI.prototype)

function makeMiniPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const stream = 'BT /F1 18 Tf 30 100 Td (1+1=?) Tj ET'
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function fakePageAi() {
  const calls = []
  return {
    calls,
    ai: {
      status: async () => ({ available: true }),
      normalizeMatchedAnswer: (input) => realNormalizer.normalizeMatchedAnswer(input),
      answerQuestions: async () => ({ jobId: 'noop', data: [] }),
      analyzeImport: async (input) => {
        calls.push({ stage: input.stage, pages: input.pages?.length ?? 0, text: input.text, window: input.window })
        const transcript = `## 页面窗口 ${input.chunk.index + 1}\n\nAI 读取页面：第 1 题 1+1=?`
        if (input.stage === 'transcribe') {
          return { jobId: 'page-transcribe-' + input.chunk.index, data: { summary: `页面窗口 ${input.chunk.index + 1}`, transcript, nodes: [], edges: [], questions: [], answerKeys: [] } }
        }
        const questions = input.chunk.index === 0 ? [{
          key: 'qAI1', spaceId: input.spaceId, content: 'AI 从页面图片读取的题：1+1=?', type: 'numeric', options: [],
          answer: { type: 'numeric', value: 0 }, answerText: '', explanation: '', difficulty: 1, subject: '数学', tags: [],
          aiGenerated: true, selected: true, source: { kind: 'file', fileName: input.sourceName, chunkIndex: 0 },
          status: 'needs_review', answerSource: 'missing', answerStatus: 'needs_review',
        }] : []
        return {
          jobId: 'page-job-' + input.chunk.index,
          data: {
            summary: `页面窗口 ${input.chunk.index + 1}`,
            transcript: input.stage === 'structured' ? '' : transcript,
            nodes: [], edges: [], answerKeys: [],
            questions,
          },
        }
      },
    },
  }
}

async function waitJob(service, spaceId, jobId, pred, timeoutMs = 12000) {
  const started = Date.now(); let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (pred(last)) return last
    await sleep(25)
  }
  throw new Error('job wait timeout: ' + JSON.stringify(last?.job))
}

test('PDF upload is rendered to page images and sent directly to the AI page pipeline (no local text)', { skip: process.platform !== 'darwin' }, async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakePageAi()
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const pdf = makeMiniPdf()
    const started = await service.dispatch('imports.start', { spaceId, fileName: 'mini.pdf', mime: 'application/pdf', base64: pdf.toString('base64') })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job.error))
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(ready.job.progress.analyzedChunks, 1)
    const transcribe = fake.calls.find(c => c.stage === 'transcribe')
    const structured = fake.calls.find(c => c.stage === 'structured')
    assert.ok(transcribe)
    assert.ok(structured)
    assert.equal(fake.calls.filter(c => c.stage === 'transcribe').length, 1)
    assert.equal(transcribe.pages, 1)
    assert.equal(transcribe.text, '', 'page mode must not pass locally extracted PDF text')
    assert.equal(transcribe.window.index, 0)
    assert.equal(structured.pages, 0)
    assert.match(structured.text, /AI 读取页面/)
    assert.match(ready.preview.transcript, /AI 读取页面/)
    assert.equal(ready.preview.engine, 'ai')
    assert.equal(ready.preview.documentPlan.inputMode, 'pages')
    assert.equal(ready.preview.documentPlan.pageCount, 1)
    assert.equal(ready.preview.questions.length, 1)
    assert.equal(ready.preview.questions[0].content, 'AI 从页面图片读取的题：1+1=?')
    // Commit creates the knowledge document from the AI transcript (source_text is empty in page mode).
    const commit = await service.dispatch('imports.commit', { spaceId, batchId: ready.job.id, selected: { questions: ['q1'], nodes: [], edges: [] } })
    assert.equal(commit.created.documents.length, 1)
    const docs = await service.dispatch('knowledge.list', { spaceId })
    assert.equal(docs.length, 1)
    const doc = await service.dispatch('knowledge.get', { spaceId, id: docs[0].id })
    assert.match(doc.text, /AI 读取页面/)
    assert.equal(doc.source.inputMode, 'pages')
  } finally { cleanup() }
})

test('image uploads are accepted directly as AI page images', { skip: process.platform !== 'darwin' }, async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakePageAi()
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const started = await service.dispatch('imports.start', { spaceId, fileName: 'photo.png', mime: 'image/png', base64: TINY_PNG })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job.error))
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(fake.calls[0].pages, 1)
    assert.equal(fake.calls[0].text, '')
    assert.match(ready.preview.transcript, /AI 读取页面/)
  } finally { cleanup() }
})

test('text-like uploads are handed over as raw text without CSV/Markdown parsing', async () => {
  const { service, cleanup } = makeService()
  try {
    const fake = fakePageAi()
    service.ai = fake.ai
    const boot = await service.dispatch('app.bootstrap', {})
    const spaceId = boot.spaces[0].id
    const raw = 'a,b\n1,2'
    const started = await service.dispatch('imports.start', { spaceId, fileName: 'table.csv', mime: 'text/csv', base64: Buffer.from(raw).toString('base64') })
    const ready = await waitJob(service, spaceId, started.job.id, s => s.job.status === 'preview_ready' || s.job.status === 'failed')
    assert.equal(ready.job.status, 'preview_ready', JSON.stringify(ready.job.error))
    assert.equal(ready.job.inputMode, 'text')
    assert.equal(fake.calls[0].text, raw)
    assert.equal(fake.calls[0].pages, 0)
  } finally { cleanup() }
})
