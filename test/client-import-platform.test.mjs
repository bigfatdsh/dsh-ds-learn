import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bytesToBase64, importAcceptValue, importAcceptedExtensions, importCapabilityView,
  importFailureAdvice, importFileCategory, importFileHint, importSourceModeForFile,
  IMPORT_HEIC_UNSUPPORTED_MESSAGE, validateImportFileFormat,
} from '../src/client/pages/import-state.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const pagesDir = path.join(here, '..', 'src', 'client', 'pages')
const importSource = fs.readFileSync(path.join(pagesDir, 'Import.tsx'), 'utf8')
const stateSource = fs.readFileSync(path.join(pagesDir, 'import-state.ts'), 'utf8')
const cssSource = fs.readFileSync(path.join(pagesDir, 'import.css'), 'utf8')

function caps(overrides = {}) {
  const base = {
    platform: 'linux',
    page: { pdf: true, office: true, images: true },
    text: { pdf: true, office: true },
    imageConvert: { heic: true, bmp: true, tiff: true },
    engines: { pdf: ['pdfium'], office: [], images: ['heic-decode', 'bmp-js', 'utif'] },
    notes: [],
  }
  return {
    ...base,
    ...overrides,
    page: { ...base.page, ...(overrides.page ?? {}) },
    text: { ...base.text, ...(overrides.text ?? {}) },
    imageConvert: { ...base.imageConvert, ...(overrides.imageConvert ?? {}) },
    engines: { ...base.engines, ...(overrides.engines ?? {}) },
  }
}

test('file input accepts extensions plus MIME types, and HEIC disappears when unsupported', () => {
  const accept = importAcceptValue(caps())
  for (const ext of ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'docx', 'xlsx', 'csv', 'md', 'markdown', 'txt', 'json']) {
    assert.ok(accept.split(',').includes(`.${ext}`), `accept should include .${ext}`)
  }
  for (const mime of [
    'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv', 'text/markdown', 'text/plain', 'application/json',
    'application/octet-stream', 'application/wps-office.docx', 'application/wps-office.xlsx',
  ]) {
    assert.ok(accept.split(',').includes(mime), `accept should include ${mime}`)
  }
  assert.ok(accept.split(',').includes('.bin'), 'content:// placeholder suffix stays selectable')

  const restricted = caps({ imageConvert: { heic: false } })
  const restrictedAccept = importAcceptValue(restricted)
  assert.ok(!restrictedAccept.split(',').includes('.heic'))
  assert.ok(!restrictedAccept.includes('image/heic'))
  assert.ok(!restrictedAccept.includes('image/heif'))
  assert.ok(restrictedAccept.includes('application/pdf'), 'other formats stay available')
  assert.ok(!importAcceptedExtensions(restricted).includes('heic'))
  assert.ok(!importFileHint(restricted).includes('.heic'))
  assert.ok(importAcceptValue(null).split(',').includes('image/heic'), 'unknown capabilities keep the legacy HEIC-friendly picker')
  assert.ok(importFileHint(caps()).includes('.heic'))
})

test('format validation falls back to MIME for missing or unknown extensions (Android content URIs)', () => {
  assert.equal(validateImportFileFormat({ name: 'SCAN.PDF', type: '' }, caps()), null, 'uppercase extension is accepted')
  assert.equal(validateImportFileFormat({ name: 'content-123', type: 'application/pdf' }, caps()), null)
  assert.equal(validateImportFileFormat({ name: 'download', type: 'application/pdf; charset=binary' }, caps()), null)
  assert.equal(validateImportFileFormat({ name: 'opaque.bin', type: 'IMAGE/JPEG' }, caps()), null, 'unknown extension + supported MIME')
  assert.equal(validateImportFileFormat({ name: 'notes', type: 'text/plain' }, caps()), null)
  assert.equal(validateImportFileFormat({ name: 'photo.heic', type: 'application/octet-stream' }, caps()), null)
  assert.equal(validateImportFileFormat({ name: 'photo.heic', type: 'image/heic' }, caps()), null)

  const unsupported = validateImportFileFormat({ name: 'archive.zip', type: 'application/zip' }, caps())
  assert.match(unsupported, /不支持这种文件格式/)
  assert.equal(validateImportFileFormat({ name: 'no-extension', type: '' }, caps()), null,
    'Android content URI without suffix/MIME is deferred to host content sniffing')
  assert.equal(validateImportFileFormat({ name: 'opaque.bin', type: 'application/octet-stream' }, caps()), null,
    'generic binary MIME is deferred to host content sniffing')
  assert.match(validateImportFileFormat({ name: 'old.doc', type: 'application/msword' }, caps()), /不支持这种文件格式/)
  const unsupportedWithRestrictedHeic = validateImportFileFormat({ name: 'archive.zip', type: 'application/zip' }, caps({ imageConvert: { heic: false } }))
  assert.ok(!unsupportedWithRestrictedHeic.includes('.heic'), 'error hint should not advertise HEIC when unsupported')
  assert.ok(!unsupportedWithRestrictedHeic.includes('image/heic'))
})

