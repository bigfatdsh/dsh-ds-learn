import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ANSWER_IMAGE_MAX_BYTES,
  ANSWER_IMAGE_MAX_MB,
  DOWNLOAD_REVOKE_DELAY_MS,
  answerImageSizeError,
  copyTextToClipboard,
  saveBlobFile,
} from '../src/client/platform-compat.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientDir = path.join(here, '..', 'src', 'client')
const read = (...parts) => fs.readFileSync(path.join(clientDir, ...parts), 'utf8')
const settings = read('pages', 'Settings.tsx')
const reports = read('pages', 'Reports.tsx')
const knowledge = read('pages', 'Knowledge.tsx')
const quiz = read('pages', 'Quiz.tsx')
const baseCss = read('base.css')
const graphCss = read('pages', 'graph.css')
const quizCss = read('pages', 'quiz.css')

class FakeFile {
  constructor(parts, name, options = {}) {
    this.parts = parts
    this.name = name
    this.type = options.type || ''
    this.lastModified = options.lastModified || 0
    this.size = parts.reduce((total, part) => total + (typeof part === 'string' ? part.length : part.size ?? 0), 0)
  }
}

function createDownloadEnv() {
  const appended = []
  let clicks = 0
  let removals = 0
  const link = {
    style: {},
    href: '',
    download: '',
    rel: '',
    click() { clicks += 1 },
    remove() { removals += 1 },
  }
  const createdUrls = []
  const revokedUrls = []
  const timers = []
  const body = {
    appendChild(node) {
      appended.push(node)
      node.parentNode = body
      return node
    },
  }
  const document = {
    body,
    createElement(tag) {
      assert.equal(tag, 'a')
      return link
    },
  }
  const url = {
    createObjectURL(blob) {
      createdUrls.push(blob)
      return `blob:test-${createdUrls.length}`
    },
    revokeObjectURL(value) {
      revokedUrls.push(value)
    },
  }
  const env = {
    navigator: {},
    document,
    url,
    setTimeout(callback, timeoutMs) {
      timers.push({ callback, timeoutMs })
      return timers.length
    },
  }
  return {
    env,
    link,
    appended,
    timers,
    createdUrls,
    revokedUrls,
    clicks: () => clicks,
    removals: () => removals,
  }
}

function createTextareaDocument({ execResult = true, execThrows = false } = {}) {
  const events = []
  const active = { focus() { events.push('active.focus') } }
  const textarea = {
    value: '',
    readOnly: false,
    parentNode: null,
    style: {},
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value },
    focus() { events.push('textarea.focus') },
    select() { events.push('textarea.select') },
    setSelectionRange(start, end) { events.push(`textarea.selection:${start}:${end}`) },
    remove() {
      events.push('textarea.remove')
      this.parentNode = null
    },
  }
  const body = {
    appendChild(node) {
      events.push('textarea.append')
      node.parentNode = body
      return node
    },
  }
  const document = {
    activeElement: active,
    body,
    createElement(tag) {
      assert.equal(tag, 'textarea')
      return textarea
    },
    execCommand(command) {
      events.push(`exec:${command}`)
      if (execThrows) throw new Error('copy blocked')
      return execResult
    },
  }
  return { document, events, textarea, active }
}

function clipboardError(name) {
  const error = new Error(name)
  error.name = name
  return error
}

test('saveBlobFile prefers Web Share with a File and reports shared honestly', async () => {
  const shared = []
  const env = {
    navigator: {
      canShare(data) { return data.files.length === 1 && data.files[0] instanceof FakeFile },
      async share(data) { shared.push(data) },
    },
    File: FakeFile,
  }
  const result = await saveBlobFile({
    filename: 'note.txt',
    blob: new Blob(['hello'], { type: 'text/plain' }),
    mime: 'text/plain',
    env,
  })
  assert.equal(result.status, 'shared')
  assert.equal(shared.length, 1)
  assert.equal(shared[0].title, 'note.txt')
  assert.equal(shared[0].files[0].name, 'note.txt')
  assert.equal(shared[0].files[0].type, 'text/plain')
  assert.match(result.message, /系统分享/)
  assert.doesNotMatch(result.message, /已保存到下载目录/)
})

