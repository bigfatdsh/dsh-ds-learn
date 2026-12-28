/**
 * Cross-platform browser helpers for DS Learn.
 *
 * All platform lookups live in this module so Node tests can pass a fake
 * environment. When `env` is omitted, the helpers read the current browser
 * globals; when it is supplied, omitted fields mean "not available".
 */

export const DOWNLOAD_REVOKE_DELAY_MS = 60_000

export const ANSWER_IMAGE_MAX_MB = 10
export const ANSWER_IMAGE_MAX_BYTES = ANSWER_IMAGE_MAX_MB * 1024 * 1024

export type SaveBlobStatus = 'shared' | 'downloadTriggered' | 'cancelled' | 'unsupported'

export interface SaveBlobResult {
  status: SaveBlobStatus
  message: string
}

export type CopyTextFailureReason = 'insecure' | 'unsupported' | 'denied' | 'security' | 'failed'

export interface CopyTextResult {
  ok: boolean
  method: 'clipboard' | 'fallback' | null
  reason?: CopyTextFailureReason
  message: string
}

export interface PlatformEnv {
  navigator?: Navigator
  document?: Document
  window?: Pick<Window, 'isSecureContext'>
  url?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>
  setTimeout?: (callback: () => void, timeoutMs: number) => unknown
  File?: typeof File
}

export interface SaveBlobOptions {
  filename: string
  blob: Blob
  mime?: string
  env?: PlatformEnv
}

function resolvePlatformEnv(env?: PlatformEnv): PlatformEnv {
  if (env) return env
  return {
    navigator: typeof navigator !== 'undefined' ? navigator : undefined,
    document: typeof document !== 'undefined' ? document : undefined,
    window: typeof window !== 'undefined' ? window : undefined,
    url: typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL : undefined,
    setTimeout: typeof setTimeout === 'function'
      ? (callback, timeoutMs) => setTimeout(callback, timeoutMs)
      : undefined,
    File: typeof File !== 'undefined' ? File : undefined,
  }
}

function typedBlob(blob: Blob, mime?: string): { blob: Blob; type: string } {
  const type = mime?.trim() || blob.type || 'application/octet-stream'
  if (blob.type === type) return { blob, type }
  try {
    // Keep the File/anchor MIME aligned with the caller's format even when the
    // Blob was built without an explicit type.
    return { blob: new Blob([blob], { type }), type }
  } catch {
    return { blob, type }
  }
}

function unsupportedSaveResult(filename: string): SaveBlobResult {
  return {
    status: 'unsupported',
    message: `当前环境不支持直接下载文件，无法保存“${filename}”。请更换浏览器/宿主后重试，或复制内容自行保存。`,
  }
}

function removeElement(element: Element): void {
  try {
    if (typeof element.remove === 'function') {
      element.remove()
    } else if (element.parentNode) {
      element.parentNode.removeChild(element)
    }
  } catch {
    // Best-effort cleanup only; it must never hide the download result.
  }
}

function errorName(error: unknown): string {
  if (!error || typeof error !== 'object' || !('name' in error)) return ''
  return String((error as { name?: unknown }).name ?? '')
}

async function trySystemShare(
  filename: string,
  blob: Blob,
  type: string,
  env: PlatformEnv,
): Promise<SaveBlobResult | null> {
  const nav = env.navigator
  const FileCtor = env.File
  if (!nav || !FileCtor || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') {
    return null
  }
  let file: File
  try {
    file = new FileCtor([blob], filename, { type, lastModified: Date.now() })
  } catch {
    return null
  }
  const shareData = { files: [file], title: filename }
  let canShare = false
  try {
    canShare = nav.canShare(shareData) === true
  } catch {
    canShare = false
  }
  if (!canShare) return null
  try {
    await nav.share(shareData)
    return {
      status: 'shared',
      message: `已通过系统分享发送：${filename}，请在目标位置确认是否保存。`,
    }
  } catch (error) {
    if (errorName(error) === 'AbortError') {
      return { status: 'cancelled', message: '已取消分享，文件未保存。' }
    }
    // Share can fail on hosts without a usable share target. Let the anchor
    // download path try instead; callers can still report a readable failure.
    return null
  }
}

function triggerAnchorDownload(filename: string, blob: Blob, env: PlatformEnv): SaveBlobResult {
  const doc = env.document
  const url = env.url
  if (!doc || !url || typeof url.createObjectURL !== 'function' || !doc.body || typeof doc.createElement !== 'function') {
    return unsupportedSaveResult(filename)
  }
  let objectUrl: string | undefined
  let link: HTMLAnchorElement | undefined
  try {
    objectUrl = url.createObjectURL(blob)
    link = doc.createElement('a')
    link.href = objectUrl
    link.download = filename
    link.rel = 'noopener'
    link.style.display = 'none'
    doc.body.appendChild(link)
    if (typeof link.click !== 'function') throw new Error('anchor click unavailable')
    link.click()
    removeElement(link)
    const timer = env.setTimeout
    if (typeof url.revokeObjectURL === 'function' && timer) {
      try {
        // Some Android WebViews/old Safari still read the Blob URL while the
        // system download service starts. Keep it alive longer than 1-2s.
        timer(() => {
          try {
            url.revokeObjectURL(objectUrl as string)
          } catch {
            // Best-effort revocation; download has already been triggered.
          }
        }, DOWNLOAD_REVOKE_DELAY_MS)
      } catch {
        // If scheduling fails, leaving the URL for this page lifetime is safer
        // than revoking it while the browser is still starting the download.
      }
    }
    return {
      status: 'downloadTriggered',
      message: `已发起下载：${filename}，请在浏览器下载列表中查看。`,
    }
  } catch {
    if (link) removeElement(link)
    if (objectUrl && typeof url.revokeObjectURL === 'function') {
      try {
        url.revokeObjectURL(objectUrl)
      } catch {
        // Best-effort cleanup after a failed anchor trigger.
      }
    }
    return unsupportedSaveResult(filename)
  }
}