test('HEIC selection gets a specific error when conversion is unavailable', () => {
  const restricted = caps({ imageConvert: { heic: false } })
  assert.equal(validateImportFileFormat({ name: 'IMG_0001.HEIC', type: 'image/heic' }, restricted), IMPORT_HEIC_UNSUPPORTED_MESSAGE)
  assert.equal(validateImportFileFormat({ name: 'IMG_0001.HEIC', type: '' }, restricted), IMPORT_HEIC_UNSUPPORTED_MESSAGE)
  assert.equal(validateImportFileFormat({ name: 'content-uri', type: 'image/heif' }, restricted), IMPORT_HEIC_UNSUPPORTED_MESSAGE)
  assert.match(IMPORT_HEIC_UNSUPPORTED_MESSAGE, /当前宿主无法转换 HEIC，请转为 JPG\/PNG 后导入/)
})

test('format validation rejects only formats the host truly cannot parse', () => {
  assert.equal(validateImportFileFormat({ name: 'book.pdf', type: 'application/pdf' }, caps({ page: { pdf: false }, text: { pdf: true } })), null,
    'auto falls back to text extraction')
  assert.equal(validateImportFileFormat({ name: 'book.docx', type: '' }, caps({ page: { office: false }, text: { office: true } })), null)
  const pdfUnavailable = validateImportFileFormat({ name: 'book.pdf', type: 'application/pdf' }, caps({ page: { pdf: false }, text: { pdf: false } }))
  assert.match(pdfUnavailable, /无法解析 PDF/)
  const officeUnavailable = validateImportFileFormat({ name: 'book.xlsx', type: '' }, caps({ page: { office: false }, text: { office: false } }))
  assert.match(officeUnavailable, /无法解析 Word\/Excel/)
  const imageUnavailable = validateImportFileFormat({ name: 'scan.png', type: 'image/png' }, caps({ page: { images: false } }))
  assert.match(imageUnavailable, /无法识别图片/)
  assert.equal(validateImportFileFormat({ name: 'book.pdf', type: 'application/pdf' }, null), null, 'unknown capabilities keep old behavior')
})

test('sourceMode only applies to PDF/Word/Excel; images and plain text stay automatic', () => {
  const c = caps()
  assert.equal(importSourceModeForFile('auto', 'book.pdf', 'application/pdf', c), 'auto')
  assert.equal(importSourceModeForFile('text', 'book.pdf', 'application/pdf', c), 'text')
  assert.equal(importSourceModeForFile('text', 'book.docx', '', c), 'text')
  assert.equal(importSourceModeForFile('text', 'book.xlsx', '', c), 'text')
  assert.equal(importSourceModeForFile('text', 'content-uri', 'application/pdf', c), 'text')
  for (const [name, mime] of [
    ['photo.png', 'image/png'], ['photo.heic', 'image/heic'], ['notes.txt', 'text/plain'],
    ['table.csv', 'text/csv'], ['page.md', 'text/markdown'], ['data.json', 'application/json'],
  ]) {
    assert.equal(importSourceModeForFile('text', name, mime, c), 'auto', `${name} must not be rejected by a global text mode`)
  }
  assert.equal(importSourceModeForFile('page', 'book.pdf', 'application/pdf', c), 'page')
  assert.equal(importSourceModeForFile('page', 'photo.png', 'image/png', c), 'auto')
  const noText = caps({ text: { pdf: false, office: false } })
  assert.equal(importSourceModeForFile('text', 'book.pdf', 'application/pdf', noText), 'auto')
  assert.equal(importSourceModeForFile('text', 'book.docx', '', noText), 'auto')
  assert.equal(importFileCategory('content-uri', 'application/pdf'), 'pdf')
  assert.equal(importFileCategory('book.xlsx'), 'office')
  assert.equal(importFileCategory('photo.HEIC'), 'image')
  assert.equal(importFileCategory('notes.md'), 'text')
  assert.equal(importFileCategory('unknown.bin', 'application/zip'), 'other')
})