test('saveBlobFile treats AbortError as cancellation and skips the anchor fallback', async () => {
  const fallback = createDownloadEnv()
  const env = {
    ...fallback.env,
    navigator: {
      canShare: () => true,
      share: async () => { throw clipboardError('AbortError') },
    },
    File: FakeFile,
  }
  const result = await saveBlobFile({
    filename: 'backup.json',
    blob: new Blob(['{}'], { type: 'application/json' }),
    mime: 'application/json',
    env,
  })
  assert.equal(result.status, 'cancelled')
  assert.equal(fallback.clicks(), 0)
  assert.equal(fallback.createdUrls.length, 0)
  assert.match(result.message, /取消/)
})

test('saveBlobFile falls back to an appended anchor download after a non-cancel share failure and revokes late', async () => {
  const fallback = createDownloadEnv()
  const env = {
    ...fallback.env,
    navigator: {
      canShare: () => true,
      share: async () => { throw clipboardError('NotAllowedError') },
    },
    File: FakeFile,
  }
  const result = await saveBlobFile({
    filename: 'backup.json',
    blob: new Blob(['{"ok":true}'], { type: 'application/json' }),
    mime: 'application/json',
    env,
  })
  assert.equal(result.status, 'downloadTriggered')
  assert.equal(fallback.clicks(), 1)
  assert.equal(fallback.appended.length, 1)
  assert.equal(fallback.link.download, 'backup.json')
  assert.equal(fallback.link.rel, 'noopener')
  assert.equal(fallback.link.style.display, 'none')
  assert.match(fallback.link.href, /^blob:test-/)
  assert.equal(fallback.removals(), 1)
  assert.equal(fallback.timers.length, 1)
  assert.equal(fallback.timers[0].timeoutMs, DOWNLOAD_REVOKE_DELAY_MS)
  assert.equal(fallback.revokedUrls.length, 0)
  fallback.timers[0].callback()
  assert.deepEqual(fallback.revokedUrls, [fallback.link.href])
  assert.match(result.message, /已发起下载/)
  assert.match(result.message, /浏览器下载列表/)
  assert.doesNotMatch(result.message, /已保存到下载目录/)
})

test('saveBlobFile does not call share when canShare rejects files', async () => {
  const fallback = createDownloadEnv()
  let shareCalls = 0
  let canShareCalls = 0
  const env = {
    ...fallback.env,
    navigator: {
      canShare: () => { canShareCalls += 1; return false },
      share: async () => { shareCalls += 1 },
    },
    File: FakeFile,
  }
  const result = await saveBlobFile({
    filename: 'handout.md',
    blob: new Blob(['# title'], { type: 'text/markdown;charset=utf-8' }),
    mime: 'text/markdown;charset=utf-8',
    env,
  })
  assert.equal(result.status, 'downloadTriggered')
  assert.equal(canShareCalls, 1)
  assert.equal(shareCalls, 0)
  assert.equal(fallback.clicks(), 1)
  assert.equal(fallback.link.download, 'handout.md')
})

test('saveBlobFile reports unsupported with copy/browser guidance when no save path exists', async () => {
  const result = await saveBlobFile({
    filename: '讲义.md',
    blob: new Blob(['# title']),
    mime: 'text/markdown',
    env: { navigator: {} },
  })
  assert.equal(result.status, 'unsupported')
  assert.match(result.message, /不支持/)
  assert.match(result.message, /讲义\.md/)
  assert.match(result.message, /复制内容/)
  assert.match(result.message, /浏览器\/宿主/)
})

test('saveBlobFile reports unsupported rather than success when the anchor click throws', async () => {
  const fallback = createDownloadEnv()
  fallback.link.click = () => { throw new Error('download blocked') }
  const result = await saveBlobFile({
    filename: 'backup.json',
    blob: new Blob(['{}']),
    mime: 'application/json',
    env: fallback.env,
  })
  assert.equal(result.status, 'unsupported')
  assert.equal(fallback.removals(), 1)
  assert.equal(fallback.revokedUrls.length, 1)
  assert.equal(fallback.timers.length, 0)
})

test('copyTextToClipboard uses the async Clipboard API in a secure context', async () => {
  const writes = []
  let fallbackCreated = false
  const result = await copyTextToClipboard('hello', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        async writeText(text) { writes.push(text) },
      },
    },
    document: {
      createElement() {
        fallbackCreated = true
        throw new Error('fallback must not run')
      },
    },
  })
  assert.deepEqual(result, { ok: true, method: 'clipboard', message: '已复制到剪贴板。' })
  assert.deepEqual(writes, ['hello'])
  assert.equal(fallbackCreated, false)
})