export async function saveBlobFile(options: SaveBlobOptions): Promise<SaveBlobResult> {
  const filename = options.filename.trim() || 'download'
  const { blob, type } = typedBlob(options.blob, options.mime)
  const env = resolvePlatformEnv(options.env)
  const shared = await trySystemShare(filename, blob, type, env)
  if (shared) return shared
  return triggerAnchorDownload(filename, blob, env)
}

const CLIPBOARD_SUCCESS_MESSAGE = '已复制到剪贴板。'

function copyFailure(reason: CopyTextFailureReason, message: string): CopyTextResult {
  return { ok: false, method: null, reason, message }
}

function copyWithHiddenTextarea(text: string, doc: Document | undefined): boolean {
  if (!doc || !doc.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return false
  }
  const active = doc.activeElement as HTMLElement | null
  let textarea: HTMLTextAreaElement | undefined
  let appended = false
  try {
    textarea = doc.createElement('textarea')
    textarea.value = text
    textarea.readOnly = true
    textarea.setAttribute('readonly', '')
    textarea.setAttribute('aria-hidden', 'true')
    textarea.tabIndex = -1
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.width = '1px'
    textarea.style.height = '1px'
    textarea.style.padding = '0'
    textarea.style.border = '0'
    textarea.style.opacity = '0'
    textarea.style.fontSize = '16px'
    textarea.style.pointerEvents = 'none'
    doc.body.appendChild(textarea)
    appended = true
    textarea.focus()
    textarea.select()
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, text.length)
    }
    return Boolean(doc.execCommand('copy'))
  } catch {
    return false
  } finally {
    if (textarea && (appended || textarea.parentNode)) removeElement(textarea)
    if (active && typeof active.focus === 'function') {
      try {
        active.focus()
      } catch {
        // Restoring focus is best-effort and must not mask the copy result.
      }
    }
  }
}

export async function copyTextToClipboard(text: string, envInput?: PlatformEnv): Promise<CopyTextResult> {
  const env = resolvePlatformEnv(envInput)
  const secureContext = env.window?.isSecureContext
  const clipboard = env.navigator?.clipboard
  let clipboardError: unknown

  if (secureContext !== false && clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return { ok: true, method: 'clipboard', message: CLIPBOARD_SUCCESS_MESSAGE }
    } catch (error) {
      clipboardError = error
    }
  }

  if (copyWithHiddenTextarea(text, env.document)) {
    return { ok: true, method: 'fallback', message: CLIPBOARD_SUCCESS_MESSAGE }
  }

  if (secureContext === false) {
    return copyFailure(
      'insecure',
      '当前页面不是安全上下文（HTTPS），剪贴板写入受限，兼容复制也未成功。请手动复制内容，或改用 HTTPS 页面后重试。',
    )
  }
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    return copyFailure('unsupported', '当前环境不支持剪贴板写入，兼容复制也未成功。请手动复制内容后重试。')
  }
  const name = errorName(clipboardError)
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return copyFailure('denied', '浏览器拒绝了剪贴板权限，兼容复制也未成功。请允许剪贴板权限后重试，或手动复制内容。')
  }
  if (name === 'SecurityError') {
    return copyFailure(
      'security',
      '浏览器安全策略阻止了剪贴板写入，兼容复制也未成功。请确认页面未被限制并允许剪贴板权限，或手动复制内容。',
    )
  }
  return copyFailure('failed', '复制到剪贴板失败，兼容复制也未成功。请手动复制内容后重试。')
}

function formatMegabytes(bytes: number): string {
  const value = bytes / (1024 * 1024)
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/**
 * Returns a user-facing error for an oversized answer image, or null when the
 * file is within the limit. This check runs before any FileReader/compression.
 */
export function answerImageSizeError(
  file: { name?: string; size?: number },
  maxBytes: number = ANSWER_IMAGE_MAX_BYTES,
): string | null {
  const size = typeof file?.size === 'number' && Number.isFinite(file.size) ? file.size : 0
  if (size <= maxBytes) return null
  const name = typeof file?.name === 'string' && file.name.trim() ? file.name.trim() : '图片'
  return `“${name}”超过单张 ${formatMegabytes(maxBytes)}MB 上限（当前约 ${formatMegabytes(size)}MB），未上传。请压缩或重新选择图片。`
}