test('capability view warns truthfully and offers the mode control only when page rendering is limited', () => {
  const healthy = importCapabilityView(caps())
  assert.equal(healthy.warning, false)
  assert.equal(healthy.showModeControl, false)
  assert.equal(healthy.textModeAvailable, true)
  assert.match(healthy.summary, /页面识别/)

  const unknown = importCapabilityView(null)
  assert.equal(unknown.warning, false)
  assert.equal(unknown.showModeControl, false)
  assert.equal(unknown.summary, '')

  const officeFallback = importCapabilityView(caps({ page: { office: false }, text: { office: true } }))
  assert.equal(officeFallback.warning, true)
  assert.equal(officeFallback.showModeControl, true)
  assert.match(officeFallback.warnings.join('\n'), /Word\/Excel：当前宿主不支持页面视觉识别/)
  assert.match(officeFallback.warnings.join('\n'), /自动模式会改用文本提取/)
  assert.match(officeFallback.warnings.join('\n'), /公式、图片、表格和版式可能丢失/)

  const pdfFallback = importCapabilityView(caps({ page: { pdf: false }, text: { pdf: true } }))
  assert.equal(pdfFallback.showModeControl, true)
  assert.match(pdfFallback.warnings.join('\n'), /PDF：当前宿主不支持页面视觉识别/)
  assert.match(pdfFallback.warnings.join('\n'), /扫描版 PDF 可能提取不到文字/)

  const pdfUnavailable = importCapabilityView(caps({ page: { pdf: false }, text: { pdf: false } }))
  assert.match(pdfUnavailable.warnings.join('\n'), /PDF：当前宿主既不支持页面视觉识别，也不支持文本提取，暂无法导入 PDF/)
  assert.doesNotMatch(pdfUnavailable.warnings.join('\n'), /PDF：当前宿主不支持页面视觉识别，自动模式会改用文本提取/)

  const officeUnavailable = importCapabilityView(caps({ page: { office: false }, text: { office: false }, }))
  assert.match(officeUnavailable.warnings.join('\n'), /Word\/Excel：当前宿主既不支持页面视觉识别，也不支持文本提取，暂无法导入 Word\/Excel/)
  assert.equal(officeUnavailable.textModeAvailable, true, 'PDF text extraction still exists')

  const noTextAtAll = importCapabilityView(caps({ text: { pdf: false, office: false } }))
  assert.equal(noTextAtAll.textModeAvailable, false)
  assert.equal(noTextAtAll.showModeControl, false, 'page rendering is still the healthy default')

  const noHeic = importCapabilityView(caps({ imageConvert: { heic: false } }))
  assert.equal(noHeic.warning, true)
  assert.equal(noHeic.showModeControl, false)
  assert.equal(noHeic.heicSupported, false)
  assert.match(noHeic.warnings.join('\n'), /HEIC 图片：当前宿主无法转换/)

  const noImages = importCapabilityView(caps({ page: { images: false } }))
  assert.match(noImages.warnings.join('\n'), /图片：当前宿主无法识别图片/)
})

test('chunked base64 matches Node encoding across alignment boundaries', () => {
  assert.equal(bytesToBase64(new Uint8Array([])), '')
  assert.equal(bytesToBase64(new TextEncoder().encode('hello')), 'aGVsbG8=')
  assert.equal(bytesToBase64(new Uint8Array([0, 255, 1, 254, 2])), Buffer.from([0, 255, 1, 254, 2]).toString('base64'))
  for (const length of [1, 2, 3, 4, 32767, 32768, 32769, 98303, 98304, 98305, 196608, 250001]) {
    const bytes = new Uint8Array(length)
    for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + 11) & 255
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'), `base64 mismatch at length ${length}`)
  }
  assert.throws(() => bytesToBase64('not bytes'), TypeError)
})

