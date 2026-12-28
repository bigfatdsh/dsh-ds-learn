import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LearnError, LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
const PDF_MIME = 'application/pdf'
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const TERMINAL = ['preview_ready', 'preview', 'failed', 'partial', 'blocked', 'cancelled', 'undone']
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function fakeAi() {
  const calls = []
  return {
    calls,
    ai: {
    status: async () => ({ available: true }),
    classifyDocument: async () => ({ jobId: 'job-classify', data: { docType: 'exam', subjectTags: ['数学'], outline: ['一、资料'], summary: '测试资料' } }),
    analyzeImport: async (input) => {
      calls.push({ stage: input.stage, text: String(input.text ?? '') })
      return {
      jobId: `job-chunk-${input.chunk?.index ?? 0}`,
      data: {
        summary: '测试摘要', transcript: '', nodes: [], edges: [], answerKeys: [],
        questions: [{
          key: 'qAI1', spaceId: input.spaceId, content: `模拟题 ${input.chunk?.index ?? 0}`, type: 'numeric', options: [],
          answer: { type: 'numeric', value: 2 }, answerText: '2', explanation: '', difficulty: 1, subject: '数学', tags: [],
          aiGenerated: true, selected: true, status: 'active', answerSource: 'material', answerStatus: 'ready',
          source: { kind: input.sourceKind ?? 'file', fileName: input.sourceName, chunkIndex: input.chunk?.index ?? 0 },
        }],
      },
    }
    },
    answerQuestions: async () => ({ jobId: 'noop', data: [] }),
  }
  }
}

/** Partial renderer injected through LearnService's optional 5th constructor argument. */
function fakeRenderer(overrides = {}) {
  const calls = []
  const pageFile = (outDir) => {
    fs.mkdirSync(outDir, { recursive: true })
    const file = path.join(outDir, 'page-0001.png')
    fs.writeFileSync(file, TINY_PNG)
    return file
  }
  const renderer = {
    renderPdfPages: async (input, outDir, scale) => {
      calls.push({ kind: 'pdf', input, outDir, scale })
      if (overrides.pdfError) throw overrides.pdfError
      return [pageFile(outDir)]
    },
    renderOfficePages: async (input, outDir) => {
      calls.push({ kind: 'office', input, outDir })
      if (overrides.officeError) throw overrides.officeError
      return [pageFile(outDir)]
    },
    convertImageToPng: async (input, out) => {
      calls.push({ kind: 'image', input, out })
      if (overrides.imageError) throw overrides.imageError
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, TINY_PNG)
      return out
    },
  }
  return { calls, renderer }
}