test('copyTextToClipboard skips the async API and uses a hidden textarea when the context is insecure', async () => {
  let clipboardCalls = 0
  const fake = createTextareaDocument({ execResult: true })
  const result = await copyTextToClipboard('诊断内容', {
    window: { isSecureContext: false },
    navigator: {
      clipboard: {
        async writeText() { clipboardCalls += 1 },
      },
    },
    document: fake.document,
  })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'fallback')
  assert.equal(clipboardCalls, 0)
  assert.equal(fake.textarea.value, '诊断内容')
  assert.equal(fake.textarea.readOnly, true)
  assert.equal(fake.textarea.attributes.readonly, '')
  assert.equal(fake.textarea.style.position, 'fixed')
  assert.equal(fake.textarea.style.opacity, '0')
  assert.deepEqual(
    fake.events.slice(0, 5),
    ['textarea.append', 'textarea.focus', 'textarea.select', 'textarea.selection:0:4', 'exec:copy'],
  )
  assert.ok(fake.events.includes('textarea.remove'))
  assert.equal(fake.events.at(-1), 'active.focus')
})

test('copyTextToClipboard falls back after a denied async write and still reports success', async () => {
  const fake = createTextareaDocument({ execResult: true })
  const result = await copyTextToClipboard('诊断内容', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        async writeText() { throw clipboardError('NotAllowedError') },
      },
    },
    document: fake.document,
  })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'fallback')
  assert.match(fake.events.join(' '), /exec:copy/)
  assert.ok(fake.events.includes('textarea.remove'))
  assert.equal(fake.events.at(-1), 'active.focus')
})

test('copyTextToClipboard distinguishes unsupported, insecure, denied, security and generic failures', async () => {
  const unsupported = await copyTextToClipboard('x', {
    window: { isSecureContext: true },
    navigator: {},
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.reason, 'unsupported')
  assert.match(unsupported.message, /不支持/)

  let insecureClipboardCalls = 0
  const insecureFake = createTextareaDocument({ execResult: false })
  const insecure = await copyTextToClipboard('x', {
    window: { isSecureContext: false },
    navigator: {
      clipboard: {
        async writeText() { insecureClipboardCalls += 1 },
      },
    },
    document: insecureFake.document,
  })
  assert.equal(insecure.ok, false)
  assert.equal(insecure.reason, 'insecure')
  assert.equal(insecureClipboardCalls, 0)
  assert.match(insecure.message, /安全上下文/)
  assert.match(insecure.message, /HTTPS/)
  assert.equal(insecureFake.events.at(-1), 'active.focus')

  const deniedFake = createTextareaDocument({ execResult: false })
  const denied = await copyTextToClipboard('x', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        async writeText() { throw clipboardError('NotAllowedError') },
      },
    },
    document: deniedFake.document,
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'denied')
  assert.match(denied.message, /权限/)
  assert.ok(deniedFake.events.includes('textarea.remove'))

  const securityFake = createTextareaDocument({ execResult: false })
  const security = await copyTextToClipboard('x', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        async writeText() { throw clipboardError('SecurityError') },
      },
    },
    document: securityFake.document,
  })
  assert.equal(security.ok, false)
  assert.equal(security.reason, 'security')
  assert.match(security.message, /安全策略/)

  const failedFake = createTextareaDocument({ execResult: false })
  const failed = await copyTextToClipboard('x', {
    window: { isSecureContext: true },
    navigator: {
      clipboard: {
        async writeText() { throw new Error('unexpected failure') },
      },
    },
    document: failedFake.document,
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'failed')
  assert.doesNotMatch(failed.message, /权限/)
  assert.match(failed.message, /复制到剪贴板失败/)
  assert.ok(failedFake.events.includes('textarea.remove'))
})