test('import failures map backend codes and lost-code job messages to actionable guidance', () => {
  const render = importFailureAdvice(
    { code: 'AI_RENDER_UNAVAILABLE', message: '当前宿主无法渲染页面。' },
    '文档解析失败，请重试。',
  )
  assert.equal(render.kind, 'render_unavailable')
  assert.equal(render.suggestedMode, 'text')
  assert.match(render.message, /文本提取（兼容）/)
  assert.match(render.message, /当前宿主无法渲染页面/)

  const backendActionable = importFailureAdvice(
    { code: 'AI_RENDER_UNAVAILABLE', message: '当前宿主无法将 PDF 渲染为页面：缺少引擎。请改用“文本提取模式”。' },
    '文档解析失败，请重试。',
  )
  assert.equal(backendActionable.kind, 'render_unavailable')
  assert.equal(backendActionable.suggestedMode, 'text')
  assert.doesNotMatch(backendActionable.message, /请切换为「文本提取（兼容）」后重试/, 'backend guidance is not duplicated')

  const noTextHost = importFailureAdvice(
    { code: 'AI_RENDER_UNAVAILABLE', message: '当前宿主无法渲染页面。' },
    '文档解析失败，请重试。',
    { capabilities: caps({ text: { pdf: false, office: false } }) },
  )
  assert.equal(noTextHost.suggestedMode, null)
  assert.doesNotMatch(noTextHost.message, /切换为「文本提取（兼容）」/)

  const emptyAuto = importFailureAdvice({ code: 'EMPTY_TEXT', message: '未从文件中提取到可用文字，可能是扫描件、图片或特殊版式。' }, '解析失败。')
  assert.equal(emptyAuto.kind, 'empty_text')
  assert.equal(emptyAuto.suggestedMode, null)
  assert.match(emptyAuto.message, /扫描件或纯图片/)
  assert.match(emptyAuto.message, /转为图片/)

  const emptyText = importFailureAdvice(
    { code: 'EMPTY_TEXT', message: '未从文件中提取到可用文字，可能是扫描件、图片或特殊版式。' },
    '解析失败。',
    { sourceMode: 'text' },
  )
  assert.equal(emptyText.suggestedMode, 'auto')
  assert.match(emptyText.message, /自动（优先页面渲染）/)
  assert.doesNotMatch(emptyText.message, /扫描件或纯图片/)

  const textUnsupported = importFailureAdvice(
    { code: 'TEXT_MODE_UNSUPPORTED', message: '文本提取模式不支持该文件。' },
    '解析失败。',
    { sourceMode: 'text' },
  )
  assert.equal(textUnsupported.kind, 'text_mode_unsupported')
  assert.equal(textUnsupported.suggestedMode, 'auto')
  assert.match(textUnsupported.message, /自动（优先页面渲染）/)
  assert.match(textUnsupported.message, /图片始终按页面模式识别/)

  const imageUnsupported = importFailureAdvice(
    { code: 'IMAGE_IMPORT_UNSUPPORTED', message: '图片文件没有可提取文本，不能使用文本提取模式；请改用页面模式或导入 PDF/Word/文本。' },
    '解析失败。',
  )
  assert.equal(imageUnsupported.kind, 'text_mode_unsupported')
  assert.equal(imageUnsupported.suggestedMode, null)

  const lostCode = importFailureAdvice(new Error('当前宿主无法将 Word/Excel 渲染为页面：缺少 office 引擎。'), '解析失败。')
  assert.equal(lostCode.kind, 'render_unavailable')
  assert.equal(lostCode.suggestedMode, 'text')
  assert.match(lostCode.message, /文本提取（兼容）/)

  const lostTextCode = importFailureAdvice(new Error('文本提取失败：文件已加密。'), '解析失败。', { sourceMode: 'text' })
  assert.equal(lostTextCode.kind, 'text_extract_failed')
  assert.equal(lostTextCode.suggestedMode, 'auto')
  assert.match(lostTextCode.message, /自动（优先页面渲染）/)

  const allFailed = importFailureAdvice(new Error('页面渲染不可用（缺少引擎）；文本提取也失败：没有文字。'), '解析失败。')
  assert.equal(allFailed.kind, 'all_modes_failed')
  assert.equal(allFailed.suggestedMode, null)
  assert.match(allFailed.message, /页面渲染与文本提取均未成功/)
  assert.match(allFailed.message, /转为图片|粘贴文本/)

  const heicConvert = importFailureAdvice(
    { code: 'AI_RENDER_UNAVAILABLE', message: '当前宿主不支持将 .heic 图片转换为 PNG。' },
    '解析失败。',
  )
  assert.equal(heicConvert.kind, 'image_convert_unavailable')
  assert.equal(heicConvert.suggestedMode, null)
  assert.match(heicConvert.message, /JPG\/PNG/)
  assert.doesNotMatch(heicConvert.message, /文本提取（兼容）/)

  const badImage = importFailureAdvice(new Error('图片格式转换失败：损坏的图片文件。'), '解析失败。')
  assert.equal(badImage.kind, 'image_convert_unavailable')
  assert.match(badImage.message, /JPG\/PNG 后重新导入/)

  const nested = importFailureAdvice({ rpcError: { code: 'EMPTY_TEXT', message: '没有可解析的文本内容。' } }, '解析失败。')
  assert.equal(nested.kind, 'empty_text')

  const generic = importFailureAdvice(new Error('网络中断'), '解析失败。')
  assert.deepEqual(generic, { kind: null, message: '网络中断', suggestedMode: null })
  assert.equal(importFailureAdvice({}, '解析失败。').message, '解析失败。')
})

