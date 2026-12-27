import React from 'react'
import katex from 'katex'
import { normalizeMathMarkdown } from '../shared/math.ts'

const INLINE_RE = /(\\\([\s\S]+?\\\)|\$(?:\\.|[^$\n])+?\$|\*\*[^*\n]+\*\*|`[^`\n]+`|!\[[^\]]*\]\([^)\n]+\)|\[[^\]\n]+\]\([^)\n]+\))/g

function katexHtml(tex: string, display: boolean): string {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, errorColor: 'currentColor', strict: 'ignore', trust: false, output: 'htmlAndMathml' })
  } catch {
    return `<code>${escapeHtml(tex)}</code>`
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function safeLinkUrl(url: string): string | null {
  const u = url.trim()
  if (/^https?:\/\//i.test(u) || /^\.{0,2}\/(?!\/)/.test(u) || u.startsWith('#')) return u
  return null
}

function safeImageUrl(url: string): string | null {
  const u = url.trim()
  if (/^https?:\/\//i.test(u) || /^\.{0,2}\/(?!\/)/.test(u) || /^data:image\/(?:png|jpeg|webp|gif);/i.test(u)) return u
  return null
}

export function renderInline(text: string, keyBase = 'i'): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let last = 0
  let idx = 0
  for (const m of text.matchAll(INLINE_RE)) {
    const start = m.index ?? 0
    if (start > last) nodes.push(text.slice(last, start))
    const token = m[0]
    const key = `${keyBase}-${idx++}`
    if (token.startsWith('\\(') && token.endsWith('\\)')) {
      const tex = token.slice(2, -2).trim()
      nodes.push(<span key={key} className="dsl-math" dangerouslySetInnerHTML={{ __html: katexHtml(tex, false) }} />)
    } else if (token.startsWith('$') && token.endsWith('$')) {
      const tex = token.slice(1, -1).trim()
      nodes.push(<span key={key} className="dsl-math" dangerouslySetInnerHTML={{ __html: katexHtml(tex, false) }} />)
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>)
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key} className="dsl-inline-code">{token.slice(1, -1)}</code>)
    } else if (token.startsWith('![')) {
      const m2 = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(token)
      const url = m2 ? safeImageUrl(m2[2]!) : null
      if (url) nodes.push(<img key={key} className="dsl-md-image" src={url} alt={m2?.[1] ?? ''} loading="lazy" />)
      else nodes.push(token)
    } else if (token.startsWith('[')) {
      const m2 = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      const url = m2 ? safeLinkUrl(m2[2]!) : null
      if (url) nodes.push(<a key={key} href={url} target="_blank" rel="noreferrer noopener" referrerPolicy="no-referrer">{renderInline(m2![1]!, key)}</a>)
      else nodes.push(token)
    } else {
      nodes.push(token)
    }
    last = start + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function renderLines(block: string, keyBase: string): React.ReactNode[] {
  const lines = block.split('\n')
  const nodes: React.ReactNode[] = []
  let listItems: string[] = []
  let ordered = false
  const flushList = () => {
    if (!listItems.length) return
    const Tag = ordered ? 'ol' : 'ul'
    nodes.push(<Tag key={`${keyBase}-list-${nodes.length}`} className="dsl-md-list">
      {listItems.map((item, i) => <li key={i}>{renderInline(item, `${keyBase}-li-${i}`)}</li>)}
    </Tag>)
    listItems = []
  }
  lines.forEach((line, i) => {
    const trimmed = line.trim()
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (heading) {
      flushList()
      const level = Math.min(4, heading[1]!.length + 1)
      const Tag = (`h${level}`) as any
      nodes.push(<Tag key={`${keyBase}-h-${i}`} className={`dsl-md-heading dsl-md-heading--${heading[1]!.length}`}>{renderInline(heading[2]!, `${keyBase}-h-${i}`)}</Tag>)
      return
    }
    const ul = /^[-*•]\s+(.+)$/.exec(trimmed)
    const ol = /^(\d+)[.)、]\s+(.+)$/.exec(trimmed)
    if (ul) { if (ordered) flushList(); ordered = false; listItems.push(ul[1]!); return }
    if (ol) { if (!ordered && listItems.length) flushList(); ordered = true; listItems.push(ol[2]!); return }
    flushList()
    if (!trimmed) { nodes.push(<div key={`${keyBase}-gap-${i}`} className="dsl-md-gap" />); return }
    nodes.push(<div key={`${keyBase}-line-${i}`} className="dsl-md-line">{renderInline(line, `${keyBase}-l-${i}`)}</div>)
  })
  flushList()
  return nodes
}

/** Safe Markdown/LaTeX renderer: headings, lists, bold, code, links, images and KaTeX math. */
export function MathText({ text, className }: { text: string; className?: string }) {
  // Normalize bare/linear math from legacy or occasional model misses before
  // parsing, so existing previews and imported questions render without a
  // data migration.
  const content = normalizeMathMarkdown(text)
  const nodes: React.ReactNode[] = []
  // Display math can span lines: $$...$$ or \[...\].
  const displayRe = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])/g
  let last = 0
  let idx = 0
  for (const m of content.matchAll(displayRe)) {
    const start = m.index ?? 0
    if (start > last) {
      const textPart = content.slice(last, start)
      textPart.split(/\n{2,}/).forEach((block, bi) => {
        if (!block.trim()) return
        nodes.push(<p key={`b-${idx}-${bi}`} className="dsl-md-p">{renderLines(block, `b-${idx}-${bi}`)}</p>)
      })
    }
    const token = m[0]
    const tex = token.startsWith('$$') ? token.slice(2, -2).trim() : token.slice(2, -2).trim()
    nodes.push(<div key={`dm-${idx}`} className="dsl-math dsl-math--block" dangerouslySetInnerHTML={{ __html: katexHtml(tex, true) }} />)
    last = start + token.length
    idx++
  }
  if (last < content.length) {
    const tail = content.slice(last)
    tail.split(/\n{2,}/).forEach((block, bi) => {
      if (!block.trim()) return
      nodes.push(<p key={`tail-${bi}`} className="dsl-md-p">{renderLines(block, `tail-${bi}`)}</p>)
    })
  }
  if (nodes.length === 0) return null
  return <div className={`dsl-md ${className ?? ''}`}>{nodes}</div>
}

/** Short one-line preview helper for dense lists; markup is intentionally stripped, full content uses MathText. */
export function plainPreview(text: string, max = 140): string {
  const s = String(text ?? '')
    .replace(/\$\$[\s\S]*?\$\$/g, ' [公式] ')
    .replace(/\\\([\s\S]*?\\\)/g, ' [公式] ')
    .replace(/\$[^$\n]*\$/g, ' [公式] ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '[图片]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*`>_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}