test('copyTextToClipboard cleans up and restores focus when execCommand throws', async () => {
  const fake = createTextareaDocument({ execThrows: true })
  const result = await copyTextToClipboard('x', {
    window: { isSecureContext: true },
    navigator: {},
    document: fake.document,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'unsupported')
  assert.ok(fake.events.includes('exec:copy'))
  assert.ok(fake.events.includes('textarea.remove'))
  assert.equal(fake.events.at(-1), 'active.focus')
})

test('answerImageSizeError allows the 10MB boundary and rejects larger files with a clear message', () => {
  assert.equal(ANSWER_IMAGE_MAX_MB, 10)
  assert.equal(ANSWER_IMAGE_MAX_BYTES, 10 * 1024 * 1024)
  assert.equal(answerImageSizeError({ name: 'ok.jpg', size: ANSWER_IMAGE_MAX_BYTES }), null)
  assert.equal(answerImageSizeError({ name: 'empty.jpg', size: 0 }), null)

  const oversized = answerImageSizeError({ name: 'huge.png', size: 12.5 * 1024 * 1024 })
  assert.ok(oversized)
  assert.match(oversized, /huge\.png/)
  assert.match(oversized, /单张 10MB 上限/)
  assert.match(oversized, /当前约 12\.5MB/)
  assert.match(oversized, /未上传/)
  assert.match(oversized, /压缩/)

  const missingName = answerImageSizeError({ size: 11 * 1024 * 1024 })
  assert.match(missingName, /“图片”/)
})

test('Settings, Reports and Knowledge use the shared download helper without immediate object URL revokes', () => {
  for (const [name, source] of [['Settings', settings], ['Reports', reports], ['Knowledge', knowledge]]) {
    assert.match(source, /from '\.\.\/platform-compat\.ts'/, `${name} imports platform helper`)
    assert.match(source, /saveBlobFile\(/, `${name} uses saveBlobFile`)
    assert.doesNotMatch(source, /createObjectURL|revokeObjectURL/, `${name} does not hand-roll object URLs`)
    assert.doesNotMatch(source, /link\.click\(\)/, `${name} does not click its own link`)
  }
  assert.match(settings, /copyTextToClipboard\(lines\.join\('\\n'\)\)/)
  assert.doesNotMatch(settings, /navigator\.clipboard/)
  assert.match(settings, /if \(result\.status === 'cancelled'\)/)
  assert.match(settings, /if \(result\.status === 'unsupported'\) throw new Error\(result\.message\)/)
  assert.match(settings, /toast\(result\.message, 'success'\)/)
  assert.match(reports, /if \(result\.status === 'unsupported'\) throw new Error\(result\.message\)/)
  assert.match(knowledge, /const download = async \(doc: KnowledgeDoc\) => \{[\s\S]*?try \{[\s\S]*?await saveBlobFile\(/)
  assert.match(knowledge, /catch \(error\) \{[\s\S]{0,80}下载讲义失败/)
  assert.match(knowledge, /void download\(detail\)/)
})

test('Quiz rejects oversized answer images before upload and applies bounded canvas compression', () => {
  assert.match(quiz, /import \{ ANSWER_IMAGE_MAX_MB, answerImageSizeError \} from '\.\.\/platform-compat\.ts'/)
  assert.match(quiz, /MAX_IMAGES = 4/)
  const handler = quiz.slice(quiz.indexOf('const handleUploadFiles'), quiz.indexOf('const removeImage'))
  assert.ok(handler.length > 0)
  const selectedIndex = handler.indexOf('const selected = inputFiles.slice(0, remaining)')
  const sizeIndex = handler.indexOf('answerImageSizeError(file)')
  const prepareIndex = handler.indexOf('prepareAnswerImage(file)')
  const uploadIndex = handler.indexOf("api.uploadFile(spaceId, prepared, 'answer')")
  assert.ok(selectedIndex >= 0)
  assert.ok(sizeIndex > selectedIndex)
  assert.ok(prepareIndex > sizeIndex)
  assert.ok(uploadIndex > prepareIndex)
  assert.match(handler, /if \(sizeError\) \{[\s\S]*?toast\(sizeError, 'error'\)[\s\S]*?continue/)
  assert.doesNotMatch(handler, /api\.uploadFile\(spaceId, file, 'answer'\)/)
  assert.match(handler, /const prepared = await prepareAnswerImage\(file\)/)
  assert.match(quiz, /ANSWER_IMAGE_COMPRESS_THRESHOLD_BYTES = 1\.5 \* 1024 \* 1024/)
  assert.match(quiz, /ANSWER_IMAGE_MAX_EDGE = 2000/)
  assert.match(quiz, /ANSWER_IMAGE_JPEG_QUALITY = 0\.85/)
  assert.match(quiz, /ANSWER_IMAGE_DECODE_TIMEOUT_MS = 15_000/)
  assert.match(quiz, /document\.createElement\('canvas'\)/)
  assert.match(quiz, /canvas\.toBlob\(resolve, 'image\/jpeg', ANSWER_IMAGE_JPEG_QUALITY\)/)
  assert.match(quiz, /compressed\.size >= file\.size\) return file/)
  assert.match(quiz, /单张不超过 \{ANSWER_IMAGE_MAX_MB\} MB，最多 \{MAX_IMAGES\} 张/)
})

test('base CSS provides fallback surfaces before color-mix and keeps modern declarations', () => {
  const surfaces = [
    ['shellbar', /\.dsl-shellbar \{[^}]*background: var\(--dsl-surface\); background: color-mix\(in srgb, var\(--dsl-surface\) 94%, transparent\);/],
    ['sidebar', /\.dsl-sidebar \{[^}]*background: var\(--dsl-surface\); background: color-mix\(in srgb, var\(--dsl-surface\) 88%, transparent\);/],
    ['empty state', /\.dsl-empty \{[^}]*background: var\(--dsl-surface-2\); background: color-mix\(in srgb, var\(--dsl-surface\) 58%, transparent\);/],
    ['mobile top', /\.dsl-mobile-top \{[^}]*background: var\(--dsl-surface\); background: color-mix\(in srgb, var\(--dsl-surface\) 92%, transparent\);/],
    ['bottom nav', /\.dsl-bottom-nav \{[^}]*background: var\(--dsl-surface\); background: color-mix\(in srgb, var\(--dsl-surface\) 94%, transparent\);/],
  ]
  for (const [name, pattern] of surfaces) assert.match(baseCss, pattern, `${name} has a fallback before color-mix`)
  assert.match(baseCss, /\.dsl-modal \{[^}]*background: var\(--dsl-surface\);/)
  assert.match(baseCss, /\.dsl-drawer \{[^}]*background: var\(--dsl-surface\);/)
})

test('base CSS adds safe-area top padding and larger mobile touch targets', () => {
  assert.match(baseCss, /\.dsl-shellbar-top \{[^}]*padding: 12px 22px 8px; padding-top: calc\(12px \+ env\(safe-area-inset-top, 0px\)\);/)
  assert.match(baseCss, /\.dsl-mobile-top \{[^}]*padding: 10px 14px; padding-top: calc\(10px \+ env\(safe-area-inset-top, 0px\)\);/)
  assert.match(baseCss, /\.dsl-mobile-top \.dsl-space-select \{[^}]*min-height: 42px;/)
  assert.match(baseCss, /\.dsl-mobile-top \.dsl-icon-btn \{ width: 40px; height: 40px; \}/)
  const mobileStart = baseCss.indexOf('@media (max-width: 767px)')
  const mobileEnd = baseCss.indexOf('@media (max-width: 480px)')
  assert.ok(mobileStart >= 0 && mobileEnd > mobileStart)
  const mobileCss = baseCss.slice(mobileStart, mobileEnd)
  assert.match(mobileCss, /\.dsl-session-row \.dsl-session-tag-chip button \{ width: 28px; height: 28px; \}/)
})

test('CSS viewport units have vh fallbacks before their dvh upgrades', () => {
  assert.match(baseCss, /\.dsl-modal \{[^}]*max-height: min\(88vh, 900px\); max-height: min\(88dvh, 900px\);/)
  const mobileCss = baseCss.slice(baseCss.indexOf('@media (max-width: 767px)'), baseCss.indexOf('@media (max-width: 480px)'))
  assert.match(mobileCss, /\.dsl-modal \{[^}]*max-height: 92vh; max-height: 92dvh; \}/)
  assert.match(graphCss, /max-height: min\(360px, calc\(100vh - 190px\)\);\s*max-height: min\(360px, calc\(100dvh - 190px\)\);/)
  assert.match(graphCss, /\.dsl-graph-search-pop \{[^}]*max-height: 52vh; max-height: 52dvh;/)
  assert.match(graphCss, /\.dsl-graph-legend-panel \{[^}]*max-height: min\(42vh, 330px\); max-height: min\(42dvh, 330px\);/)
  assert.match(quizCss, /max-height: calc\(100vh - 120px\);\s*max-height: calc\(100dvh - 120px\);/)
})