test('Import Center preflights capabilities with loading, error/retry and stale-response guards', () => {
  assert.match(importSource, /api\.importCapabilities\(requestSpaceId\)/)
  assert.match(importSource, /const \[capabilities, setCapabilities\] = React\.useState<ImportCapabilities \| null>\(null\)/)
  assert.match(importSource, /const \[capabilitiesLoading, setCapabilitiesLoading\] = React\.useState\(true\)/)
  assert.match(importSource, /const \[capabilitiesError, setCapabilitiesError\] = React\.useState<string \| null>\(null\)/)
  assert.match(importSource, /const \[sourceMode, setSourceMode\] = React\.useState<ImportSourceMode>\('auto'\)/)
  assert.match(importSource, /capabilitiesSeqRef\.current/)
  assert.match(importSource, /spaceIdRef\.current !== requestSpaceId/)
  assert.match(importSource, /\[activeSpace\.id, loadCapabilities\]/)
  assert.match(importSource, /正在检测当前宿主的文件解析能力/)
  assert.match(importSource, /重试检测/)
  assert.match(importSource, /无法读取当前宿主的解析能力/)
  assert.match(importSource, /文件导入将按「自动（优先页面渲染）」处理/)
  assert.match(importSource, /importCapabilityView\(capabilities\)/)
  assert.match(importSource, /capabilityView\.warnings\.map/)
  assert.match(importSource, /importCapabilityView\(capabilities\)\.textModeAvailable/)
})

test('Import Center exposes explicit auto/text mode and passes the effective mode to startImport', () => {
  assert.match(importSource, /const showSourceModeControl = capabilityView\.showModeControl \|\| modeSuggestion !== null/)
  assert.match(importSource, /role="radiogroup"/)
  assert.match(importSource, /自动（优先页面渲染）/)
  assert.match(importSource, /文本提取（兼容）/)
  assert.match(importSource, /可能丢失公式、图片、扫描内容与版式/)
  assert.match(importSource, /仅作用于 PDF \/ Word \/ Excel：图片始终页面识别，纯文本按原文导入/)
  assert.match(importSource, /capabilityView\.textModeAvailable/)
  assert.match(importSource, /const effectiveSourceMode = importSourceModeForFile\(sourceMode, current\.name, current\.type, capabilities\)/)
  assert.match(importSource, /sourceMode: effectiveSourceMode/)
  assert.match(importSource, /importFailureAdvice\(error, '文档解析失败，请重试。', \{ sourceMode: effectiveSourceMode, capabilities \}\)/)
  assert.match(importSource, /if \(advice\.suggestedMode\) setModeSuggestion\(advice\.suggestedMode\)/)
  assert.match(stateSource, /if \(category !== 'pdf' && category !== 'office'\) return 'auto'/)
})