function makeEnv(renderer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-xplat-mode-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const service = new LearnService({ get: () => undefined }, store, dir, undefined, renderer)
  const fake = fakeAi()
  service.ai = fake.ai
  return {
    dir, store, service, ai: fake,
    cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

async function bootSpace(service) {
  const boot = await service.dispatch('app.bootstrap', {})
  return boot.spaces[0].id
}

function startImport(service, spaceId, fileName, mime, options = {}) {
  const data = options.data ?? fs.readFileSync(path.join(fixtures, fileName))
  const params = { spaceId, fileName, mime, base64: data.toString('base64') }
  if (options.sourceMode !== undefined) params.sourceMode = options.sourceMode
  return service.dispatch('imports.start', params)
}

async function waitJob(service, spaceId, jobId, timeoutMs = 15000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await service.dispatch('imports.job', { spaceId, jobId })
    if (TERMINAL.includes(last.job.status)) return last
    await sleep(20)
  }
  throw new Error('job wait timeout: ' + JSON.stringify(last?.job?.progress))
}

async function expectLearnError(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LearnError, `expected LearnError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (pattern) assert.match(String(error.message), pattern)
    return true
  })
}

function makeBlankPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >>',
  ]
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

test('auto mode (the default) renders PDF pages and keeps the page pipeline', async () => {
  const { calls, renderer } = fakeRenderer()
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const started = await startImport(env.service, spaceId, 'sample.pdf', PDF_MIME)
    const ready = await waitJob(env.service, spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(ready.preview.documentPlan.inputMode, 'pages')
    assert.equal(ready.preview.documentPlan.pageCount, 1)
    assert.equal(ready.job.sourceKind, 'file')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].kind, 'pdf')
    assert.ok(calls[0].input.endsWith(path.join('imports', started.job.id, 'sample.pdf')))
    assert.ok(calls[0].outDir.endsWith(path.join('pages')))
    assert.equal(calls[0].scale, 2)
    assert.ok(!ready.preview.warnings.some(w => /文本提取模式/.test(w)))
    const chunks = env.store.listImportChunks(started.job.id)
    assert.ok(chunks.length >= 1)
    assert.ok(chunks.every(chunk => chunk.kind === 'pages'))
    assert.ok(chunks[0].attachments[0].endsWith('page-0001.png'))
    assert.equal(ready.preview.questions.length, 1)
  } finally {
    env.cleanup()
  }
})

test('explicit page mode renders PDF and Office uploads', async () => {
  const { calls, renderer } = fakeRenderer()
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const pdf = await startImport(env.service, spaceId, 'sample.pdf', PDF_MIME, { sourceMode: 'page' })
    assert.equal(pdf.job.inputMode, 'pages')
    const docx = await startImport(env.service, spaceId, 'sample.docx', DOCX_MIME, { sourceMode: 'page' })
    assert.equal(docx.job.inputMode, 'pages')
    const [pdfReady, docxReady] = await Promise.all([
      waitJob(env.service, spaceId, pdf.job.id),
      waitJob(env.service, spaceId, docx.job.id),
    ])
    assert.equal(pdfReady.job.status, 'preview_ready', pdfReady.job.error)
    assert.equal(docxReady.job.status, 'preview_ready', docxReady.job.error)
    assert.deepEqual(calls.map(call => call.kind), ['pdf', 'office'])
  } finally {
    env.cleanup()
  }
})

test('auto mode falls back to local PDF text extraction with a visible warning when rendering fails', async () => {
  const pageError = new LearnError('AI_RENDER_UNAVAILABLE', 'PDF 页面渲染引擎（pdfium）不可用，当前宿主无法渲染 PDF；可改用文本提取模式。')
  const { calls, renderer } = fakeRenderer({ pdfError: pageError })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const started = await startImport(env.service, spaceId, 'sample.pdf', PDF_MIME, { sourceMode: 'auto' })
    const ready = await waitJob(env.service, spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.job.inputMode, 'text')
    assert.equal(ready.job.sourceKind, 'file')
    assert.equal(ready.preview.documentPlan.inputMode, 'text')
    assert.equal(ready.preview.documentPlan.pageCount, undefined)
    assert.ok(env.ai.calls.some(call => /What is 2 \+ 3/.test(call.text)),
      `extracted PDF text missing from AI input: ${JSON.stringify(env.ai.calls)}`)
    assert.ok(ready.preview.documentPlan.charCount > 0)
    assert.ok(ready.preview.warnings.some(w => /页面渲染不可用/.test(w) && /AI_RENDER_UNAVAILABLE/.test(w)),
      `page warning missing: ${JSON.stringify(ready.preview.warnings)}`)
    assert.ok(ready.preview.warnings.some(w => /文本提取模式/.test(w)),
      `fallback warning missing: ${JSON.stringify(ready.preview.warnings)}`)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].outDir.endsWith(path.join(started.job.id, 'pages')))
    const chunks = env.store.listImportChunks(started.job.id)
    assert.ok(chunks.length >= 1)
    assert.ok(chunks.every(chunk => chunk.kind === 'text' && chunk.attachments.length === 0))
    assert.equal(ready.preview.questions[0].content, '模拟题 0')
    // Original bytes stay available for audit/repair even when the text fallback is used.
    assert.ok(fs.existsSync(path.join(env.dir, 'imports', started.job.id, 'sample.pdf')))
  } finally {
    env.cleanup()
  }
})

test('auto mode falls back to DOCX text extraction with a visible warning when Office rendering fails', async () => {
  const officeError = new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。')
  const { calls, renderer } = fakeRenderer({ officeError })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const started = await startImport(env.service, spaceId, 'sample.docx', DOCX_MIME, { sourceMode: 'auto' })
    const ready = await waitJob(env.service, spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.job.inputMode, 'text')
    assert.ok(ready.preview.warnings.some(w => /页面渲染不可用/.test(w) && /AI_RENDER_UNAVAILABLE/.test(w)),
      `page warning missing: ${JSON.stringify(ready.preview.warnings)}`)
    assert.ok(ready.preview.warnings.some(w => /文本提取模式/.test(w)))
    assert.ok(env.ai.calls.some(call => call.text.includes('代数') && call.text.includes('答案：C')),
      `extracted DOCX text missing from AI input: ${JSON.stringify(env.ai.calls)}`)
    assert.ok(ready.preview.warnings.some(w => /已改用文本提取模式/.test(w)))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].kind, 'office')
  } finally {
    env.cleanup()
  }
})

test('text mode forces local text extraction for PDF, DOCX and XLSX without calling the renderer', async () => {
  const { calls, renderer } = fakeRenderer()
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const cases = [
      ['sample.pdf', PDF_MIME, /What is 2 \+ 3/],
      ['sample.docx', DOCX_MIME, /代数/],
      ['sample.xlsx', XLSX_MIME, /下列哪个是质数/],
    ]
    for (const [file, mime, expected] of cases) {
      env.ai.calls.length = 0
      const started = await startImport(env.service, spaceId, file, mime, { sourceMode: 'text' })
      assert.equal(started.job.inputMode, 'text')
      const ready = await waitJob(env.service, spaceId, started.job.id)
      assert.equal(ready.job.status, 'preview_ready', `${file}: ${ready.job.error}`)
      assert.equal(ready.job.inputMode, 'text')
      assert.equal(ready.job.sourceKind, 'file')
      assert.equal(ready.preview.documentPlan.inputMode, 'text')
      assert.ok(ready.preview.documentPlan.charCount > 0)
      assert.ok(env.ai.calls.some(call => expected.test(call.text)),
        `${file}: extracted text missing from AI input: ${JSON.stringify(env.ai.calls)}`)
      assert.ok(ready.preview.warnings.some(w => /已使用文本提取模式/.test(w)),
        `${file}: ${JSON.stringify(ready.preview.warnings)}`)
      assert.ok(!ready.preview.warnings.some(w => /页面渲染不可用/.test(w)))
      const chunks = env.store.listImportChunks(started.job.id)
      assert.ok(chunks.length >= 1 && chunks.every(chunk => chunk.kind === 'text'))
      assert.ok(fs.existsSync(path.join(env.dir, 'imports', started.job.id, file)))
    }
    assert.equal(calls.length, 0, 'text mode must never invoke the page renderer')
  } finally {
    env.cleanup()
  }
})

test('forced page mode fails clearly with the renderer error code and never silently falls back', async () => {
  const { calls, renderer } = fakeRenderer({
    pdfError: new LearnError('AI_RENDER_UNAVAILABLE', 'PDF 页面渲染引擎（pdfium）不可用，当前宿主无法渲染 PDF；可改用文本提取模式。'),
    officeError: new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。'),
  })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    await expectLearnError(startImport(env.service, spaceId, 'sample.pdf', PDF_MIME, { sourceMode: 'page' }),
      'AI_RENDER_UNAVAILABLE', /无法将 PDF 渲染为页面.*请改用“文本提取模式”/s)
    await expectLearnError(startImport(env.service, spaceId, 'sample.docx', DOCX_MIME, { sourceMode: 'page' }),
      'AI_RENDER_UNAVAILABLE', /无法将 Word\/Excel 渲染为页面.*请改用“文本提取模式”/s)
    assert.equal(calls.length, 2)
  } finally {
    env.cleanup()
  }
})

test('forced page mode maps a renderer error without a code to AI_RENDER_FAILED', async () => {
  const { renderer } = fakeRenderer({ pdfError: new Error('renderer exploded') })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    await expectLearnError(startImport(env.service, spaceId, 'sample.pdf', PDF_MIME, { sourceMode: 'page' }),
      'AI_RENDER_FAILED', /无法将 PDF 渲染为页面.*renderer exploded.*文本提取模式/s)
  } finally {
    env.cleanup()
  }
})

test('auto mode rejects scanned PDFs when both rendering and text extraction yield nothing', async () => {
  const { renderer } = fakeRenderer({ pdfError: new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法渲染 PDF。') })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const blank = makeBlankPdf()
    await expectLearnError(startImport(env.service, spaceId, 'scan.pdf', PDF_MIME, { data: blank }),
      'EMPTY_TEXT', /页面渲染不可用.*文本提取也未获得可用文字/s)
    await expectLearnError(startImport(env.service, spaceId, 'scan.pdf', PDF_MIME, { data: blank, sourceMode: 'text' }),
      'EMPTY_TEXT', /未从文件中提取到可用文字/)
  } finally {
    env.cleanup()
  }
})

test('text extraction failure codes depend on the source mode', async () => {
  const { renderer } = fakeRenderer({
    officeError: new LearnError('AI_RENDER_UNAVAILABLE', '当前宿主无法将 Word/Excel 渲染为页面，可改用文本提取模式。'),
  })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const broken = Buffer.from('this is not a zip/docx file')
    await expectLearnError(startImport(env.service, spaceId, 'broken.docx', DOCX_MIME, { data: broken, sourceMode: 'text' }),
      'DOCX_PARSE_FAILED', /文本提取失败/)
    await expectLearnError(startImport(env.service, spaceId, 'broken.docx', DOCX_MIME, { data: broken }),
      'IMPORT_TEXT_FALLBACK_FAILED', /页面渲染不可用.*文本提取也失败/s)
  } finally {
    env.cleanup()
  }
})

test('images reject text mode and go through the image converter otherwise', async () => {
  const { calls, renderer } = fakeRenderer()
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    await expectLearnError(startImport(env.service, spaceId, 'sample-tiny.bmp', 'image/bmp', { sourceMode: 'text' }),
      'IMAGE_IMPORT_UNSUPPORTED', /图片文件没有可提取文本/)
    assert.equal(calls.length, 0)
    const started = await startImport(env.service, spaceId, 'sample-tiny.bmp', 'image/bmp')
    assert.equal(started.job.inputMode, 'pages')
    const ready = await waitJob(env.service, spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].kind, 'image')
    assert.ok(calls[0].input.endsWith('sample-tiny.bmp'))
    assert.ok(calls[0].out.endsWith(path.join('pages', 'page-0001.png')))
    const chunks = env.store.listImportChunks(started.job.id)
    assert.ok(chunks.length === 1 && chunks[0].kind === 'pages')
    assert.ok(chunks[0].attachments[0].endsWith('page-0001.png'))
  } finally {
    env.cleanup()
  }
})

test('invalid sourceMode values are rejected before any upload work', async () => {
  const { calls, renderer } = fakeRenderer()
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    const pdf = fs.readFileSync(path.join(fixtures, 'sample.pdf')).toString('base64')
    for (const sourceMode of ['ocr', 'TEXT', 'page2', 123, {}]) {
      await expectLearnError(env.service.dispatch('imports.start', {
        spaceId, fileName: 'sample.pdf', mime: PDF_MIME, base64: pdf, sourceMode,
      }), 'BAD_REQUEST', /sourceMode 必须是 auto、page 或 text/)
    }
    await expectLearnError(env.service.dispatch('imports.start', { spaceId, text: '普通文本', sourceMode: 'ocr' }),
      'BAD_REQUEST', /sourceMode 必须是 auto、page 或 text/)
    assert.equal(calls.length, 0)
    const uploads = path.join(env.dir, 'imports')
    if (fs.existsSync(uploads)) assert.equal(fs.readdirSync(uploads).length, 0)
  } finally {
    env.cleanup()
  }
})

test('auto mode with a working officeKit renders DOCX through the real PDFium path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-xplat-officekit-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const samplePdf = fs.readFileSync(path.join(fixtures, 'sample.pdf'))
  let convertCalls = 0
  const ctx = {
    get: (name) => name === 'officeKit' ? {
      convert: async (request) => {
        convertCalls += 1
        assert.equal(request.extension, 'docx')
        assert.equal(request.priority, 'foreground')
        assert.equal(request.source.bytes, fs.statSync(path.join(fixtures, 'sample.docx')).size)
        return { pdf: new Uint8Array(samplePdf) }
      },
    } : undefined,
  }
  const service = new LearnService(ctx, store, dir)
  service.ai = fakeAi().ai
  try {
    const spaceId = await bootSpace(service)
    const started = await startImport(service, spaceId, 'sample.docx', DOCX_MIME, { sourceMode: 'page' })
    assert.equal(started.job.inputMode, 'pages')
    const ready = await waitJob(service, spaceId, started.job.id)
    assert.equal(ready.job.status, 'preview_ready', ready.job.error)
    assert.equal(ready.job.inputMode, 'pages')
    assert.equal(convertCalls, 1)
    const page = path.join(dir, 'imports', started.job.id, 'pages', 'page-0001.png')
    assert.ok(fs.existsSync(page), 'PDFium should render the PDF returned by officeKit')
    assert.equal(fs.readFileSync(page).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.ok(fs.existsSync(path.join(dir, 'imports', started.job.id, 'pages', 'office.pdf')))
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('MIME-only uploads (Android content URIs without extensions) keep a usable extension for rendering', async () => {
  const fake = fakeRenderer()
  const { dir, service, cleanup } = makeEnv(fake.renderer)
  try {
    const spaceId = await bootSpace(service)
    const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const cases = [
      { fileName: 'upload', mime: PDF_MIME, fixture: 'sample.pdf', kind: 'pdf', ext: '.pdf' },
      { fileName: 'download', mime: `${PDF_MIME}; charset=binary`, fixture: 'sample.pdf', kind: 'pdf', ext: '.pdf' },
      { fileName: 'upload.bin', mime: PDF_MIME, fixture: 'sample.pdf', kind: 'pdf', ext: '.pdf' },
      { fileName: 'upload', mime: DOCX_MIME, fixture: 'sample.docx', kind: 'office', ext: '.docx' },
      { fileName: 'doc.bin', mime: DOCX_MIME, fixture: 'sample.docx', kind: 'office', ext: '.docx' },
      { fileName: 'photo', mime: 'image/heic', fixture: 'sample-tiny.heic', kind: 'image', ext: '.heic' },
      { fileName: 'camera', mime: 'image/heic; charset=binary', fixture: 'sample-tiny.heic', kind: 'image', ext: '.heic' },
      { fileName: 'photo.bin', mime: 'image/heic', fixture: 'sample-tiny.heic', kind: 'image', ext: '.heic' },
      { fileName: 'x.tmp', mime: 'image/jpeg', data: TINY_JPG, kind: 'direct', ext: '.jpg' },
    ]
    for (const item of cases) {
      const data = item.data ?? fs.readFileSync(path.join(fixtures, item.fixture))
      const started = await service.dispatch('imports.start', {
        spaceId, fileName: item.fileName, mime: item.mime, base64: data.toString('base64'), sourceMode: 'page',
      })
      await waitJob(service, spaceId, started.job.id)
      if (item.kind !== 'direct') {
        const call = fake.calls.find(entry => entry.kind === item.kind && entry.input.includes(started.job.id))
        assert.ok(call, `${item.kind} renderer should receive the stored upload`)
        assert.ok(call.input.endsWith(item.ext), `stored upload should end with ${item.ext}: ${call.input}`)
        assert.ok(fs.existsSync(call.input), 'stored upload should exist with the inferred extension')
      }
      const uploadDir = path.join(dir, 'imports', started.job.id)
      assert.ok(fs.readdirSync(uploadDir).some(name => name.endsWith(item.ext)),
        `${item.fileName} should be stored with canonical extension ${item.ext}`)
    }
  } finally {
    cleanup()
  }
})

test('PDF_TOO_LONG is returned directly instead of being downgraded to a text fallback hint', async () => {
  const tooLong = new LearnError('PDF_TOO_LONG', 'PDF 超过 1000 页，请拆分后再导入。')
  const { renderer } = fakeRenderer({ pdfError: tooLong })
  const env = makeEnv(renderer)
  try {
    const spaceId = await bootSpace(env.service)
    for (const sourceMode of ['auto', 'page']) {
      await expectLearnError(startImport(env.service, spaceId, 'sample.pdf', PDF_MIME, { sourceMode }),
        'PDF_TOO_LONG', /超过 1000 页/)
    }
  } finally {
    env.cleanup()
  }
})