test('file picker and hint are dynamic, with MIME types and HEIC filtering', () => {
  assert.match(importSource, /const FILE_ACCEPT = importAcceptValue\(capabilities\)/)
  assert.match(importSource, /const FILE_HINT = importFileHint\(capabilities\)/)
  assert.match(importSource, /accept=\{FILE_ACCEPT\}/)
  assert.match(importSource, /支持 \$\{FILE_HINT\} · 一次一个文件，单文件 ≤ 42 MB/)
  assert.doesNotMatch(importSource, /FILE_EXTENSIONS/)
  assert.match(stateSource, /const IMPORT_FORMAT_SPECS: ImportFormatSpec\[\]/)
  assert.match(stateSource, /'application\/pdf'/)
  assert.match(stateSource, /'image\/heic'/)
  assert.match(stateSource, /'image\/heif'/)
  assert.match(stateSource, /'text\/markdown'/)
  assert.match(stateSource, /'text\/plain'/)
  assert.match(stateSource, /'application\/json'/)
  assert.match(importSource, /validateImportFileFormat\(file, capabilities\)/)
})

test('file reading avoids the data-URL copy and validates size/empty exactly as before', () => {
  assert.doesNotMatch(importSource, /readAsDataURL/)
  assert.match(importSource, /readAsArrayBuffer/)
  assert.match(importSource, /typeof file\.arrayBuffer === 'function'/)
  assert.match(importSource, /FILE_READ_TIMEOUT_MS/)
  assert.match(importSource, /reader\.onabort/)
  assert.match(importSource, /mime: normalizeImportMime\(current\.type\)/)
  assert.match(importSource, /正在检测当前设备的解析能力，请稍候再试/)
  assert.match(importSource, /bytesToBase64\(new Uint8Array\(await readFileAsArrayBuffer\(file\)\)\)/)
  assert.match(stateSource, /const BASE64_SOURCE_CHUNK_BYTES = 0x8000/)
  assert.match(stateSource, /const BASE64_ALIGNED_CHUNK_BYTES = BASE64_SOURCE_CHUNK_BYTES \* 3/)
  assert.match(stateSource, /String\.fromCharCode\.apply\(null, slice as unknown as number\[\]\)/)
  assert.match(importSource, /MAX_IMPORT_FILE_BYTES/)
  assert.match(importSource, /超过 42 MB 上限，请拆分后再导入/)
  assert.match(importSource, /这个文件是空的，请换一个文件。/)
  assert.match(importSource, /读取本地文件失败，请重试。/)
})

test('preview warnings and a transcript fallback remain visible after text fallback', () => {
  assert.match(importSource, /preview\.warnings\.length > 0/)
  assert.match(importSource, /preview\.warnings\.map\(\(warning, index\) => <li key=\{index\}>\{warning\}<\/li>\)/)
  assert.match(importSource, /const previewExcerpt = preview\.textPreview \|\| \(preview\.transcript \?\? ''\)\.slice\(0, 1800\)/)
  assert.match(importSource, /<pre className="dsl-import-origin-pre">\{previewExcerpt\}<\/pre>/)
})

test('new capability/mode UI has scoped styles and mobile-friendly single-column layout', () => {
  for (const selector of [
    '.dsl-import-capability', '.dsl-import-capability-loading', '.dsl-import-capability-warn',
    '.dsl-import-capability-list', '.dsl-import-capability-ok', '.dsl-import-mode',
    '.dsl-import-mode-head', '.dsl-import-mode-options', '.dsl-import-mode-option',
    '.dsl-import-mode-option.is-active', '.dsl-import-mode-option.is-disabled',
    '.dsl-import-mode-option:focus-within', '.dsl-import-mode-warning',
  ]) {
    assert.ok(cssSource.includes(selector), `import.css should define ${selector}`)
  }
  assert.match(cssSource, /@media \(max-width: 560px\) \{\s+\.dsl-import-mode \{ padding: 10px; \}\s+\.dsl-import-mode-options \{ grid-template-columns: minmax\(0, 1fr\); \}/)
})
