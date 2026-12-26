import React from 'react'
// The client bundler inlines CSS imported from this module as text.
// @ts-ignore -- esbuild loads .css with the text loader
import css from './graph.css'
import type {
  EdgeRelation, GraphPayload, ImportCommitResult, ImportPreview, KnowledgeEdge, KnowledgeNode,
  NodeDetail, NodeKind, Question,
} from '../../shared/types.ts'
import { api } from '../api.ts'
import { useDsl, type DslAppApi, type NavIntent } from '../app.tsx'
import { Badge, Button, EmptyState, Field, IconButton, InlineNotice, MasteryBadge, Modal, ProgressRing, cx } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { MathText, plainPreview } from '../math.tsx'

/* ─────────────────────────────  Domain constants  ───────────────────────────── */

const NODE_KINDS: NodeKind[] = ['concept', 'mistake', 'technique', 'formula', 'pitfall', 'example', 'link', 'other']
const CHILD_KINDS: NodeKind[] = ['mistake', 'technique', 'formula', 'pitfall', 'example', 'link', 'concept', 'other']
const KIND_ORDER: Record<NodeKind, number> = { concept: 0, mistake: 1, technique: 2, formula: 3, pitfall: 4, example: 5, link: 6, other: 7 }
const KIND_LABEL: Record<NodeKind, string> = {
  concept: '概念', mistake: '错题', technique: '技巧', formula: '公式', pitfall: '易错点', example: '例题', link: '相关', other: '其他',
}
const REL_ORDER: EdgeRelation[] = ['prerequisite', 'contains', 'applies', 'related', 'contrast']
const REL_STYLES: Record<EdgeRelation, { label: string; colorKey: 'ink2' | 'borderStrong' | 'muted' | 'warning'; width: number; dash: number[]; head: 'filled' | 'hollow' | 'none'; diamond?: boolean }> = {
  prerequisite: { label: '先修', colorKey: 'ink2', width: 1.6, dash: [], head: 'filled' },
  contains: { label: '包含', colorKey: 'borderStrong', width: 1.25, dash: [], head: 'hollow' },
  applies: { label: '适用', colorKey: 'muted', width: 1.25, dash: [6, 3, 2, 3], head: 'hollow' },
  related: { label: '关联', colorKey: 'muted', width: 1.3, dash: [4, 4], head: 'none' },
  contrast: { label: '易混', colorKey: 'warning', width: 2, dash: [1, 4], head: 'none', diamond: true },
}
const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' }, { value: 'pending', label: '待确认' },
  { value: 'wrong', label: '有错题' }, { value: 'weak', label: '待巩固' },
]
type StatusFilter = 'all' | 'pending' | 'wrong' | 'weak'
const MIN_ZOOM = 0.35
const MAX_ZOOM = 2.4
const TAU = Math.PI * 2
const FALLBACK_FONT = '"SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
const CONCEPT_FONT = '600 14.5px'
const ATTACH_FONT = '600 12px'

/* ─────────────────────────────  Colour palette  ───────────────────────────── */

type ColorKey = 'bg' | 'surface' | 'surface2' | 'ink' | 'ink2' | 'muted' | 'border' | 'borderStrong' | 'accent' | 'accentSoft'
  | 'error' | 'errorSoft' | 'warning' | 'warningSoft' | 'success' | 'successSoft' | 'ai' | 'aiSoft' | 'gold' | 'goldSoft' | 'masteryTrack'

interface Palette extends Record<ColorKey, string> {
  mastery: [string, string, string, string]
  focus: string
  fontFamily: string
  dark: boolean
}

const FALLBACK_PALETTE: Palette = {
  bg: '#F4EFE5', surface: '#FFFDF8', surface2: '#F8F2E7', ink: '#22251E', ink2: '#3B3E34', muted: '#5E6153',
  border: '#D9D1C0', borderStrong: '#8B826E', accent: '#176C62', accentSoft: '#DDEFE8',
  error: '#B44231', errorSoft: '#F9E6E0', warning: '#8A5310', warningSoft: '#F5E7CE',
  success: '#2F6F49', successSoft: '#DEECDD', ai: '#6E5799', aiSoft: '#EDE7F5', gold: '#9A6516', goldSoft: '#F6E8C9',
  masteryTrack: '#E7DFD0', mastery: ['#B64033', '#B35C22', '#647720', '#2F6F49'], focus: '#0B5D55', fontFamily: FALLBACK_FONT, dark: false,
}

const PALETTE_VARS: Array<[Exclude<ColorKey, 'masteryTrack'>, string]> = [
  ['bg', '--dsl-bg'], ['surface', '--dsl-surface'], ['surface2', '--dsl-surface-2'], ['ink', '--dsl-ink'], ['ink2', '--dsl-ink-2'],
  ['muted', '--dsl-muted'], ['border', '--dsl-border'], ['borderStrong', '--dsl-border-strong'], ['accent', '--dsl-accent'],
  ['accentSoft', '--dsl-accent-soft'], ['error', '--dsl-error'], ['errorSoft', '--dsl-error-soft'], ['warning', '--dsl-warning'],
  ['warningSoft', '--dsl-warning-soft'], ['success', '--dsl-success'], ['successSoft', '--dsl-success-soft'], ['ai', '--dsl-ai'],
  ['aiSoft', '--dsl-ai-soft'], ['gold', '--dsl-gold'], ['goldSoft', '--dsl-gold-soft'],
]

function parseColor(color: string): [number, number, number] | null {
  const s = String(color ?? '').trim()
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s)
  if (m) {
    const h = m[1]!
    if (h.length === 3) return [parseInt(h[0]! + h[0], 16), parseInt(h[1]! + h[1], 16), parseInt(h[2]! + h[2], 16)]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(s)
  if (m) {
    const p = m[1]!.split(/[,\s/]+/).filter(Boolean).map(Number)
    if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite)) return [p[0]!, p[1]!, p[2]!]
  }
  return null
}

function withAlpha(color: string, alpha: number): string {
  const rgb = parseColor(color)
  const a = clamp(alpha, 0, 1)
  if (!rgb) return color
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`
}

function luminance(color: string): number {
  const rgb = parseColor(color) ?? [255, 253, 248]
  const lin = rgb.map(v => { const n = v / 255; return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) })
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!
}

function readPalette(el: HTMLElement): Palette {
  let style: CSSStyleDeclaration
  try { style = getComputedStyle(el) } catch { return FALLBACK_PALETTE }
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  const next: Palette = {
    ...FALLBACK_PALETTE,
    fontFamily: read('--dsl-font-sans', FALLBACK_FONT),
    mastery: [
      read('--dsl-mastery-0', FALLBACK_PALETTE.mastery[0]), read('--dsl-mastery-1', FALLBACK_PALETTE.mastery[1]),
      read('--dsl-mastery-2', FALLBACK_PALETTE.mastery[2]), read('--dsl-mastery-3', FALLBACK_PALETTE.mastery[3]),
    ],
    focus: read('--dsl-focus', FALLBACK_PALETTE.focus),
  }
  for (const [key, cssVar] of PALETTE_VARS) next[key] = read(cssVar, FALLBACK_PALETTE[key])
  const mt = style.getPropertyValue('--dsl-mastery-track').trim()
  next.masteryTrack = mt || next.border
  next.dark = luminance(next.surface) < 0.4
  return next
}

function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)) }

/** Width of the side panel + its gaps, but only when the panel overlays a stage wide enough to leave a map strip. */
function panelInsetFor(stageWidth: number, hasPanel: boolean): number {
  if (!hasPanel || typeof window === 'undefined' || window.innerWidth < 768 || stageWidth < 560) return 0
  return 442
}

/* ─────────────────────────────  Formatting & node predicates  ───────────────────────────── */

function errorText(error: unknown, fallback: string): string {
  const e = error as { message?: unknown } | null
  return typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : fallback
}

function isNodeNotFound(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  return e?.code === 'NODE_NOT_FOUND' || /不存在/.test(String(e?.message ?? ''))
}

function normalizeTitle(title: string): string {
  const s = String(title ?? '').replace(/\s+/g, ' ').trim()
  return s || '未命名知识点'
}

function wrongCountOf(node: KnowledgeNode): number {
  const a = Number.isFinite(Number(node.wrongCount)) ? Number(node.wrongCount) : 0
  const b = node.mastery?.redFlag ? Number(node.mastery.wrongCount) || 0 : 0
  return Math.max(a, b, node.mastery?.redFlag ? 1 : 0)
}

function hasMasteryView(node: KnowledgeNode): boolean {
  const m = node.mastery
  return node.status !== 'pending' && !!m && m.evidenceCount > 0 && m.band !== 'none'
}

function isWeakNode(node: KnowledgeNode): boolean {
  return hasMasteryView(node) && (node.mastery!.band === 'red' || node.mastery!.band === 'orange')
}

function matchesStatusFilter(node: KnowledgeNode, filter: StatusFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'pending') return node.status === 'pending'
  if (filter === 'wrong') return wrongCountOf(node) > 0 || node.mastery?.redFlag === true
  return isWeakNode(node)
}

function compareNodes(a: KnowledgeNode, b: KnowledgeNode): number {
  return (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9)
    || normalizeTitle(a.title).localeCompare(normalizeTitle(b.title), 'zh-CN')
    || a.id.localeCompare(b.id)
}

function kindColor(kind: NodeKind, palette: Palette): string {
  switch (kind) {
    case 'mistake': case 'pitfall': return palette.error
    case 'technique': return palette.accent
    case 'formula': return palette.gold
    case 'example': return palette.ai
    case 'link': case 'other': return palette.muted
  }
  return palette.accent
}

function parseTagsInput(value: string): string[] {
  return [...new Set(value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean))]
}

function formatRelativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const diff = Math.max(0, now - t)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day} 天前`
  return formatShortDate(iso, now)
}

function formatShortDate(iso: string | undefined, now = Date.now()): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return `${sameYear ? '' : `${d.getFullYear()}-`}${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatEffect(value: number): string {
  const n = Number.isFinite(value) ? value : 0
  const fixed = n.toFixed(1)
  return n > 0 ? `+${fixed}` : fixed
}

function mergeSessions(base: GraphPayload['sessions'], incoming: GraphPayload['sessions']): GraphPayload['sessions'] {
  const map = new Map<string, GraphPayload['sessions'][number]>()
  for (const s of base) map.set(s.id, s)
  for (const s of incoming) map.set(s.id, s)
  return [...map.values()]
}

/* ─────────────────────────────  Deterministic graph layout  ───────────────────────────── */

interface LayoutNode {
  id: string
  node: KnowledgeNode
  kind: NodeKind
  cx: number
  cy: number
  w: number
  h: number
  depth: number
  parentId: string | null
  childIds: string[]
  label: string
  leafCount: number
}

interface LayoutBounds { minX: number; minY: number; maxX: number; maxY: number }
interface GraphLayout { nodes: LayoutNode[]; byId: Map<string, LayoutNode>; bounds: LayoutBounds | null; compact: boolean }
interface Rect { x: number; y: number; w: number; h: number }

const EMPTY_LAYOUT: GraphLayout = { nodes: [], byId: new Map(), bounds: null, compact: false }

function estimateTextWidth(text: string, fontSize: number): number {
  let w = 0
  for (const ch of text) w += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? fontSize : (/\s/.test(ch) ? fontSize * 0.3 : fontSize * 0.56)
  return w
}

function fitText(measure: CanvasRenderingContext2D | null, text: string, font: string, fontSize: number, maxWidth: number): string {
  const value = normalizeTitle(text)
  const widthOf = (s: string) => {
    if (measure) { measure.font = font; return measure.measureText(s).width }
    return estimateTextWidth(s, fontSize)
  }
  if (widthOf(value) <= maxWidth) return value
  const chars = [...value]
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (widthOf(chars.slice(0, mid).join('') + '…') <= maxWidth) lo = mid
    else hi = mid - 1
  }
  const cut = chars.slice(0, Math.max(1, lo)).join('').trimEnd()
  return `${cut || chars[0] || ''}…`
}

function nodeDimensions(node: KnowledgeNode, measure: CanvasRenderingContext2D | null, fontFamily: string, compact: boolean): { w: number; h: number; label: string } {
  const raw = normalizeTitle(node.title)
  if (node.kind === 'concept') {
    const maxText = compact ? 122 : 148
    const font = `${CONCEPT_FONT} ${fontFamily}`
    const label = fitText(measure, raw, font, 14.5, maxText)
    let tw = measure ? (measure.font = font, measure.measureText(label).width) : estimateTextWidth(label, 14.5)
    tw = Math.min(maxText, tw)
    return { w: clamp(62 + tw, 148, 214), h: 46, label }
  }
  const maxText = compact ? 88 : 108
  const font = `${ATTACH_FONT} ${fontFamily}`
  const label = fitText(measure, raw, font, 12, maxText)
  let tw = measure ? (measure.font = font, measure.measureText(label).width) : estimateTextWidth(label, 12)
  tw = Math.min(maxText, tw)
  return { w: clamp(48 + tw, 88, 158), h: 28, label }
}

/** Top-down tidy tree: depth controls y, subtree extents allocate x; pinned nodes keep their saved centre. */
function buildLayout(nodes: KnowledgeNode[], measure: CanvasRenderingContext2D | null, fontFamily: string): GraphLayout {
  if (!nodes.length) return EMPTY_LAYOUT
  const compact = nodes.length > 150
  const H_GAP = compact ? 14 : 24
  const ROOT_GAP = compact ? 36 : 64
  const V_GAP = compact ? 42 : 58
  const ordered = [...nodes].sort(compareNodes)
  const nodeById = new Map<string, KnowledgeNode>()
  const dims = new Map<string, { w: number; h: number; label: string }>()
  for (const n of ordered) {
    nodeById.set(n.id, n)
    dims.set(n.id, nodeDimensions(n, measure, fontFamily, compact))
  }
  const rawChildren = new Map<string, KnowledgeNode[]>()
  const rawRoots: KnowledgeNode[] = []
  for (const n of ordered) rawChildren.set(n.id, [])
  for (const n of ordered) {
    if (n.parentId && n.parentId !== n.id && nodeById.has(n.parentId)) rawChildren.get(n.parentId)!.push(n)
    else rawRoots.push(n)
  }
  const state = new Map<string, 0 | 1 | 2>()
  const layoutChildren = new Map<string, string[]>()
  const layoutParent = new Map<string, string | null>()
  const depthMap = new Map<string, number>()
  const rootIds: string[] = []
  const visit = (n: KnowledgeNode, parent: string | null, depth: number): boolean => {
    if ((state.get(n.id) ?? 0) !== 0) return false
    state.set(n.id, 1)
    layoutParent.set(n.id, parent)
    depthMap.set(n.id, depth)
    const kids: string[] = []
    for (const c of rawChildren.get(n.id) ?? []) {
      if ((state.get(c.id) ?? 0) === 0 && visit(c, n.id, depth + 1)) kids.push(c.id)
    }
    layoutChildren.set(n.id, kids)
    state.set(n.id, 2)
    return true
  }
  for (const r of rawRoots) if (visit(r, null, 0)) rootIds.push(r.id)
  for (const n of ordered) if ((state.get(n.id) ?? 0) === 0 && visit(n, null, 0)) rootIds.push(n.id)

  const widthMap = new Map<string, number>()
  const leafMap = new Map<string, number>()
  const calcWidth = (id: string): number => {
    const cached = widthMap.get(id)
    if (cached !== undefined) return cached
    const kids = layoutChildren.get(id) ?? []
    let total = 0
    let leaves = 0
    for (let i = 0; i < kids.length; i++) {
      const cw = calcWidth(kids[i]!)
      total += cw + (i ? H_GAP : 0)
      leaves += leafMap.get(kids[i]!) ?? 1
    }
    const w = Math.max(dims.get(id)!.w, kids.length ? total : 0)
    widthMap.set(id, w)
    leafMap.set(id, kids.length ? leaves : 1)
    return w
  }
  for (const rid of rootIds) calcWidth(rid)

  const cxMap = new Map<string, number>()
  const place = (id: string, left: number) => {
    const width = widthMap.get(id) ?? dims.get(id)!.w
    cxMap.set(id, left + width / 2)
    const kids = layoutChildren.get(id) ?? []
    if (!kids.length) return
    let kidsTotal = 0
    kids.forEach((k, i) => { kidsTotal += (widthMap.get(k) ?? 0) + (i ? H_GAP : 0) })
    let x = left + (width - kidsTotal) / 2
    for (const k of kids) {
      place(k, x)
      x += (widthMap.get(k) ?? 0) + H_GAP
    }
  }
  let cursor = 0
  for (const rid of rootIds) {
    place(rid, cursor)
    cursor += (widthMap.get(rid) ?? 0) + ROOT_GAP
  }

  let maxDepth = 0
  for (const d of depthMap.values()) maxDepth = Math.max(maxDepth, d)
  const rowHeight = new Array<number>(maxDepth + 1).fill(0)
  for (const n of ordered) {
    const d = depthMap.get(n.id)
    if (d === undefined) continue
    rowHeight[d] = Math.max(rowHeight[d]!, dims.get(n.id)!.h)
  }
  const rowTop = new Array<number>(maxDepth + 1).fill(0)
  let y = 0
  for (let d = 0; d <= maxDepth; d++) { rowTop[d] = y; y += rowHeight[d]! + V_GAP }

  const out: LayoutNode[] = []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of ordered) {
    const d = depthMap.get(n.id)
    if (d === undefined) continue
    const dim = dims.get(n.id)!
    let cx = cxMap.get(n.id) ?? 0
    let cy = rowTop[d]! + rowHeight[d]! / 2
    if (n.pinned && Number.isFinite(n.positionX) && Number.isFinite(n.positionY)) {
      cx = Number(n.positionX)
      cy = Number(n.positionY)
    }
    const ln: LayoutNode = {
      id: n.id, node: n, kind: n.kind, cx, cy, w: dim.w, h: dim.h, depth: d,
      parentId: layoutParent.get(n.id) ?? null, childIds: layoutChildren.get(n.id) ?? [],
      label: dim.label, leafCount: leafMap.get(n.id) ?? 1,
    }
    out.push(ln)
    minX = Math.min(minX, cx - dim.w / 2); maxX = Math.max(maxX, cx + dim.w / 2)
    minY = Math.min(minY, cy - dim.h / 2); maxY = Math.max(maxY, cy + dim.h / 2)
  }
  out.sort((a, b) => a.depth - b.depth || a.cx - b.cx || a.id.localeCompare(b.id))
  return {
    nodes: out,
    byId: new Map(out.map(n => [n.id, n])),
    bounds: out.length ? { minX, minY, maxX, maxY } : null,
    compact,
  }
}

/* ─────────────────────────────  Canvas primitives  ───────────────────────────── */

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, Math.min(w, h) / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function boundaryPoint(l: LayoutNode, towardX: number, towardY: number, margin: number): { x: number; y: number } {
  const dx = towardX - l.cx
  const dy = towardY - l.cy
  if (Math.abs(dx) + Math.abs(dy) < 0.001) return { x: l.cx, y: l.cy }
  const halfW = l.w / 2 + margin
  const halfH = l.h / 2 + margin
  const scale = 1 / Math.max(Math.abs(dx) / halfW, Math.abs(dy) / halfH)
  return { x: l.cx + dx * scale, y: l.cy + dy * scale }
}

function stableHash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}

function drawCanvasBadge(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, fill: string, ink: string, stroke: string): void {
  ctx.save()
  ctx.setLineDash([])
  ctx.beginPath()
  ctx.arc(x, y, 8.5, 0, TAU)
  ctx.fillStyle = fill
  ctx.fill()
  ctx.lineWidth = 1.8
  ctx.strokeStyle = stroke
  ctx.stroke()
  ctx.fillStyle = ink
  ctx.font = '700 11px ' + FALLBACK_FONT
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x, y + 0.6)
  ctx.restore()
}

function drawNodeLabelPill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, palette: Palette, font: string, alpha: number): void {
  ctx.save()
  ctx.font = `600 11px ${font}`
  const t = fitText(null, text, `600 11px ${font}`, 11, 118)
  const tw = ctx.measureText(t).width
  const pw = tw + 16
  const ph = 21
  ctx.globalAlpha *= alpha
  roundedRectPath(ctx, x - pw / 2, y - ph / 2, pw, ph, 10.5)
  ctx.fillStyle = withAlpha(palette.surface, 0.96)
  ctx.fill()
  ctx.strokeStyle = withAlpha(palette.border, 0.9)
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = palette.ink2
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(t, x, y + 0.5)
  ctx.restore()
}

interface HoverInfo { id: string; left: number; top: number; below: boolean }

type Gesture =
  | { mode: 'none' }
  | { mode: 'pan'; pointerId: number; startX: number; startY: number; startCam: { x: number; y: number; k: number }; moved: boolean }
  | { mode: 'pinch'; startDist: number; startMid: { x: number; y: number }; startCam: { x: number; y: number; k: number }; anchorWorld: { x: number; y: number }; moved: boolean }

function drawNodeOnCanvas(
  ctx: CanvasRenderingContext2D,
  l: LayoutNode,
  palette: Palette,
  font: string,
  opts: { selected: boolean; hovered: boolean; matched: boolean; emphasized: boolean; compact: boolean; zoom: number },
): void {
  const { node, kind, cx, cy, w, h, zoom, compact } = { ...l, ...opts }
  const { selected, hovered, matched, emphasized } = opts
  const active = selected || hovered || matched
  const x = cx - w / 2
  const y = cy - h / 2
  const isConcept = kind === 'concept'
  const pending = node.status === 'pending'
  const mastery = node.mastery
  const hasM = hasMasteryView(node)
  const wrong = wrongCountOf(node) > 0 || mastery?.redFlag === true
  const category = kindColor(kind, palette)
  const radius = isConcept ? 16 : 14
  const showLabel = active || (isConcept ? zoom >= 0.5 : (compact ? false : zoom >= 0.62))

  ctx.save()
  // A soft halo marks unresolved mistakes without relying on colour alone.
  if (wrong) {
    ctx.save()
    ctx.globalAlpha *= emphasized ? 0.95 : 0.4
    roundedRectPath(ctx, x - 4, y - 4, w + 8, h + 8, radius + 4)
    ctx.strokeStyle = withAlpha(palette.error, 0.2)
    ctx.lineWidth = 6
    ctx.stroke()
    ctx.restore()
  }

  if (!compact && emphasized) {
    ctx.save()
    ctx.shadowColor = withAlpha(palette.ink, 0.11)
    ctx.shadowBlur = 11
    ctx.shadowOffsetY = 3
    roundedRectPath(ctx, x, y, w, h, radius)
    ctx.fillStyle = pending ? withAlpha(palette.surface2, 0.82) : palette.surface
    ctx.fill()
    ctx.restore()
  }

  // Paper card + a restrained mastery/category wash.
  ctx.save()
  roundedRectPath(ctx, x, y, w, h, radius)
  ctx.clip()
  ctx.fillStyle = pending ? withAlpha(palette.surface2, 0.72) : palette.surface
  ctx.fillRect(x, y, w, h)
  if (!pending) {
    const tint = isConcept ? (hasM ? mastery!.color : palette.accent) : category
    if (compact) {
      ctx.fillStyle = withAlpha(tint, isConcept ? (hasM ? 0.09 : 0.035) : 0.085)
      ctx.fillRect(x, y, w, h)
    } else {
      const grad = ctx.createLinearGradient(x, y, x + w, y + h)
      grad.addColorStop(0, withAlpha(tint, isConcept ? (hasM ? 0.17 : 0.055) : 0.15))
      grad.addColorStop(0.62, withAlpha(tint, isConcept ? 0.035 : 0.04))
      grad.addColorStop(1, withAlpha(tint, 0))
      ctx.fillStyle = grad
      ctx.fillRect(x, y, w, h)
    }
  }
  ctx.restore()

  ctx.save()
  roundedRectPath(ctx, x, y, w, h, radius)
  ctx.lineWidth = isConcept ? 1.3 : 1.1
  ctx.strokeStyle = pending
    ? withAlpha(palette.muted, 0.82)
    : isConcept
      ? (hasM ? withAlpha(mastery!.color, 0.5) : withAlpha(palette.borderStrong, 0.8))
      : withAlpha(category, 0.38)
  if (pending) ctx.setLineDash([4.2, 3.2])
  ctx.stroke()
  ctx.restore()

  // Mastery ring (concept) or a small mastery ring / category dot (attachment).
  ctx.save()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (isConcept) {
    const ringX = x + 22
    const r = 10.5
    ctx.lineWidth = 3
    ctx.strokeStyle = withAlpha(palette.masteryTrack, 0.95)
    ctx.beginPath(); ctx.arc(ringX, cy, r, 0, TAU); ctx.stroke()
    if (pending) {
      ctx.setLineDash([2.4, 2.4])
      ctx.strokeStyle = withAlpha(palette.muted, 0.78)
      ctx.beginPath(); ctx.arc(ringX, cy, r, 0, TAU); ctx.stroke()
      ctx.setLineDash([])
      ctx.fillStyle = palette.muted
      ctx.font = `700 10px ${font}`
      ctx.fillText('?', ringX, cy + 0.5)
    } else if (hasM) {
      const end = -Math.PI / 2 + TAU * clamp(Number(mastery!.value) / 100, 0, 1)
      ctx.strokeStyle = mastery!.color
      ctx.lineCap = 'round'
      ctx.beginPath(); ctx.arc(ringX, cy, r, -Math.PI / 2, end); ctx.stroke()
      ctx.lineCap = 'butt'
      if (zoom >= 0.62 || active) {
        ctx.fillStyle = palette.ink
        ctx.font = `700 9.5px ${font}`
        ctx.fillText(String(Math.round(mastery!.value)), ringX, cy + 0.7)
      }
    } else {
      ctx.fillStyle = withAlpha(palette.muted, 0.85)
      ctx.font = `700 10px ${font}`
      ctx.fillText('–', ringX, cy + 0.5)
    }
  } else {
    const dotX = x + 18
    if (hasM && !pending) {
      const r = 6
      ctx.lineWidth = 2.1
      ctx.strokeStyle = withAlpha(palette.masteryTrack, 0.95)
      ctx.beginPath(); ctx.arc(dotX, cy, r, 0, TAU); ctx.stroke()
      ctx.strokeStyle = mastery!.color
      ctx.lineCap = 'round'
      ctx.beginPath(); ctx.arc(dotX, cy, r, -Math.PI / 2, -Math.PI / 2 + TAU * clamp(Number(mastery!.value) / 100, 0, 1)); ctx.stroke()
      ctx.lineCap = 'butt'
    }
    ctx.beginPath(); ctx.arc(dotX, cy, 2.7, 0, TAU)
    ctx.fillStyle = pending ? palette.muted : category
    ctx.fill()
  }
  ctx.restore()

  // Title, clipped by the pre-measured layout label.
  ctx.save()
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  if (showLabel) {
    ctx.font = `${isConcept ? CONCEPT_FONT : ATTACH_FONT} ${font}`
    ctx.fillStyle = pending ? withAlpha(palette.muted, 0.96) : palette.ink
    ctx.fillText(l.label, x + (isConcept ? 43 : 31), cy + 0.6)
  } else if (isConcept) {
    roundedRectPath(ctx, x + 45, cy - 2, Math.max(20, w - 61), 4, 2)
    ctx.fillStyle = withAlpha(palette.muted, 0.3)
    ctx.fill()
  }
  ctx.restore()

  // State badges: dashed '?' for pending, a red '!' for unresolved mistakes.
  if (pending) drawCanvasBadge(ctx, x + w - 3, y + 3, '?', palette.surface, palette.warning, palette.warning)
  if (wrong) {
    const wx = pending ? x + 3 : x + w - 3
    if (!pending) drawCanvasBadge(ctx, wx, y + 3, '!', palette.error, palette.surface, palette.surface)
    else drawCanvasBadge(ctx, wx, y + 3, '!', palette.error, palette.surface, palette.surface)
  }

  // Focus / search / selection rings are drawn in screen-constant stroke width.
  if (matched || hovered || selected) {
    ctx.save()
    ctx.globalAlpha = 1
    ctx.setLineDash([])
    if (matched) {
      roundedRectPath(ctx, x - 3.5, y - 3.5, w + 7, h + 7, radius + 3.5)
      ctx.strokeStyle = palette.accent
      ctx.lineWidth = 2 / zoom
      ctx.stroke()
    }
    if (hovered && !selected) {
      roundedRectPath(ctx, x - 3, y - 3, w + 6, h + 6, radius + 3)
      ctx.strokeStyle = withAlpha(palette.accent, 0.85)
      ctx.lineWidth = 1.6 / zoom
      ctx.stroke()
    }
    if (selected) {
      roundedRectPath(ctx, x - 5.5, y - 5.5, w + 11, h + 11, radius + 5.5)
      ctx.strokeStyle = palette.ink
      ctx.lineWidth = 3 / zoom
      ctx.stroke()
    }
    ctx.restore()
  }
  ctx.restore()
}

export function GraphPage(): React.ReactElement {
  const { activeSpace, settings, intent, navigate, toast, refreshKey, theme, reducedMotion } = useDsl()
  const spaceId = activeSpace.id
  const [graph, setGraph] = React.useState<GraphPayload | null>(null)
  const [graphLoading, setGraphLoading] = React.useState(true)
  const [refreshing, setRefreshing] = React.useState(false)
  const [graphError, setGraphError] = React.useState<string | null>(null)
  const [sessions, setSessions] = React.useState<GraphPayload['sessions']>([])
  const [sessionFilter, setSessionFilter] = React.useState('')
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all')
  const [query, setQuery] = React.useState('')
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [searchIndex, setSearchIndex] = React.useState(0)
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<NodeDetail | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [panelError, setPanelError] = React.useState<string | null>(null)
  const [adopting, setAdopting] = React.useState(false)
  const [hover, setHover] = React.useState<HoverInfo | null>(null)
  const [zoomPct, setZoomPct] = React.useState(100)
  const [legendOpen, setLegendOpen] = React.useState<boolean>(() => typeof window !== 'undefined' && window.innerWidth >= 1024)
  const [reloadNonce, setReloadNonce] = React.useState(0)
  const [announcement, setAnnouncement] = React.useState('')
  const [addRequest, setAddRequest] = React.useState<{ parentId?: string; kind?: NodeKind } | null>(null)
  const [editOpen, setEditOpen] = React.useState(false)
  const [edgeOpen, setEdgeOpen] = React.useState(false)
  const [deleteTarget, setDeleteTarget] = React.useState<KnowledgeNode | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const [deleteError, setDeleteError] = React.useState<string | null>(null)
  const deletingRef = React.useRef(false)
  deletingRef.current = deleting
  const [shareOpen, setShareOpen] = React.useState(false)

  const stageRef = React.useRef<HTMLDivElement>(null)
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const searchWrapRef = React.useRef<HTMLDivElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const spaceIdRef = React.useRef(spaceId)
  spaceIdRef.current = spaceId
  const reducedMotionRef = React.useRef(reducedMotion)
  reducedMotionRef.current = reducedMotion
  const graphRef = React.useRef<GraphPayload | null>(null)
  const selectedIdRef = React.useRef<string | null>(null)
  const sessionFilterRef = React.useRef('')
  const graphSeqRef = React.useRef(0)
  const detailSeqRef = React.useRef(0)
  const layoutRef = React.useRef<GraphLayout>(EMPTY_LAYOUT)
  const hitRectsRef = React.useRef<Map<string, Rect>>(new Map())
  const sizeRef = React.useRef({ w: 0, h: 0, dpr: 1 })
  const cameraRef = React.useRef({ x: 0, y: 0, k: 1 })
  const zoomPctRef = React.useRef(100)
  const cameraAnimRef = React.useRef(0)
  const rafRef = React.useRef(0)
  const paletteRef = React.useRef<Palette | null>(null)
  const fontFamilyRef = React.useRef(FALLBACK_FONT)
  const measureCtxRef = React.useRef<CanvasRenderingContext2D | null>(null)
  const pendingFitRef = React.useRef(true)
  const cameraReadyRef = React.useRef(false)
  const pendingCenterIdRef = React.useRef<string | null>(null)
  const hoverIdRef = React.useRef<string | null>(null)
  const hoverRef = React.useRef<HoverInfo | null>(null)
  hoverRef.current = hover
  const emphasisSetRef = React.useRef<Set<string>>(new Set())
  const searchSetRef = React.useRef<Set<string>>(new Set())
  const narrowingRef = React.useRef(false)
  const pointersRef = React.useRef<Map<number, { x: number; y: number }>>(new Map())
  const gestureRef = React.useRef<Gesture>({ mode: 'none' })
  const prevSpaceRef = React.useRef(spaceId)
  const handledIntentRef = React.useRef<object | null>(null)
  const intentFallbackRef = React.useRef<object | null>(null)
  const drawRef = React.useRef<() => void>(() => undefined)

  const scheduleDraw = React.useCallback(() => {
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      drawRef.current()
    })
  }, [])

  const syncZoomLabel = React.useCallback(() => {
    const pct = Math.round(cameraRef.current.k * 100)
    if (zoomPctRef.current !== pct) {
      zoomPctRef.current = pct
      setZoomPct(pct)
    }
  }, [])

  const applyCameraNow = React.useCallback((next: { x: number; y: number; k: number }) => {
    cameraRef.current = next
    syncZoomLabel()
    scheduleDraw()
  }, [scheduleDraw, syncZoomLabel])

  const moveCamera = React.useCallback((next: { x: number; y: number; k: number }, duration = 0) => {
    const token = ++cameraAnimRef.current
    if (hoverRef.current || hoverIdRef.current) {
      hoverIdRef.current = null
      setHover(null)
    }
    if (duration <= 0 || reducedMotionRef.current) {
      applyCameraNow(next)
      return
    }
    const from = { ...cameraRef.current }
    const started = performance.now()
    const step = (now: number) => {
      if (token !== cameraAnimRef.current) return
      const t = clamp((now - started) / duration, 0, 1)
      const e = 1 - Math.pow(1 - t, 3)
      cameraRef.current = {
        x: from.x + (next.x - from.x) * e,
        y: from.y + (next.y - from.y) * e,
        k: from.k + (next.k - from.k) * e,
      }
      syncZoomLabel()
      scheduleDraw()
      if (t < 1) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }, [applyCameraNow, scheduleDraw, syncZoomLabel])

  const zoomAtPoint = React.useCallback((factor: number, sx: number, sy: number) => {
    const cam = cameraRef.current
    const k = clamp(cam.k * factor, MIN_ZOOM, MAX_ZOOM)
    if (Math.abs(k - cam.k) < 0.0001) return
    const wx = (sx - cam.x) / cam.k
    const wy = (sy - cam.y) / cam.k
    cameraRef.current = { k, x: sx - wx * k, y: sy - wy * k }
    syncZoomLabel()
    scheduleDraw()
  }, [scheduleDraw, syncZoomLabel])

  const fitView = React.useCallback((animate = false): boolean => {
    const ly = layoutRef.current
    const { w, h } = sizeRef.current
    if (!ly.nodes.length || w <= 0 || h <= 0 || !ly.bounds) return false
    const inset = panelInsetFor(w, selectedIdRef.current !== null)
    const usableW = Math.max(200, w - inset)
    const pad = w < 640 ? 30 : 48
    const b = ly.bounds
    const bw = Math.max(1, b.maxX - b.minX)
    const bh = Math.max(1, b.maxY - b.minY)
    const k = clamp(Math.min((usableW - pad * 2) / bw, (h - pad * 2) / bh), MIN_ZOOM, 1.15)
    const cx = (b.minX + b.maxX) / 2
    const cy = (b.minY + b.maxY) / 2
    moveCamera({ k, x: usableW / 2 - cx * k, y: h / 2 - cy * k }, animate ? 260 : 0)
    return true
  }, [moveCamera])

  const centerOnNode = React.useCallback((id: string, opts: { zoom?: number; animate?: boolean } = {}) => {
    const l = layoutRef.current.byId.get(id)
    const { w, h } = sizeRef.current
    if (!l || w <= 0 || h <= 0) return
    const inset = panelInsetFor(w, selectedIdRef.current !== null)
    const usableW = Math.max(200, w - inset)
    const k = clamp(opts.zoom ?? cameraRef.current.k, MIN_ZOOM, MAX_ZOOM)
    moveCamera({ k, x: usableW / 2 - l.cx * k, y: h / 2 - l.cy * k }, opts.animate === false ? 0 : 280)
  }, [moveCamera])

  const ensureVisible = React.useCallback((id: string) => {
    const l = layoutRef.current.byId.get(id)
    const { w, h } = sizeRef.current
    if (!l || w <= 0 || h <= 0) return
    const inset = panelInsetFor(w, selectedIdRef.current !== null)
    const usableW = Math.max(200, w - inset)
    const cam = cameraRef.current
    const pad = 32
    const sx = l.cx * cam.k + cam.x
    const sy = l.cy * cam.k + cam.y
    const halfW = (l.w * cam.k) / 2 + 12
    const halfH = (l.h * cam.k) / 2 + 12
    let dx = 0
    let dy = 0
    if (sx - halfW < pad) dx = pad - (sx - halfW)
    else if (sx + halfW > usableW - pad) dx = usableW - pad - (sx + halfW)
    if (sy - halfH < pad) dy = pad - (sy - halfH)
    else if (sy + halfH > h - pad) dy = h - pad - (sy + halfH)
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moveCamera({ k: cam.k, x: cam.x + dx, y: cam.y + dy }, 220)
  }, [moveCamera])

  const zoomBy = React.useCallback((factor: number) => {
    const { w, h } = sizeRef.current
    if (w <= 0 || h <= 0) return
    const inset = panelInsetFor(w, selectedIdRef.current !== null)
    const usableW = Math.max(200, w - inset)
    const ax = usableW / 2
    const ay = h / 2
    const cam = cameraRef.current
    const k = clamp(cam.k * factor, MIN_ZOOM, MAX_ZOOM)
    const wx = (ax - cam.x) / cam.k
    const wy = (ay - cam.y) / cam.k
    moveCamera({ k, x: ax - wx * k, y: ay - wy * k }, 160)
  }, [moveCamera])

  const clearSelection = React.useCallback(() => {
    detailSeqRef.current += 1
    selectedIdRef.current = null
    setSelectedId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
    setPanelError(null)
    setAdopting(false)
    scheduleDraw()
  }, [scheduleDraw])

  const refreshDetail = React.useCallback(async (nodeId: string, opts: { silent?: boolean } = {}) => {
    const seq = ++detailSeqRef.current
    const reqSpace = spaceIdRef.current
    if (selectedIdRef.current !== nodeId) return
    if (!opts.silent) setDetailLoading(true)
    setDetailError(null)
    try {
      const next = await api.getNode(reqSpace, nodeId)
      if (seq !== detailSeqRef.current || selectedIdRef.current !== nodeId || reqSpace !== spaceIdRef.current) return
      setDetail(next)
      setDetailLoading(false)
    } catch (error) {
      if (seq !== detailSeqRef.current || selectedIdRef.current !== nodeId || reqSpace !== spaceIdRef.current) return
      setDetailLoading(false)
      if (isNodeNotFound(error)) {
        clearSelection()
        toast('这个知识点已不存在。', 'info')
      } else {
        setDetailError(errorText(error, '加载知识点详情失败，请重试。'))
      }
    }
  }, [clearSelection, toast])

  const selectNode = React.useCallback((id: string, opts: { center?: boolean; zoom?: number } = {}) => {
    const same = selectedIdRef.current === id
    selectedIdRef.current = id
    setSelectedId(id)
    hoverIdRef.current = null
    if (hoverRef.current) setHover(null)
    if (!same) {
      setDetail(null)
      setDetailError(null)
      setPanelError(null)
      setAdopting(false)
      void refreshDetail(id, { silent: false })
    }
    if (opts.center) centerOnNode(id, { zoom: opts.zoom })
    else ensureVisible(id)
    scheduleDraw()
  }, [centerOnNode, ensureVisible, refreshDetail, scheduleDraw])

  const markReload = React.useCallback(() => setReloadNonce(n => n + 1), [])

  /* ─────────────  Lifecycle: space switch, data loading, detail, layout  ───────────── */

  React.useEffect(() => {
    if (prevSpaceRef.current === spaceId) return
    prevSpaceRef.current = spaceId
    graphSeqRef.current += 1
    detailSeqRef.current += 1
    cameraAnimRef.current += 1
    graphRef.current = null
    selectedIdRef.current = null
    sessionFilterRef.current = ''
    layoutRef.current = EMPTY_LAYOUT
    hitRectsRef.current.clear()
    hoverIdRef.current = null
    pendingCenterIdRef.current = null
    pendingFitRef.current = true
    cameraReadyRef.current = false
    handledIntentRef.current = null
    intentFallbackRef.current = null
    pointersRef.current.clear()
    gestureRef.current = { mode: 'none' }
    setGraph(null)
    setGraphError(null)
    setGraphLoading(true)
    setRefreshing(false)
    setSessions([])
    setSessionFilter('')
    setStatusFilter('all')
    setQuery('')
    setSearchOpen(false)
    setSearchIndex(0)
    setSelectedId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
    setPanelError(null)
    setAdopting(false)
    setHover(null)
    setAnnouncement('')
    setZoomPct(100)
    zoomPctRef.current = 100
    setAddRequest(null)
    setEditOpen(false)
    setEdgeOpen(false)
    setDeleteTarget(null)
    setDeleteError(null)
    setDeleting(false)
    setShareOpen(false)
    scheduleDraw()
  }, [spaceId, scheduleDraw])

  React.useEffect(() => {
    if (sessionFilterRef.current !== sessionFilter) return
    const reqSpace = spaceId
    const reqSession = sessionFilter
    const seq = ++graphSeqRef.current
    setGraphError(null)
    if (graphRef.current) setRefreshing(true)
    else setGraphLoading(true)
    api.getGraph(reqSpace, reqSession || undefined).then(payload => {
      if (seq !== graphSeqRef.current || reqSpace !== spaceIdRef.current || reqSession !== sessionFilterRef.current) return
      graphRef.current = payload
      setGraph(payload)
      setGraphLoading(false)
      setRefreshing(false)
      setGraphError(null)
      if (!reqSession) setSessions(payload.sessions)
      else setSessions(prev => mergeSessions(prev, payload.sessions))
      const sel = selectedIdRef.current
      if (sel) {
        if (payload.nodes.some(n => n.id === sel)) void refreshDetail(sel, { silent: true })
        else clearSelection()
      }
    }).catch(error => {
      if (seq !== graphSeqRef.current || reqSpace !== spaceIdRef.current) return
      setGraphLoading(false)
      setRefreshing(false)
      setGraphError(errorText(error, '知识树加载失败，请稍后重试。'))
    })
  }, [spaceId, sessionFilter, refreshKey, reloadNonce, clearSelection, refreshDetail])

  React.useEffect(() => {
    if (!graph) {
      layoutRef.current = EMPTY_LAYOUT
      hitRectsRef.current.clear()
      scheduleDraw()
      return
    }
    const canvas = canvasRef.current
    if (canvas) {
      const p = readPalette(canvas)
      paletteRef.current = p
      fontFamilyRef.current = p.fontFamily
    }
    if (!measureCtxRef.current) {
      try { measureCtxRef.current = document.createElement('canvas').getContext('2d') } catch { measureCtxRef.current = null }
    }
    const nextLayout = buildLayout(graph.nodes, measureCtxRef.current, fontFamilyRef.current)
    layoutRef.current = nextLayout
    const rects = new Map<string, Rect>()
    for (const l of nextLayout.nodes) rects.set(l.id, { x: l.cx - l.w / 2, y: l.cy - l.h / 2, w: l.w, h: l.h })
    hitRectsRef.current = rects
    hoverIdRef.current = null
    if (hoverRef.current) setHover(null)
    const { w, h } = sizeRef.current
    if (w > 0 && h > 0 && nextLayout.nodes.length > 0) {
      if (pendingFitRef.current || !cameraReadyRef.current) {
        if (fitView(false)) { pendingFitRef.current = false; cameraReadyRef.current = true; pendingCenterIdRef.current = null }
      } else if (pendingCenterIdRef.current) {
        const id = pendingCenterIdRef.current
        pendingCenterIdRef.current = null
        if (nextLayout.byId.has(id)) centerOnNode(id, { zoom: Math.max(cameraRef.current.k, 0.92) })
      }
    }
    scheduleDraw()
  }, [graph, fitView, centerOnNode, scheduleDraw])

  /* ─────────────  Derived search, filters and selection state  ───────────── */

  const queryTokens = React.useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query])
  const searchMatches = React.useMemo(() => {
    if (!graph) return [] as KnowledgeNode[]
    if (!queryTokens.length) return graph.nodes
    return graph.nodes.filter(n => {
      const hay = `${n.title} ${n.summary ?? ''}`.toLowerCase()
      return queryTokens.every(t => hay.includes(t))
    })
  }, [graph, queryTokens])
  const sortedSearch = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    const rank = (n: KnowledgeNode) => {
      const t = n.title.toLowerCase()
      return t.startsWith(q) ? 0 : t.includes(q) ? 1 : 2
    }
    return [...searchMatches].sort((a, b) => rank(a) - rank(b) || compareNodes(a, b))
  }, [searchMatches, query])
  const searchSet = React.useMemo(() => new Set(searchMatches.map(n => n.id)), [searchMatches])
  const emphasizedSet = React.useMemo(() => {
    if (!graph) return new Set<string>()
    const hasQuery = queryTokens.length > 0
    const out = new Set<string>()
    for (const n of graph.nodes) {
      if (hasQuery && !searchSet.has(n.id)) continue
      if (!matchesStatusFilter(n, statusFilter)) continue
      out.add(n.id)
    }
    return out
  }, [graph, queryTokens.length, searchSet, statusFilter])
  const narrowing = queryTokens.length > 0 || statusFilter !== 'all'
  const statusCounts = React.useMemo(() => {
    const list = graph?.nodes ?? []
    return {
      all: list.length,
      pending: list.filter(n => n.status === 'pending').length,
      wrong: list.filter(n => wrongCountOf(n) > 0 || n.mastery?.redFlag === true).length,
      weak: list.filter(isWeakNode).length,
    } satisfies Record<StatusFilter, number>
  }, [graph])

  React.useEffect(() => {
    emphasisSetRef.current = emphasizedSet
    searchSetRef.current = queryTokens.length ? searchSet : new Set<string>()
    narrowingRef.current = narrowing
    scheduleDraw()
  }, [emphasizedSet, searchSet, queryTokens.length, narrowing, scheduleDraw])

  const nodeById = React.useMemo(() => new Map((graph?.nodes ?? []).map(n => [n.id, n])), [graph])
  const selectedGraphNode = selectedId && graph ? graph.nodes.find(n => n.id === selectedId) ?? null : null
  const selectedNode = detail?.node ?? selectedGraphNode

  React.useEffect(() => {
    if (!selectedId) { setAnnouncement(''); return }
    if (!selectedNode) return
    const m = selectedNode.mastery
    const masteryText = hasMasteryView(selectedNode) && m ? `，掌握度 ${Math.round(m.value)} 分，${m.label}` : '，暂无掌握度'
    const wrongText = wrongCountOf(selectedNode) > 0 ? `，还有 ${wrongCountOf(selectedNode)} 道错题未清` : ''
    setAnnouncement(`已选中 ${selectedNode.title}${masteryText}${wrongText}`)
  }, [selectedId, selectedNode])

  // Any new space/session data invalidates previous search highlight/tooltip positions.
  React.useEffect(() => {
    if (hoverRef.current) setHover(null)
    hoverIdRef.current = null
  }, [query, statusFilter, sessionFilter])

  React.useEffect(() => {
    if (!searchOpen) return
    const onDown = (e: PointerEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) setSearchOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [searchOpen])

  /* ─────────────  Canvas sizing, palette, wheel and cancellation  ───────────── */

  React.useEffect(() => {
    const canvas = canvasRef.current
    const stage = stageRef.current
    if (!canvas || !stage) return
    const applySize = () => {
      const rect = stage.getBoundingClientRect()
      const w = Math.max(0, Math.round(rect.width))
      const h = Math.max(0, Math.round(rect.height))
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
      sizeRef.current = { w, h, dpr }
      stage.style.setProperty('--dsl-graph-panel-inset', `${panelInsetFor(w, true)}px`)
      stage.dataset.overlayBand = w < 700 ? 'tight' : w < 980 ? 'compact' : 'wide'
      const bw = Math.max(1, Math.round(w * dpr))
      const bh = Math.max(1, Math.round(h * dpr))
      if (canvas.width !== bw) canvas.width = bw
      if (canvas.height !== bh) canvas.height = bh
      if (w > 0 && h > 0 && (pendingFitRef.current || !cameraReadyRef.current) && layoutRef.current.nodes.length > 0) {
        if (fitView(false)) { pendingFitRef.current = false; cameraReadyRef.current = true }
      }
      scheduleDraw()
    }
    applySize()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(applySize)
      ro.observe(stage)
    }
    window.addEventListener('resize', applySize)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', applySize)
    }
  }, [fitView, scheduleDraw])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const p = readPalette(canvas)
    paletteRef.current = p
    fontFamilyRef.current = p.fontFamily
    scheduleDraw()
  }, [theme, settings.highContrast, scheduleDraw])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      cameraAnimRef.current += 1
      if (hoverRef.current) { setHover(null); hoverIdRef.current = null }
      const rect = canvas.getBoundingClientRect()
      const sx = e.clientX - rect.left
      const sy = e.clientY - rect.top
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1
      const dy = e.deltaY * unit
      const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015))
      zoomAtPoint(factor, sx, sy)
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [zoomAtPoint])

  React.useEffect(() => {
    return () => {
      graphSeqRef.current += 1
      detailSeqRef.current += 1
      cameraAnimRef.current += 1
      if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0 }
    }
  }, [])

  /* ─────────────  Intent hand-off (e.g. from Today or Tutor)  ───────────── */

  React.useEffect(() => {
    if (!graph || !intent.nodeId) return
    const found = graph.nodes.some(n => n.id === intent.nodeId)
    if (!found) {
      if (sessionFilterRef.current && intentFallbackRef.current !== intent) {
        intentFallbackRef.current = intent
        sessionFilterRef.current = ''
        setSessionFilter('')
        pendingFitRef.current = false
      }
      return
    }
    if (handledIntentRef.current === intent) return
    handledIntentRef.current = intent
    selectNode(intent.nodeId, { center: true, zoom: Math.max(cameraRef.current.k, 0.95) })
  }, [graph, intent, selectNode])

  /* ─────────────  Canvas scene renderer  ───────────── */

  const drawScene = React.useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const { w, h, dpr } = sizeRef.current
    if (w <= 0 || h <= 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    let palette = paletteRef.current
    if (!palette) { palette = readPalette(canvas); paletteRef.current = palette; fontFamilyRef.current = palette.fontFamily }
    const font = fontFamilyRef.current
    const cam = cameraRef.current
    const k = cam.k
    const ly = layoutRef.current
    const currentGraph = graphRef.current

    // Screen-space paper, morning mist and a pan/zoom-aware dot lattice.
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = palette.surface
    ctx.fillRect(0, 0, w, h)
    const mist1 = ctx.createRadialGradient(w * 0.93, h * 0.02, 0, w * 0.93, h * 0.02, Math.max(w, h) * 0.72)
    mist1.addColorStop(0, withAlpha(palette.gold, palette.dark ? 0.12 : 0.16))
    mist1.addColorStop(0.5, withAlpha(palette.gold, 0.035))
    mist1.addColorStop(1, withAlpha(palette.gold, 0))
    ctx.fillStyle = mist1
    ctx.fillRect(0, 0, w, h)
    const mist2 = ctx.createRadialGradient(w * 0.06, h * 0.98, 0, w * 0.06, h * 0.98, Math.max(w, h) * 0.62)
    mist2.addColorStop(0, withAlpha(palette.accent, palette.dark ? 0.15 : 0.10))
    mist2.addColorStop(0.55, withAlpha(palette.accent, 0.025))
    mist2.addColorStop(1, withAlpha(palette.accent, 0))
    ctx.fillStyle = mist2
    ctx.fillRect(0, 0, w, h)

    if (ly.nodes.length > 0) {
      let mult = 1
      while (24 * k * mult < 14) mult *= 2
      const spacing = 24 * k * mult
      const offX = ((cam.x % spacing) + spacing) % spacing
      const offY = ((cam.y % spacing) + spacing) % spacing
      ctx.fillStyle = withAlpha(palette.borderStrong, palette.dark ? 0.22 : 0.28)
      ctx.beginPath()
      for (let px = offX; px < w; px += spacing) {
        for (let py = offY; py < h; py += spacing) {
          ctx.moveTo(px + 1.05, py)
          ctx.arc(px, py, palette.dark ? 1.05 : 0.95, 0, TAU)
        }
      }
      ctx.fill()
    } else {
      return
    }

    const emph = emphasisSetRef.current
    const searchSet = searchSetRef.current
    const isNarrow = narrowingRef.current
    const selId = selectedIdRef.current
    const hoverId = hoverIdRef.current
    const fade = (a: string, b: string) => {
      if (!isNarrow) return 1
      const ea = emph.has(a)
      const eb = emph.has(b)
      if (ea && eb) return 1
      if (ea || eb) return 0.42
      return 0.14
    }

    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * cam.x, dpr * cam.y)

    // 1) Parent → child tree edges: quiet, soft curves without arrowheads.
    ctx.save()
    for (const l of ly.nodes) {
      if (!l.parentId) continue
      const p = ly.byId.get(l.parentId)
      if (!p) continue
      const alpha = fade(p.id, l.id)
      if (alpha < 0.2) continue
      const start = boundaryPoint(p, l.cx, l.cy, 5)
      const end = boundaryPoint(l, p.cx, p.cy, 5)
      const midY = (start.y + end.y) / 2
      ctx.save()
      ctx.globalAlpha = alpha
      ctx.strokeStyle = withAlpha(palette.borderStrong, 0.5)
      ctx.lineWidth = 1.15
      ctx.setLineDash([])
      ctx.beginPath()
      ctx.moveTo(start.x, start.y)
      ctx.bezierCurveTo(start.x, midY, end.x, midY, end.x, end.y)
      ctx.stroke()
      ctx.restore()
    }
    ctx.restore()

    // 2) Cross-tree relations with shared style table, arrows, and hover/selection priority.
    if (currentGraph) {
      const semantic = currentGraph.edges.filter(e => {
        if (e.from === e.to || !ly.byId.has(e.from) || !ly.byId.has(e.to)) return false
        if (e.relation === 'contains' && ly.byId.get(e.to)?.parentId === e.from) return false
        return e.relation in REL_STYLES
      })
      semantic.sort((a, b) => {
        const pa = (a.from === selId || a.to === selId || a.from === hoverId || a.to === hoverId) ? 2 : 1
        const pb = (b.from === selId || b.to === selId || b.from === hoverId || b.to === hoverId) ? 2 : 1
        return pa - pb || a.id.localeCompare(b.id)
      })
      for (const e of semantic) {
        const a = ly.byId.get(e.from)!
        const b = ly.byId.get(e.to)!
        const st = REL_STYLES[e.relation]
        const alpha = fade(a.id, b.id)
        if (alpha < 0.2) continue
        const dx = b.cx - a.cx
        const dy = b.cy - a.cy
        const dist = Math.hypot(dx, dy) || 1
        const start = boundaryPoint(a, b.cx, b.cy, 6)
        const end = boundaryPoint(b, a.cx, a.cy, st.head === 'none' ? 6 : 12)
        const nx = -dy / dist
        const ny = dx / dist
        const sign = (stableHash(e.id) % 2 === 0 ? 1 : -1) * (stableHash(e.relation) % 2 === 0 ? -1 : 1)
        const bend = Math.min(64, Math.max(20, dist * 0.16)) * sign
        const mx = (start.x + end.x) / 2 + nx * bend
        const my = (start.y + end.y) / 2 + ny * bend
        const color = palette[st.colorKey]
        const incident = e.from === selId || e.to === selId || e.from === hoverId || e.to === hoverId
        ctx.save()
        ctx.globalAlpha = alpha
        ctx.strokeStyle = color
        ctx.lineWidth = st.width
        ctx.setLineDash(st.dash)
        ctx.lineCap = e.relation === 'contrast' ? 'round' : 'butt'
        ctx.beginPath()
        ctx.moveTo(start.x, start.y)
        ctx.quadraticCurveTo(mx, my, end.x, end.y)
        ctx.stroke()
        ctx.setLineDash([])
        ctx.lineCap = 'round'
        const angle = Math.atan2(end.y - my, end.x - mx)
        if (st.head === 'filled') {
          const size = 9
          ctx.fillStyle = color
          ctx.beginPath()
          ctx.moveTo(end.x, end.y)
          ctx.lineTo(end.x - size * Math.cos(angle - 0.46), end.y - size * Math.sin(angle - 0.46))
          ctx.lineTo(end.x - size * Math.cos(angle + 0.46), end.y - size * Math.sin(angle + 0.46))
          ctx.closePath(); ctx.fill()
        } else if (st.head === 'hollow') {
          const size = 9
          ctx.lineWidth = st.width
          ctx.beginPath()
          ctx.moveTo(end.x - size * Math.cos(angle - 0.5), end.y - size * Math.sin(angle - 0.5))
          ctx.lineTo(end.x, end.y)
          ctx.lineTo(end.x - size * Math.cos(angle + 0.5), end.y - size * Math.sin(angle + 0.5))
          ctx.stroke()
        }
        const tx = 0.25 * start.x + 0.5 * mx + 0.25 * end.x
        const ty = 0.25 * start.y + 0.5 * my + 0.25 * end.y
        if (st.diamond) {
          ctx.fillStyle = palette.surface
          ctx.strokeStyle = color
          ctx.lineWidth = 1.4
          ctx.beginPath()
          ctx.moveTo(tx, ty - 4.6); ctx.lineTo(tx + 4.6, ty); ctx.lineTo(tx, ty + 4.6); ctx.lineTo(tx - 4.6, ty); ctx.closePath()
          ctx.fill(); ctx.stroke()
        }
        const showLabel = k >= 0.72 && (incident || k >= 1.06)
        if (showLabel) {
          const text = e.label?.trim() || st.label
          const lx = tx
          const lyLabel = ty - (st.diamond ? 17 : 0)
          drawNodeLabelPill(ctx, text, lx, lyLabel, palette, font, 1)
        }
        ctx.restore()
      }
    }

    // 3) Nodes.
    for (const l of ly.nodes) {
      const active = l.id === selId || l.id === hoverId
      const emphasized = emphasisSetRef.current.has(l.id) || !narrowingRef.current
      const alpha = (active || emphasized) ? 1 : 0.2
      ctx.save()
      ctx.globalAlpha = alpha
      drawNodeOnCanvas(ctx, l, palette, font, {
        selected: l.id === selId, hovered: l.id === hoverId, matched: searchSet.has(l.id),
        emphasized, compact: ly.compact, zoom: k,
      })
      ctx.restore()
    }
  }, [])
  drawRef.current = drawScene

  /* ─────────────  Pointer, hover and keyboard interaction  ───────────── */

  const localPoint = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  const hitTest = (sx: number, sy: number, tolerance = 4): LayoutNode | null => {
    const cam = cameraRef.current
    let best: LayoutNode | null = null
    let bestDist = Infinity
    for (let i = layoutRef.current.nodes.length - 1; i >= 0; i--) {
      const l = layoutRef.current.nodes[i]!
      const left = (l.cx - l.w / 2) * cam.k + cam.x
      const top = (l.cy - l.h / 2) * cam.k + cam.y
      const right = left + l.w * cam.k
      const bottom = top + l.h * cam.k
      if (sx < left - tolerance || sx > right + tolerance || sy < top - tolerance || sy > bottom + tolerance) continue
      const d = Math.hypot(sx - (left + right) / 2, sy - (top + bottom) / 2)
      if (d < bestDist) { best = l; bestDist = d }
    }
    return best
  }

  const showHover = (l: LayoutNode) => {
    if (hoverIdRef.current === l.id) return
    hoverIdRef.current = l.id
    const { w } = sizeRef.current
    const cam = cameraRef.current
    const sx = l.cx * cam.k + cam.x
    const top = (l.cy - l.h / 2) * cam.k + cam.y - 10
    const below = top < 96
    const half = Math.min(140, Math.max(0, w / 2 - 8))
    const left = clamp(sx, w / 2 - half, w / 2 + half)
    setHover({ id: l.id, left, top: below ? (l.cy + l.h / 2) * cam.k + cam.y + 10 : top, below })
    scheduleDraw()
  }

  const updateHoverAt = (sx: number, sy: number, pointerType: string) => {
    const hit = hitTest(sx, sy, pointerType === 'touch' ? 12 : 3)
    if (hit) showHover(hit)
    else if (hoverIdRef.current) {
      hoverIdRef.current = null
      setHover(null)
      scheduleDraw()
    }
    if (canvasRef.current) canvasRef.current.style.cursor = hit ? 'pointer' : 'grab'
  }

  const startPan = (pointerId: number, x: number, y: number) => {
    gestureRef.current = {
      mode: 'pan', pointerId, startX: x, startY: y,
      startCam: { ...cameraRef.current }, moved: false,
    }
  }

  const startPinch = () => {
    const pts = [...pointersRef.current.values()].slice(0, 2)
    if (pts.length < 2) return
    const [a, b] = pts
    const mid = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }
    const cam = cameraRef.current
    gestureRef.current = {
      mode: 'pinch',
      startDist: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)),
      startMid: mid,
      startCam: { ...cam },
      anchorWorld: { x: (mid.x - cam.x) / cam.k, y: (mid.y - cam.y) / cam.k },
      moved: true,
    }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    e.preventDefault()
    cameraAnimRef.current += 1
    if (hoverRef.current) { setHover(null); hoverIdRef.current = null; scheduleDraw() }
    const p = localPoint(e)
    const canvas = e.currentTarget
    canvas.focus({ preventScroll: true })
    try { canvas.setPointerCapture(e.pointerId) } catch { /* pointer capture is optional */ }
    pointersRef.current.set(e.pointerId, p)
    if (pointersRef.current.size === 1) startPan(e.pointerId, p.x, p.y)
    else if (pointersRef.current.size === 2) startPinch()
    canvas.style.cursor = 'grabbing'
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = localPoint(e)
    if (pointersRef.current.has(e.pointerId)) pointersRef.current.set(e.pointerId, p)
    const g = gestureRef.current
    if (g.mode === 'pinch') {
      const pts = [...pointersRef.current.values()].slice(0, 2)
      if (pts.length < 2) return
      const [a, b] = pts
      const mid = { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }
      const dist = Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y))
      const k = clamp(g.startCam.k * (dist / g.startDist), MIN_ZOOM, MAX_ZOOM)
      cameraRef.current = { k, x: mid.x - g.anchorWorld.x * k, y: mid.y - g.anchorWorld.y * k }
      syncZoomLabel()
      scheduleDraw()
      return
    }
    if (g.mode === 'pan' && g.pointerId === e.pointerId) {
      const dx = p.x - g.startX
      const dy = p.y - g.startY
      if (!g.moved && Math.hypot(dx, dy) > 4) {
        g.moved = true
        if (hoverRef.current) { setHover(null); hoverIdRef.current = null }
      }
      if (g.moved) {
        cameraRef.current = { k: g.startCam.k, x: g.startCam.x + dx, y: g.startCam.y + dy }
        scheduleDraw()
        return
      }
    }
    if (e.pointerType !== 'touch' && pointsCount() === 0) updateHoverAt(p.x, p.y, e.pointerType)
  }

  const pointsCount = () => pointersRef.current.size

  const finishPointer = (e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const p = localPoint(e)
    const g = gestureRef.current
    const wasSinglePan = g.mode === 'pan' && g.pointerId === e.pointerId && !g.moved
    pointersRef.current.delete(e.pointerId)
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* already released */ }
    const remaining = [...pointersRef.current.entries()]
    if (!cancelled && wasSinglePan) {
      const hit = hitTest(p.x, p.y, e.pointerType === 'touch' ? 14 : 7)
      if (hit) selectNode(hit.id, { center: false })
      else if (selectedIdRef.current) clearSelection()
    }
    if (remaining.length === 1) {
      const [id, pos] = remaining[0]!
      startPan(id, pos.x, pos.y)
    } else if (remaining.length >= 2) {
      startPinch()
    } else {
      gestureRef.current = { mode: 'none' }
    }
    if (!cancelled && e.pointerType !== 'touch') updateHoverAt(p.x, p.y, e.pointerType)
    e.currentTarget.style.cursor = 'grab'
  }

  const onCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.key === 'Escape') {
      if (selectedIdRef.current) clearSelection()
      return
    }
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.2); return }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(1 / 1.2); return }
    if (e.key === '0') { e.preventDefault(); fitView(true); return }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (selectedIdRef.current) return
      const first = layoutRef.current.nodes.find(n => emphasisSetRef.current.has(n.id)) ?? layoutRef.current.nodes[0]
      if (first) selectNode(first.id, { center: true, zoom: Math.max(cameraRef.current.k, 0.9) })
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const ly = layoutRef.current
    if (!ly.nodes.length) return
    const cur = selectedIdRef.current ? ly.byId.get(selectedIdRef.current) : null
    let best: LayoutNode | null = null
    let bestScore = Infinity
    if (!cur) {
      const { w, h } = sizeRef.current
      const cam = cameraRef.current
      const inset = panelInsetFor(w, selectedIdRef.current !== null)
      const wx = ((w - inset) / 2 - cam.x) / cam.k
      const wy = (h / 2 - cam.y) / cam.k
      for (const l of ly.nodes) {
        if (narrowingRef.current && !emphFar(l.id)) continue
        const score = Math.abs(l.cx - wx) + Math.abs(l.cy - wy)
        if (score < bestScore) { best = l; bestScore = score }
      }
      if (!best) best = ly.nodes[0]!
    } else {
      for (const l of ly.nodes) {
        if (l.id === cur.id) continue
        const dx = l.cx - cur.cx
        const dy = l.cy - cur.cy
        let primary = 0
        let secondary = 0
        if (e.key === 'ArrowRight') { primary = dx; secondary = Math.abs(dy) }
        else if (e.key === 'ArrowLeft') { primary = -dx; secondary = Math.abs(dy) }
        else if (e.key === 'ArrowDown') { primary = dy; secondary = Math.abs(dx) }
        else { primary = -dy; secondary = Math.abs(dx) }
        if (primary <= 6) continue
        const score = primary + secondary * 1.8
        if (score < bestScore) { best = l; bestScore = score }
      }
    }
    if (best) selectNode(best.id, { center: false })
  }
  const emphFar = (id: string) => emphasisSetRef.current.has(id) || !narrowingRef.current

  /* ─────────────  UI actions  ───────────── */

  const retryGraph = () => { setGraphError(null); markReload() }

  const handleSessionChange = (value: string) => {
    if (value === sessionFilterRef.current) return
    sessionFilterRef.current = value
    setSessionFilter(value)
    graphSeqRef.current += 1
    graphRef.current = null
    layoutRef.current = EMPTY_LAYOUT
    hitRectsRef.current.clear()
    pendingCenterIdRef.current = null
    pointerCleanup()
    clearSelection()
    setGraph(null)
    setGraphError(null)
    setGraphLoading(true)
    setRefreshing(false)
    setHover(null)
    hoverIdRef.current = null
    pendingFitRef.current = true
    scheduleDraw()
  }

  const pointerCleanup = () => {
    pointersRef.current.clear()
    gestureRef.current = { mode: 'none' }
    if (hoverRef.current) { setHover(null); hoverIdRef.current = null }
    if (canvasRef.current) canvasRef.current.style.cursor = 'grab'
  }

  const closePanel = () => {
    clearSelection()
    requestAnimationFrame(() => canvasRef.current?.focus({ preventScroll: true }))
  }

  const handleAdopt = async () => {
    const id = selectedIdRef.current
    if (!id || adopting) return
    setAdopting(true)
    setPanelError(null)
    try {
      await api.updateNode(spaceIdRef.current, id, { status: 'confirmed' })
      toast('已确认采用，纳入复习。', 'success')
      if (selectedIdRef.current === id) await refreshDetail(id, { silent: true })
      markReload()
    } catch (error) {
      setPanelError(errorText(error, '确认失败，请重试。'))
    } finally {
      setAdopting(false)
    }
  }

  const confirmDelete = async () => {
    const target = deleteTarget
    if (!target || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await api.deleteNode(spaceIdRef.current, target.id)
      setDeleteTarget(null)
      if (selectedIdRef.current === target.id) clearSelection()
      toast(target.status === 'pending' ? '已移除待确认知识点。' : '知识点已删除。', 'success')
      markReload()
    } catch (error) {
      setDeleteError(errorText(error, '删除失败，请重试。'))
    } finally {
      setDeleting(false)
    }
  }

  const handleNodeSaved = (saved: KnowledgeNode, created: boolean) => {
    if (created) {
      setAddRequest(null)
      setQuery('')
      setSearchOpen(false)
      setStatusFilter('all')
      if (sessionFilterRef.current) {
        sessionFilterRef.current = ''
        setSessionFilter('')
        pendingFitRef.current = false
      }
      pendingCenterIdRef.current = saved.id
      selectNode(saved.id, {})
      markReload()
      toast('知识点已添加。', 'success')
    } else {
      setEditOpen(false)
      toast('已保存修改。', 'success')
      void refreshDetail(saved.id, { silent: true })
      markReload()
    }
  }

  const handleEdgeSaved = (_edge: KnowledgeEdge) => {
    setEdgeOpen(false)
    toast('已添加知识关联。', 'success')
    if (selectedIdRef.current) void refreshDetail(selectedIdRef.current, { silent: true })
    markReload()
  }

  const handleShareCommitted = (result: ImportCommitResult) => {
    setShareOpen(false)
    const c = result.created
    const parts = [`${c.nodes.length} 个知识点`, `${c.questions.length} 道题目`]
    if (c.edges.length) parts.push(`${c.edges.length} 条关系`)
    const dup = c.duplicates ? `，跳过 ${c.duplicates} 道重复题` : ''
    toast(`已导入 ${parts.join('、')}${dup}。`, 'success')
    markReload()
  }

  const handlePractice = () => {
    const id = selectedIdRef.current
    if (!id) return
    navigate('quiz', {
      quizPrefill: {
        knowledgeNodeIds: [id],
        count: settings.defaultQuestionCount,
        timeLimitSec: settings.defaultTimeLimitSec,
        mode: 'basic',
      },
    })
  }

  const openAddFromTop = () => setAddRequest({ kind: 'concept' })
  const openAddChild = (parentId: string) => setAddRequest({ parentId, kind: 'technique' })
  const openDelete = (node: KnowledgeNode) => { setDeleteError(null); setDeleteTarget(node) }
  const closeDeleteModal = React.useCallback(() => {
    if (deletingRef.current) return
    setDeleteTarget(null)
    setDeleteError(null)
  }, [])
  const chooseSearchResult = (id: string) => {
    selectNode(id, { center: true, zoom: Math.max(cameraRef.current.k, 0.95) })
    setSearchOpen(false)
    setSearchIndex(0)
    canvasRef.current?.focus({ preventScroll: true })
  }

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const results = sortedSearch.slice(0, 8)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSearchOpen(true)
      if (results.length) setSearchIndex(i => (i + 1) % results.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (results.length) setSearchIndex(i => (i - 1 + results.length) % results.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (results.length) chooseSearchResult(results[clamp(searchIndex, 0, results.length - 1)]!.id)
    } else if (e.key === 'Escape') {
      setSearchOpen(false)
    }
  }

  const clearAllNarrowing = () => {
    setQuery('')
    setStatusFilter('all')
    setSearchOpen(false)
    setSearchIndex(0)
  }

  const sessionOptions = React.useMemo(() => {
    const list = [...sessions]
    if (sessionFilter && !list.some(s => s.id === sessionFilter)) list.push({ id: sessionFilter, title: `会话 ${sessionFilter.slice(0, 8)}`, source: 'dsh' as const })
    return list
  }, [sessions, sessionFilter])

  const hoveredNode = hover && graph ? graph.nodes.find(n => n.id === hover.id) ?? null : null
  const hoveredWrong = hoveredNode ? wrongCountOf(hoveredNode) : 0
  const hoverMastery = hoveredNode && hasMasteryView(hoveredNode) ? hoveredNode.mastery! : null
  const showChrome = !!graph && graph.nodes.length > 0
  const hasResultsOverlay = !!graph && graph.nodes.length > 0 && narrowing && emphasizedSet.size === 0
  const searchResultsShown = sortedSearch.slice(0, 8)
  const activeSearchIndex = searchResultsShown.length ? clamp(searchIndex, 0, searchResultsShown.length - 1) : 0
  const selectedTitle = selectedNode?.title ?? ''
  const canvasLabel = !graph
    ? '知识树，暂无知识点'
    : `知识树，共 ${graph.nodes.length} 个知识点${selectedTitle ? `，当前选中 ${selectedTitle}` : ''}`
  const graphIsInitialLoading = !graph && !graphError
  const graphIsError = !graph && !!graphError
  const graphIsEmpty = !!graph && graph.nodes.length === 0
  const panelOpen = selectedId !== null

  return (
    <div className="dsl-graph" data-graph-session={sessionFilter} data-loading={graphLoading ? 'true' : undefined}>
      <style>{css}</style>
      <header className="dsl-graph-topbar">
        <div className="dsl-graph-brand">
          <span className="dsl-graph-brand-mark" aria-hidden="true"><Icon name="graph" size={18} /></span>
          <div className="dsl-graph-brand-text">
            <h1 className="dsl-graph-brand-title">知识树</h1>
            <div className="dsl-graph-space">
              <span className="dsl-graph-space-name" title={activeSpace.name}>{activeSpace.name}</span>
            </div>
          </div>
        </div>
        <div className="dsl-graph-controls">
          <div className="dsl-graph-search" ref={searchWrapRef}>
            <div className="dsl-graph-search-field">
              <Icon name="search" size={16} />
              <input
                ref={searchInputRef}
                className="dsl-input dsl-graph-search-input"
                type="text"
                role="combobox"
                aria-label="搜索知识点标题或摘要"
                aria-expanded={searchOpen && query.trim().length > 0}
                aria-controls="dsl-graph-search-list"
                aria-autocomplete="list"
                aria-activedescendant={searchOpen && searchResultsShown[activeSearchIndex] ? `dsl-graph-search-opt-${activeSearchIndex}` : undefined}
                placeholder="搜索知识点…"
                value={query}
                disabled={!graph || graph.nodes.length === 0}
                onChange={e => { setQuery(e.target.value); setSearchOpen(true); setSearchIndex(0) }}
                onFocus={() => { if (query.trim()) setSearchOpen(true) }}
                onKeyDown={onSearchKeyDown}
              />
              {query ? (
                <button type="button" className="dsl-graph-search-clear" aria-label="清除搜索" onClick={() => { setQuery(''); setSearchIndex(0); searchInputRef.current?.focus() }}>
                  <Icon name="close" size={14} />
                </button>
              ) : null}
            </div>
            {searchOpen && query.trim() ? (
              <div className="dsl-graph-search-pop" id="dsl-graph-search-list" role="listbox" aria-label="搜索匹配的知识点">
                {searchResultsShown.length ? (
                  <>
                    <div className="dsl-graph-search-meta">找到 {searchMatches.length} 个知识点 · Enter 定位第一个</div>
                    {searchResultsShown.map((n, i) => (
                      <button
                        key={n.id}
                        id={`dsl-graph-search-opt-${i}`}
                        type="button"
                        role="option"
                        aria-selected={i === activeSearchIndex}
                        className={cx('dsl-graph-search-item', i === activeSearchIndex && 'is-active')}
                        onMouseEnter={() => setSearchIndex(i)}
                        onClick={() => chooseSearchResult(n.id)}
                      >
                        <span className={cx('dsl-graph-kind-dot', n.status === 'pending' && 'is-pending')} data-kind={n.kind} aria-hidden="true" />
                        <span className="dsl-graph-search-item-title">{n.title}</span>
                        <span className="dsl-graph-search-item-meta">
                          {n.status === 'pending' ? '待确认' : hasMasteryView(n) ? `${Math.round(n.mastery!.value)} 分` : KIND_LABEL[n.kind]}
                        </span>
                      </button>
                    ))}
                  </>
                ) : (
                  <div className="dsl-graph-search-none">
                    <Icon name="search" size={16} />
                    <div><strong>没有找到匹配的知识点</strong><span>试试更短的词，或搜索摘要中的内容。</span></div>
                  </div>
                )}
              </div>
            ) : null}
          </div>
          <label className="dsl-graph-session">
            <Icon name="chat" size={15} />
            <span className="dsl-sr">按来源会话筛选</span>
            <select
              className="dsl-select dsl-graph-session-select"
              value={sessionFilter}
              disabled={sessions.length === 0 && !sessionFilter}
              onChange={e => handleSessionChange(e.target.value)}
              title="按来源会话筛选知识点"
            >
              <option value="">全部会话</option>
              {sessionOptions.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
            </select>
          </label>
          <div className="dsl-graph-filters" role="group" aria-label="筛选知识点">
            {STATUS_FILTERS.map(f => (
              <button
                key={f.value}
                type="button"
                className={cx('dsl-graph-filter-chip', statusFilter === f.value && 'is-active')}
                aria-pressed={statusFilter === f.value}
                disabled={!graph || graph.nodes.length === 0}
                onClick={() => { setStatusFilter(f.value); setSearchOpen(false) }}
              >
                <span>{f.label}</span><span className="dsl-graph-filter-count">{statusCounts[f.value]}</span>
              </button>
            ))}
          </div>
          <div className="dsl-graph-actions">
            <Button
              variant="secondary" size="sm" icon="link" className="dsl-graph-action-btn"
              aria-label="分享链接分析" title="分享链接分析"
              onClick={() => setShareOpen(true)}
            ><span className="dsl-graph-action-label">分享链接分析</span></Button>
            <Button
              variant="primary" size="sm" icon="plus" className="dsl-graph-action-btn"
              aria-label="添加知识点" title="添加知识点"
              onClick={openAddFromTop}
            ><span className="dsl-graph-action-label">添加知识点</span></Button>
          </div>
        </div>
      </header>

      <div className={cx('dsl-graph-stage', panelOpen && 'has-panel')} ref={stageRef}>
        <canvas
          ref={canvasRef}
          className="dsl-graph-canvas"
          tabIndex={0}
          role="group"
          aria-roledescription="知识树画布"
          aria-label={canvasLabel}
          aria-describedby="dsl-graph-help"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={e => finishPointer(e, false)}
          onPointerCancel={e => finishPointer(e, true)}
          onPointerLeave={e => { if (e.pointerType !== 'touch' && pointersRef.current.size === 0 && hoverIdRef.current) { hoverIdRef.current = null; setHover(null); scheduleDraw() } }}
          onDoubleClick={e => { if (!hitTest(localPoint(e).x, localPoint(e).y, 4)) { const p = localPoint(e); cameraAnimRef.current += 1; zoomAtPoint(1.35, p.x, p.y) } }}
          onKeyDown={onCanvasKeyDown}
        />
        <span id="dsl-graph-help" className="dsl-sr">拖动画布平移，滚轮或双指缩放；方向键切换知识点，回车打开详情，加号和减号缩放，0 适应画面，Esc 关闭详情。</span>
        <span className="dsl-sr" aria-live="polite">{announcement}</span>

        {refreshing && graph ? <div className="dsl-graph-refreshing" role="status"><span className="dsl-graph-spin" aria-hidden="true" />正在更新知识树…</div> : null}

        {graph && graphError ? (
          <div className="dsl-graph-banner">
            <InlineNotice tone="error" action={<Button size="sm" variant="secondary" onClick={retryGraph}>重试</Button>}>
              {graphError}
            </InlineNotice>
          </div>
        ) : null}

        {graphIsInitialLoading ? (
          <div className="dsl-graph-state dsl-graph-state--loading" data-state="loading" role="status" aria-live="polite">
            <div className="dsl-graph-skeleton" aria-hidden="true">
              <span className="dsl-graph-skeleton-link l1" /><span className="dsl-graph-skeleton-link l2" />
              <span className="dsl-graph-skeleton-link l3" /><span className="dsl-graph-skeleton-link l4" />
              <span className="dsl-graph-skeleton-node n1" /><span className="dsl-graph-skeleton-node n2" />
              <span className="dsl-graph-skeleton-node n3" /><span className="dsl-graph-skeleton-node n4" />
              <span className="dsl-graph-skeleton-node n5" /><span className="dsl-graph-skeleton-node n6" />
            </div>
            <div className="dsl-graph-skeleton-caption">正在加载知识树…</div>
          </div>
        ) : null}

        {graphIsError ? (
          <div className="dsl-graph-state" data-state="error">
            <EmptyState
              icon="alert"
              title="知识树加载失败"
              description={graphError}
              actionLabel="重试"
              onAction={retryGraph}
            >
              <p className="dsl-graph-state-note">当前学习区不会改变；重试会重新读取知识树。</p>
            </EmptyState>
          </div>
        ) : null}

        {graphIsEmpty && graph ? (
          <div className="dsl-graph-state" data-state="empty">
            {sessionFilter ? (
              <EmptyState
                icon="chat"
                title="这个会话下还没有知识点"
                description="换一个会话查看完整知识树，或现在为当前学习区添加一个概念。"
              >
                <div className="dsl-graph-state-actions">
                  <Button variant="primary" icon="list" onClick={() => handleSessionChange('')}>查看全部会话</Button>
                  <Button variant="secondary" icon="plus" onClick={openAddFromTop}>添加知识点</Button>
                </div>
              </EmptyState>
            ) : (
              <EmptyState
                icon="graph"
                title="种下第一棵知识树"
                description="把正在学的概念收进来。导入资料或和 AI 导师聊一聊，知识树会自动生长。"
              >
                <div className="dsl-graph-state-actions">
                  <Button variant="primary" icon="plus" onClick={openAddFromTop}>添加第一个知识点</Button>
                  <Button variant="secondary" icon="upload" onClick={() => navigate('import')}>导入 / 分析材料</Button>
                  <Button variant="secondary" icon="chat" onClick={() => navigate('chat')}>和导师聊</Button>
                </div>
              </EmptyState>
            )}
          </div>
        ) : null}

        {hasResultsOverlay ? (
          <div className="dsl-graph-noresult" role="status">
            <EmptyState
              compact
              icon="search"
              title="没有符合条件的内容"
              description="已保留当前布局，其余节点被淡化。清除条件即可恢复。"
            >
              <Button variant="primary" icon="close" onClick={clearAllNarrowing}>清除搜索和筛选</Button>
            </EmptyState>
          </div>
        ) : null}

        {showChrome && graph ? (
          <>
            <GraphLegend open={legendOpen} onToggle={() => setLegendOpen(v => !v)} />
            <div className="dsl-graph-zoom" role="group" aria-label="画布缩放与视图">
              <button type="button" className="dsl-graph-tool" aria-label="放大" title="放大（+）" onClick={() => zoomBy(1.2)}><Icon name="zoomIn" size={18} /></button>
              <button type="button" className="dsl-graph-tool" aria-label="缩小" title="缩小（−）" onClick={() => zoomBy(1 / 1.2)}><Icon name="zoomOut" size={18} /></button>
              <div className="dsl-graph-zoom-pct" aria-hidden="true">{zoomPct}%</div>
              <button type="button" className="dsl-graph-tool" aria-label="适应画面" title="适应画面（0）" onClick={() => fitView(true)}><Icon name="maximize" size={18} /></button>
              <button type="button" className="dsl-graph-tool" aria-label="重置视图" title="重置视图" onClick={() => { pointerCleanup(); fitView(true) }}><Icon name="refresh" size={18} /></button>
            </div>
            <div className="dsl-graph-count">
              节点 {graph.nodes.length} · 关系 {graph.edges.length}{narrowing ? ` · 高亮 ${emphasizedSet.size}` : ''}
            </div>
          </>
        ) : null}

        {hover && hoveredNode && showChrome ? (
          <div className={cx('dsl-graph-tooltip', hover.below && 'is-below')} role="tooltip" style={{ left: hover.left, top: hover.top }}>
            <div className="dsl-graph-tooltip-head">
              <span className={cx('dsl-graph-kind-dot', hoveredNode.status === 'pending' && 'is-pending')} data-kind={hoveredNode.kind} aria-hidden="true" />
              <strong>{hoveredNode.title}</strong>
            </div>
            {hoveredNode.summary ? <div className="dsl-graph-tooltip-summary">{plainPreview(hoveredNode.summary, 70)}</div> : null}
            <div className="dsl-graph-tooltip-meta">
              <span>{KIND_LABEL[hoveredNode.kind]}</span>
              {hoveredNode.status === 'pending' ? <Badge tone="warning">待确认</Badge> : hoverMastery
                ? <span>掌握度 <b>{Math.round(hoverMastery.value)}</b> · {hoverMastery.label}</span>
                : <span>尚未生成掌握度</span>}
              {hoveredWrong > 0 ? <span className="dsl-graph-tooltip-wrong">! 还有 {hoveredWrong} 道错题未清</span> : null}
            </div>
          </div>
        ) : null}

        {panelOpen ? (
          <>
            <button type="button" className="dsl-graph-panel-scrim" aria-label="关闭知识点详情" tabIndex={-1} onClick={closePanel} />
            <NodePanel
              node={selectedNode}
              detail={detail}
              loading={detailLoading}
              error={detailError}
              panelError={panelError}
              adopting={adopting}
              nodeById={nodeById}
              onClose={closePanel}
              onRetry={() => { if (selectedIdRef.current) void refreshDetail(selectedIdRef.current, { silent: !!detail }) }}
              onSelectNode={id => selectNode(id, { center: true, zoom: Math.max(cameraRef.current.k, 0.95) })}
              onEdit={() => setEditOpen(true)}
              onAddEdge={() => setEdgeOpen(true)}
              onDelete={openDelete}
              onAdopt={() => void handleAdopt()}
              onPractice={handlePractice}
              onAddChild={openAddChild}
              onOpenQuestion={qid => navigate('bank', { questionId: qid })}
              onOpenWrong={() => navigate('wrong')}
            />
          </>
        ) : null}
      </div>

      {addRequest ? (
        <NodeFormModal
          mode="create"
          spaceId={spaceId}
          nodes={graph?.nodes ?? []}
          initialParentId={addRequest.parentId}
          initialKind={addRequest.kind}
          onClose={() => setAddRequest(null)}
          onSaved={handleNodeSaved}
        />
      ) : null}
      {editOpen && selectedNode ? (
        <NodeFormModal
          mode="edit"
          spaceId={spaceId}
          nodes={graph?.nodes ?? []}
          node={selectedNode}
          onClose={() => setEditOpen(false)}
          onSaved={handleNodeSaved}
        />
      ) : null}
      {edgeOpen && selectedId ? (
        <EdgeFormModal
          spaceId={spaceId}
          nodes={graph?.nodes ?? []}
          initialFromId={selectedId}
          onClose={() => setEdgeOpen(false)}
          onSaved={handleEdgeSaved}
        />
      ) : null}
      {deleteTarget ? (
        <Modal
          open
          onClose={closeDeleteModal}
          title={deleteTarget.status === 'pending' ? '移除待确认知识点' : '删除知识点'}
          description="删除后，其子知识点会移到上一级，相关关系也会一并移除。此操作不可撤销。"
          icon="trash"
          size="sm"
          footer={
            <>
              <Button variant="secondary" disabled={deleting} onClick={() => { setDeleteTarget(null); setDeleteError(null) }}>取消</Button>
              <Button variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDelete()}>{deleteTarget.status === 'pending' ? '确认移除' : '确认删除'}</Button>
            </>
          }
        >
          <div className="dsl-graph-confirm-body">
            <p>确定要{deleteTarget.status === 'pending' ? '移除' : '删除'}「<strong>{deleteTarget.title}</strong>」吗？</p>
            {deleteError ? <InlineNotice tone="error">{deleteError}</InlineNotice> : null}
          </div>
        </Modal>
      ) : null}
      {shareOpen ? (
        <ShareLinkModal
          spaceId={spaceId}
          onClose={() => setShareOpen(false)}
          onCommitted={handleShareCommitted}
          onGoImport={() => { setShareOpen(false); navigate('import') }}
        />
      ) : null}
    </div>
  )
}

/* ─────────────────────────────  Legend  ───────────────────────────── */

function EdgeLegendSample({ relation }: { relation: EdgeRelation }) {
  const st = REL_STYLES[relation]
  const hasHead = st.head !== 'none'
  return (
    <span className={cx('dsl-graph-legend-sample', `rel-${relation}`)} aria-hidden="true">
      <svg width="32" height="12" viewBox="0 0 32 12">
        <line x1="1" y1="6" x2={hasHead ? 25 : 31} y2="6" stroke="currentColor" strokeWidth={st.width} strokeDasharray={st.dash.length ? st.dash.join(' ') : undefined} strokeLinecap={relation === 'contrast' ? 'round' : 'butt'} />
        {st.head === 'filled' ? <polygon points="31,6 24,2.6 24,9.4" fill="currentColor" /> : null}
        {st.head === 'hollow' ? <polyline points="24,2.8 29.2,6 24,9.2" fill="none" stroke="currentColor" strokeWidth={st.width} strokeLinecap="round" strokeLinejoin="round" /> : null}
        {st.diamond ? <polygon points="16,2.6 19.4,6 16,9.4 12.6,6" fill="var(--dsl-surface)" stroke="currentColor" strokeWidth="1.3" /> : null}
      </svg>
    </span>
  )
}

function GraphLegend({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className={cx('dsl-graph-legend', open && 'is-open')}>
      <button type="button" className="dsl-graph-legend-toggle" aria-expanded={open} onClick={onToggle}>
        <Icon name="layers" size={14} /><span>图例</span>
        <Icon name={open ? 'chevronDown' : 'chevronUp'} size={14} />
      </button>
      {open ? (
        <div className="dsl-graph-legend-panel">
          <div className="dsl-graph-legend-grid dsl-graph-legend-grid--kinds">
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="concept" />概念</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="mistake" />错题</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="technique" />技巧</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="formula" />公式</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="pitfall" />易错点</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="example" />例题</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-kind-dot" data-kind="other" />其他</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-legend-ring" />掌握度环</span>
          </div>
          <div className="dsl-graph-legend-sub">关系线</div>
          <div className="dsl-graph-legend-grid">
            <span className="dsl-graph-legend-item"><EdgeLegendSample relation="prerequisite" />先修</span>
            <span className="dsl-graph-legend-item"><EdgeLegendSample relation="contains" />包含</span>
            <span className="dsl-graph-legend-item"><EdgeLegendSample relation="applies" />适用</span>
            <span className="dsl-graph-legend-item"><EdgeLegendSample relation="related" />关联</span>
            <span className="dsl-graph-legend-item"><EdgeLegendSample relation="contrast" />易混</span>
            <span className="dsl-graph-legend-item"><i className="dsl-graph-legend-tree-line" />从属</span>
          </div>
          <div className="dsl-graph-legend-foot">
            <span><i className="dsl-graph-legend-pending" />虚线 · 待确认</span>
            <span><i className="dsl-graph-legend-wrong">!</i>错题未清</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/* ─────────────────────────────  Knowledge detail panel  ───────────────────────────── */

interface NodePanelProps {
  node: KnowledgeNode | null
  detail: NodeDetail | null
  loading: boolean
  error: string | null
  panelError: string | null
  adopting: boolean
  nodeById: Map<string, KnowledgeNode>
  onClose: () => void
  onRetry: () => void
  onSelectNode: (id: string) => void
  onEdit: () => void
  onAddEdge: () => void
  onDelete: (node: KnowledgeNode) => void
  onAdopt: () => void
  onPractice: () => void
  onAddChild: (parentId: string) => void
  onOpenQuestion: (questionId: string) => void
  onOpenWrong: () => void
}

function kindBadgeTone(kind: NodeKind): 'accent' | 'error' | 'warning' | 'ai' | 'gold' | 'info' | 'neutral' {
  switch (kind) {
    case 'concept': return 'accent'
    case 'mistake': return 'error'
    case 'pitfall': return 'warning'
    case 'formula': return 'gold'
    case 'example': return 'ai'
    case 'technique': return 'accent'
    case 'link': return 'info'
    default: return 'neutral'
  }
}

function NodePanel(props: NodePanelProps) {
  const { node, detail, loading, error, panelError, adopting, nodeById, onClose, onRetry, onSelectNode, onEdit, onAddEdge, onDelete, onAdopt, onPractice, onAddChild, onOpenQuestion, onOpenWrong } = props
  const bodyRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = 0
  }, [node?.id])

  if (!node) {
    return (
      <aside className="dsl-graph-panel" role="dialog" aria-label="知识点详情" onKeyDown={e => { if (e.key === 'Escape') onClose() }}>
        <div className="dsl-graph-panel-head">
          <div className="dsl-graph-panel-heading"><div className="dsl-graph-panel-title">知识点详情</div></div>
          <IconButton icon="close" label="关闭知识点详情" size="sm" onClick={onClose} />
        </div>
        <div className="dsl-graph-panel-body" ref={bodyRef}>
          {panelError ? <InlineNotice tone="error">{panelError}</InlineNotice> : null}
          {error ? (
            <InlineNotice tone="error" action={<Button variant="ghost" size="sm" onClick={onRetry}>重试</Button>}>{error}</InlineNotice>
          ) : (
            <div className="dsl-graph-panel-skeleton" role="status" aria-label="正在加载知识点详情">
              <span className="sk sk--title" /><span className="sk sk--line" /><span className="sk sk--line short" /><span className="sk sk--block" /><span className="sk sk--block" />
            </div>
          )}
        </div>
      </aside>
    )
  }

  const shownNode = detail?.node ?? node
  const pending = shownNode.status === 'pending'
  const mastery = detail?.mastery ?? shownNode.mastery
  const questions = detail?.questions ?? []
  const children = detail?.children ?? []
  const edges = detail?.edges ?? []
  const evidenceAll = detail?.evidence ? [...detail.evidence].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : []
  const evidence = evidenceAll.slice(0, 8)
  const unresolvedFromQuestions = questions.filter(q => q.stats?.wrong?.unresolved).length
  const wrong = Math.max(wrongCountOf(shownNode), unresolvedFromQuestions, mastery?.redFlag ? Number(mastery.wrongCount) || 1 : 0)
  const hasMastery = !pending && !!mastery && mastery.evidenceCount > 0 && mastery.band !== 'none'
  const groups = CHILD_KINDS.map(kind => ({ kind, items: children.filter(c => c.kind === kind) })).filter(g => g.items.length > 0)
  const parent = shownNode.parentId ? nodeById.get(shownNode.parentId) : null
  const hasNotes = !!shownNode.summary?.trim() || !!shownNode.contentMarkdown?.trim()
  const addChildParent = shownNode.kind === 'concept' ? shownNode.id : (shownNode.parentId ?? shownNode.id)

  return (
    <aside className="dsl-graph-panel" role="dialog" aria-label={`知识点详情：${shownNode.title}`} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}>
      <div className="dsl-graph-panel-head">
        <div className="dsl-graph-panel-heading">
          <div className="dsl-graph-panel-badges">
            <Badge tone={kindBadgeTone(shownNode.kind)}>{KIND_LABEL[shownNode.kind] ?? shownNode.kind}</Badge>
            {pending ? <Badge tone="warning" icon="clock">待确认</Badge> : null}
            {wrong > 0 ? <Badge tone="error" icon="alert">{wrong} 道错题未清</Badge> : null}
          </div>
          <h2 className="dsl-graph-panel-title">{shownNode.title}</h2>
          {parent ? (
            <button type="button" className="dsl-graph-panel-parent" onClick={() => onSelectNode(parent.id)} title={`查看上级：${parent.title}`}>
              <Icon name="arrowLeft" size={13} />上级 · {parent.title}
            </button>
          ) : <div className="dsl-graph-panel-parent is-root">{shownNode.kind === 'concept' ? '概念根节点' : '独立知识点'}</div>}
        </div>
        <IconButton icon="close" label="关闭知识点详情" size="sm" onClick={onClose} />
      </div>

      <div className="dsl-graph-panel-body" ref={bodyRef}>
        {panelError ? <InlineNotice tone="error">{panelError}</InlineNotice> : null}
        {error ? (
          <InlineNotice tone="error" action={<Button variant="ghost" size="sm" onClick={onRetry}>重试</Button>}>
            {error}
          </InlineNotice>
        ) : null}

        {loading && !detail ? (
          <div className="dsl-graph-panel-skeleton" role="status" aria-label="正在加载知识点详情">
            <span className="sk sk--title" /><span className="sk sk--line" /><span className="sk sk--line short" /><span className="sk sk--block" /><span className="sk sk--block" />
          </div>
        ) : (
          <>
            <section className="dsl-graph-panel-section">
              {pending ? (
                <div className="dsl-graph-mastery-row">
                  <span className="dsl-graph-ring-empty" aria-hidden="true">?</span>
                  <div className="dsl-graph-mastery-text">
                    <div className="dsl-graph-mastery-title">等待确认</div>
                    <p className="dsl-graph-muted-line">这个知识点由导入内容识别，确认后纳入复习。</p>
                  </div>
                </div>
              ) : hasMastery && mastery ? (
                <div className="dsl-graph-mastery-row">
                  <ProgressRing value={mastery.value} size={56} stroke={5} color={mastery.color} label={`掌握度 ${Math.round(mastery.value)} 分，${mastery.label}`} />
                  <div className="dsl-graph-mastery-text">
                    <div className="dsl-graph-mastery-title">掌握度 <b>{Math.round(mastery.value)}</b> 分</div>
                    <div className="dsl-graph-mastery-badges">
                      <MasteryBadge band={mastery.band} label={mastery.label} value={mastery.value} color={mastery.color} />
                    </div>
                    <div className="dsl-graph-mastery-meta">
                      <span>证据 {mastery.evidenceCount} 条</span>
                      <span>置信度 {Math.round(mastery.confidence * 100)}%</span>
                    </div>
                    {shownNode.kind !== 'concept' ? <div className="dsl-graph-muted-line">沿用所属知识点的掌握度。</div> : null}
                  </div>
                </div>
              ) : (
                <div className="dsl-graph-mastery-row">
                  <span className="dsl-graph-ring-empty" aria-hidden="true">–</span>
                  <div className="dsl-graph-mastery-text">
                    <div className="dsl-graph-mastery-title">尚未生成掌握度</div>
                    <p className="dsl-graph-muted-line">关联题目并作答后生成掌握度</p>
                  </div>
                </div>
              )}
              {wrong > 0 ? (
                <InlineNotice tone="error" icon="alert" action={<button type="button" className="dsl-graph-text-link" onClick={onOpenWrong}>去错题库</button>}>
                  还有 {wrong} 道错题未清
                </InlineNotice>
              ) : null}
            </section>

            <section className="dsl-graph-panel-section">
              <div className="dsl-graph-section-head"><h3>笔记</h3></div>
              {hasNotes ? (
                <div className="dsl-graph-notes">
                  {shownNode.summary?.trim() ? <div className="dsl-graph-summary"><MathText text={shownNode.summary} /></div> : null}
                  {shownNode.contentMarkdown?.trim() ? <MathText text={shownNode.contentMarkdown} className="dsl-graph-md" /> : null}
                </div>
              ) : (
                <div className="dsl-graph-empty-note">
                  <span>还没有笔记，点击编辑补充</span>
                  <button type="button" className="dsl-graph-text-link" onClick={onEdit}>补充笔记</button>
                </div>
              )}
              {shownNode.tags?.length ? (
                <div className="dsl-graph-tags">{shownNode.tags.map(tag => <span key={tag} className="dsl-tag">#{tag}</span>)}</div>
              ) : null}
            </section>

            <section className="dsl-graph-panel-section">
              <div className="dsl-graph-section-head">
                <h3>附知识点 <span className="dsl-graph-count-note">{children.length}</span></h3>
                <button type="button" className="dsl-graph-text-link" onClick={() => onAddChild(addChildParent)}>+ 添加</button>
              </div>
              {groups.length ? (
                <div className="dsl-graph-child-groups">
                  {groups.map(g => (
                    <div className="dsl-graph-child-group" key={g.kind}>
                      <div className="dsl-graph-child-label">
                        <span className={cx('dsl-graph-kind-dot')} data-kind={g.kind} aria-hidden="true" />
                        <span>{KIND_LABEL[g.kind] ?? g.kind}</span><span className="dsl-graph-child-count">{g.items.length}</span>
                      </div>
                      <div className="dsl-graph-child-chips">
                        {g.items.map(c => {
                          const cWrong = wrongCountOf(c) > 0 || c.mastery?.redFlag === true
                          return (
                            <button key={c.id} type="button" className={cx('dsl-graph-child-chip', c.status === 'pending' && 'is-pending', cWrong && 'has-wrong')} onClick={() => onSelectNode(c.id)} title={c.title}>
                              <span className="dsl-graph-child-chip-title">{c.title}</span>
                              {c.status === 'pending' ? <span className="dsl-graph-child-flag">待确认</span> : null}
                              {cWrong ? <span className="dsl-graph-child-wrong" aria-label="有错题未清">!</span> : null}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="dsl-graph-muted-line">还没有附知识点，可添加技巧/错题/公式</p>
              )}
            </section>

            {edges.length ? (
              <section className="dsl-graph-panel-section">
                <div className="dsl-graph-section-head"><h3>跨知识点关系 <span className="dsl-graph-count-note">{edges.length}</span></h3></div>
                <div className="dsl-graph-rel-list">
                  {edges.map(edge => {
                    const outgoing = edge.from === shownNode.id
                    const otherId = outgoing ? edge.to : edge.from
                    const other = nodeById.get(otherId)
                    const meta = REL_STYLES[edge.relation]
                    return (
                      <button key={edge.id} type="button" className="dsl-graph-rel-item" disabled={!other} onClick={() => { if (other) onSelectNode(other.id) }} title={other ? `查看：${other.title}` : undefined}>
                        <span className={cx('dsl-graph-rel-tag', `rel-${edge.relation}`)}>{meta?.label ?? edge.relation}</span>
                        <span className="dsl-graph-rel-dir" aria-hidden="true">{outgoing ? '→' : '←'}</span>
                        <span className="dsl-graph-rel-name">{other?.title ?? '已移除的知识点'}</span>
                        {edge.label && edge.label !== meta?.label ? <span className="dsl-graph-rel-label">{edge.label}</span> : null}
                      </button>
                    )
                  })}
                </div>
              </section>
            ) : null}

            <section className="dsl-graph-panel-section">
              <div className="dsl-graph-section-head">
                <h3>关联题目 <span className="dsl-graph-count-note">{questions.length}</span></h3>
                {questions.length ? <button type="button" className="dsl-graph-text-link" onClick={() => onOpenQuestion(questions[0]!.id)}>去题库</button> : null}
              </div>
              {questions.length ? (
                <div className="dsl-graph-qlist">
                  {questions.map(q => {
                    const attempts = q.stats?.attempts ?? 0
                    const unresolved = q.stats?.wrong?.unresolved === true
                    const solved = !unresolved && attempts > 0 && q.stats?.lastCorrect === true
                    return (
                      <button key={q.id} type="button" className="dsl-graph-qitem" onClick={() => onOpenQuestion(q.id)} title="在题库中查看这道题">
                        <span className="dsl-graph-qtext">{plainPreview(q.content, 112)}</span>
                        <span className="dsl-graph-qmeta">
                          {unresolved ? <Badge tone="error" icon="alert">错题未清</Badge> : solved ? <Badge tone="success" icon="check">最近答对</Badge> : <Badge tone="neutral">{attempts > 0 ? '已作答' : '未作答'}</Badge>}
                          <span>作答 {attempts} 次</span>
                          <Icon name="chevronRight" size={14} />
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <p className="dsl-graph-muted-line">还没有关联题目，可在题库中关联或让导师出题。</p>
              )}
            </section>

            <section className="dsl-graph-panel-section">
              <div className="dsl-graph-section-head">
                <h3>掌握度证据 <span className="dsl-graph-count-note">{evidenceAll.length ? (evidenceAll.length > 8 ? `最近 8 / ${evidenceAll.length} 条` : `${evidenceAll.length} 条`) : ''}</span></h3>
              </div>
              {evidence.length ? (
                <div className="dsl-graph-evidence-list">
                  {evidence.map(ev => {
                    const partial = !ev.correct && Number(ev.score) > 0
                    const resultLabel = ev.correct ? '正确' : partial ? '部分' : '错误'
                    const resultClass = ev.correct ? 'is-correct' : partial ? 'is-partial' : 'is-wrong'
                    const effectClass = ev.effect > 0 ? 'is-up' : ev.effect < 0 ? 'is-down' : ''
                    return (
                      <article className="dsl-graph-evidence-item" key={ev.attemptId}>
                        <div className="dsl-graph-evidence-head">
                          <span className={cx('dsl-graph-evidence-result', resultClass)}>{resultLabel}</span>
                          <span className="dsl-graph-evidence-summary">{plainPreview(ev.questionContent, 62)}</span>
                        </div>
                        <div className="dsl-graph-evidence-meta">
                          <span>权重 {Number(ev.weight).toFixed(2)}</span>
                          <span className={effectClass}>影响 {formatEffect(ev.effect)}</span>
                          <span className="dsl-graph-evidence-reason">{ev.reason}</span>
                          <time dateTime={ev.createdAt} title={`${formatShortDate(ev.createdAt)} ${new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`}>{formatRelativeTime(ev.createdAt)}</time>
                        </div>
                      </article>
                    )
                  })}
                </div>
              ) : (
                <p className="dsl-graph-muted-line">暂无作答证据</p>
              )}
            </section>
          </>
        )}
      </div>

      <div className="dsl-graph-panel-foot">
        <Button variant="ghost" size="sm" icon="trash" className="dsl-graph-foot-delete" onClick={() => onDelete(shownNode)}>
          {pending ? '移除' : '删除'}
        </Button>
        <div className="dsl-graph-foot-actions">
          <Button variant="secondary" size="sm" icon="edit" onClick={onEdit}>编辑</Button>
          <Button variant="secondary" size="sm" icon="link" onClick={onAddEdge}>添加关系</Button>
          {pending ? (
            <Button variant="primary" size="sm" icon="check" loading={adopting} onClick={onAdopt}>确认采用</Button>
          ) : (
            <Button variant="primary" size="sm" icon="quiz" onClick={onPractice}>开始练习</Button>
          )}
        </div>
      </div>
    </aside>
  )
}

/* ─────────────────────────────  Add / edit knowledge node  ───────────────────────────── */

function NodeFormModal({
  mode, spaceId, nodes, node, initialParentId, initialKind, onClose, onSaved,
}: {
  mode: 'create' | 'edit'
  spaceId: string
  nodes: KnowledgeNode[]
  node?: KnowledgeNode | null
  initialParentId?: string
  initialKind?: NodeKind
  onClose: () => void
  onSaved: (saved: KnowledgeNode, created: boolean) => void
}) {
  const baseId = React.useId()
  const formId = `${baseId}-form`
  const [title, setTitle] = React.useState(node?.title ?? '')
  const [kind, setKind] = React.useState<NodeKind>(node?.kind ?? initialKind ?? 'concept')
  const [summary, setSummary] = React.useState(node?.summary ?? '')
  const [contentMarkdown, setContentMarkdown] = React.useState(node?.contentMarkdown ?? '')
  const [parentId, setParentId] = React.useState(node?.parentId ?? initialParentId ?? '')
  const [tagsInput, setTagsInput] = React.useState((node?.tags ?? []).join(', '))
  const [confirmPending, setConfirmPending] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [titleError, setTitleError] = React.useState<string | null>(null)
  const pendingNode = mode === 'edit' && node?.status === 'pending'
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const lockedRef = React.useRef(false)
  lockedRef.current = saving

  const parentOptions = React.useMemo(() => {
    const excluded = new Set<string>()
    if (mode === 'edit' && node) {
      excluded.add(node.id)
      const byParent = new Map<string, string[]>()
      for (const n of nodes) {
        if (!n.parentId) continue
        const list = byParent.get(n.parentId) ?? []
        list.push(n.id); byParent.set(n.parentId, list)
      }
      const stack = [node.id]
      while (stack.length) {
        const cur = stack.pop()!
        for (const childId of byParent.get(cur) ?? []) if (!excluded.has(childId)) { excluded.add(childId); stack.push(childId) }
      }
    }
    const list = nodes.filter(n => n.kind === 'concept' && !excluded.has(n.id)).sort(compareNodes)
    if (mode === 'edit' && node?.parentId && !list.some(n => n.id === node.parentId)) {
      const parent = nodes.find(n => n.id === node.parentId)
      if (parent) list.unshift(parent)
    }
    return list
  }, [mode, node, nodes])

  const close = React.useCallback(() => { if (!lockedRef.current) onCloseRef.current() }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    const t = title.trim()
    if (!t) { setTitleError('请填写知识点标题。'); setError(null); return }
    setTitleError(null)
    if (kind !== 'concept' && !parentId) {
      setError('附知识点需要选择一个上级概念；没有上级时请把类型改为「概念」。')
      return
    }
    setSaving(true); setError(null)
    try {
      const tags = parseTagsInput(tagsInput)
      if (mode === 'create') {
        const saved = await api.createNode(spaceId, {
          title: t, kind, summary: summary.trim(), contentMarkdown,
          parentId: parentId || undefined, tags, status: 'confirmed',
        })
        onSaved(saved, true)
      } else if (node) {
        const saved = await api.updateNode(spaceId, node.id, {
          title: t, kind, summary: summary.trim(), contentMarkdown,
          parentId: parentId || null, tags,
          ...(pendingNode ? { status: confirmPending ? 'confirmed' as const : 'pending' as const } : {}),
        })
        onSaved(saved, false)
      }
    } catch (err) {
      setError(errorText(err, mode === 'create' ? '添加知识点失败，请重试。' : '保存知识点失败，请重试。'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={close}
      title={mode === 'create' ? '添加知识点' : '编辑知识点'}
      description={mode === 'create' ? '把一个概念或学习附件收进当前学习区。' : '修改标题、笔记或所属位置，保存后立即更新知识树。'}
      icon={mode === 'create' ? 'plus' : 'edit'}
      size="lg"
      footer={
        <>
          <Button variant="secondary" disabled={saving} onClick={close}>取消</Button>
          <Button type="submit" form={formId} variant="primary" icon={mode === 'create' ? 'plus' : 'check'} loading={saving}>
            {mode === 'create' ? '添加知识点' : '保存修改'}
          </Button>
        </>
      }
    >
      <form id={formId} className="dsl-graph-form" onSubmit={e => void submit(e)} noValidate>
        {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
        <Field label="标题" required htmlFor={`${baseId}-title`} error={titleError}>
          <input
            id={`${baseId}-title`}
            className="dsl-input"
            value={title}
            maxLength={120}
            placeholder="例如：二次函数的顶点式"
            autoFocus
            aria-invalid={!!titleError}
            onChange={e => { setTitle(e.target.value); if (titleError) setTitleError(null) }}
          />
        </Field>
        <div className="dsl-graph-form-row">
          <Field label="类型" htmlFor={`${baseId}-kind`} hint={kind === 'concept' ? '概念节点是知识树的主干。' : '附知识点会挂在上级概念下面。'}>
            <select id={`${baseId}-kind`} className="dsl-select" value={kind} onChange={e => setKind(e.target.value as NodeKind)}>
              {NODE_KINDS.map(k => <option key={k} value={k}>{KIND_LABEL[k]}（{k}）</option>)}
            </select>
          </Field>
          <Field label="上级知识点" htmlFor={`${baseId}-parent`} hint={kind === 'concept' ? '留空时，它会成为概念根节点。' : '附知识点需要选择一个概念作为上级。'}>
            <select id={`${baseId}-parent`} className="dsl-select" value={parentId} onChange={e => setParentId(e.target.value)}>
              <option value="">无（概念根节点）</option>
              {parentOptions.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </Field>
        </div>
        {pendingNode ? (
          <label className="dsl-check dsl-graph-confirm-check">
            <input type="checkbox" checked={confirmPending} onChange={e => setConfirmPending(e.target.checked)} />
            <span>同时确认采用，纳入复习</span>
          </label>
        ) : null}
        <Field label="摘要" htmlFor={`${baseId}-summary`} hint="一句话说明它是什么，会显示在搜索结果和画布提示中。">
          <textarea id={`${baseId}-summary`} className="dsl-textarea dsl-graph-textarea-sm" value={summary} maxLength={300} placeholder="用一句话概括这个知识点…" onChange={e => setSummary(e.target.value)} />
        </Field>
        <Field label="笔记" htmlFor={`${baseId}-content`} hint="支持 Markdown、$行内公式$ 与 $$块级公式$$。">
          <textarea id={`${baseId}-content`} className="dsl-textarea dsl-graph-textarea-lg" value={contentMarkdown} placeholder="写下定义、推导、易错提醒或例题…" onChange={e => setContentMarkdown(e.target.value)} />
        </Field>
        <Field label="标签" htmlFor={`${baseId}-tags`} hint="用逗号分隔，例如：函数, 图像, 期中">
          <input id={`${baseId}-tags`} className="dsl-input" value={tagsInput} placeholder="函数, 二次函数" onChange={e => setTagsInput(e.target.value)} />
        </Field>
      </form>
    </Modal>
  )
}

/* ─────────────────────────────  Add relation  ───────────────────────────── */

function EdgeFormModal({
  spaceId, nodes, initialFromId, onClose, onSaved,
}: {
  spaceId: string
  nodes: KnowledgeNode[]
  initialFromId: string
  onClose: () => void
  onSaved: (edge: KnowledgeEdge) => void
}) {
  const baseId = React.useId()
  const formId = `${baseId}-form`
  const sortedNodes = React.useMemo(() => [...nodes].sort(compareNodes), [nodes])
  const [fromId, setFromId] = React.useState(initialFromId || sortedNodes[0]?.id || '')
  const [toId, setToId] = React.useState('')
  const [relation, setRelation] = React.useState<EdgeRelation>('related')
  const [label, setLabel] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const lockedRef = React.useRef(false)
  lockedRef.current = saving
  const close = React.useCallback(() => { if (!lockedRef.current) onCloseRef.current() }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    if (!fromId || !toId) { setError('请选择关系的起点和终点。'); return }
    if (fromId === toId) { setError('起点和终点不能是同一个知识点。'); return }
    setSaving(true); setError(null)
    try {
      const edge = await api.createEdge(spaceId, {
        from: fromId, to: toId, relation, label: label.trim() || undefined, status: 'confirmed',
      })
      onSaved(edge)
    } catch (err) {
      setError(errorText(err, '添加关系失败，请重试。'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={close}
      title="添加知识关联"
      description="用有方向的语义关系连接两个知识点，帮助理解它们之间的联系。"
      icon="link"
      size="md"
      footer={
        <>
          <Button variant="secondary" disabled={saving} onClick={close}>取消</Button>
          <Button type="submit" form={formId} variant="primary" icon="link" loading={saving} disabled={nodes.length < 2 || !toId}>添加关系</Button>
        </>
      }
    >
      <form id={formId} className="dsl-graph-form" onSubmit={e => void submit(e)} noValidate>
        {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
        {nodes.length < 2 ? <InlineNotice tone="info">至少需要两个知识点才能添加关系。先添加另一个知识点吧。</InlineNotice> : null}
        <div className="dsl-graph-form-row">
          <Field label="起点（from）" htmlFor={`${baseId}-from`}>
            <select id={`${baseId}-from`} className="dsl-select" value={fromId} onChange={e => setFromId(e.target.value)}>
              {!sortedNodes.some(n => n.id === fromId) ? <option value={fromId}>当前知识点</option> : null}
              {sortedNodes.map(n => <option key={n.id} value={n.id}>{KIND_LABEL[n.kind]} · {n.title}</option>)}
            </select>
          </Field>
          <Field label="终点（to）" htmlFor={`${baseId}-to`}>
            <select id={`${baseId}-to`} className="dsl-select" value={toId} onChange={e => { setToId(e.target.value); if (error) setError(null) }}>
              <option value="">请选择知识点</option>
              {sortedNodes.filter(n => n.id !== fromId).map(n => <option key={n.id} value={n.id}>{KIND_LABEL[n.kind]} · {n.title}</option>)}
            </select>
          </Field>
        </div>
        <Field label="关系类型" htmlFor={`${baseId}-relation`} hint={relationHint(relation)}>
          <select id={`${baseId}-relation`} className="dsl-select" value={relation} onChange={e => setRelation(e.target.value as EdgeRelation)}>
            {REL_ORDER.map(rel => <option key={rel} value={rel}>{REL_STYLES[rel].label}（{rel}）</option>)}
          </select>
        </Field>
        <Field label="边标签（可选）" htmlFor={`${baseId}-label`} hint="留空时使用关系类型名称；例如填写「容易混淆的条件」。">
          <input id={`${baseId}-label`} className="dsl-input" value={label} maxLength={40} placeholder={REL_STYLES[relation].label} onChange={e => setLabel(e.target.value)} />
        </Field>
      </form>
    </Modal>
  )
}

function relationHint(relation: EdgeRelation): string {
  switch (relation) {
    case 'prerequisite': return '先修：掌握终点之前，建议先理解起点。'
    case 'contains': return '包含：终点是起点知识体系中的一部分。'
    case 'applies': return '适用：起点的方法或公式可用于终点情境。'
    case 'related': return '关联：两个知识点彼此呼应，但没有严格的先后顺序。'
    case 'contrast': return '易混：概念相近，放在一起对比更容易记清边界。'
    default: return ''
  }
}

/* ─────────────────────────────  Share-link preview & commit  ───────────────────────────── */

function ShareLinkModal({
  spaceId, onClose, onCommitted, onGoImport,
}: {
  spaceId: string
  onClose: () => void
  onCommitted: (result: ImportCommitResult) => void
  onGoImport: () => void
}) {
  const { toast } = useDsl()
  const baseId = React.useId()
  const [step, setStep] = React.useState<'url' | 'preview'>('url')
  const [url, setUrl] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [preview, setPreview] = React.useState<ImportPreview | null>(null)
  const [selection, setSelection] = React.useState<{ nodes: Set<string>; questions: Set<string>; edges: Set<string> }>({ nodes: new Set(), questions: new Set(), edges: new Set() })
  const [committing, setCommitting] = React.useState(false)
  const [commitError, setCommitError] = React.useState<string | null>(null)
  const locked = busy || committing
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const lockedRef = React.useRef(false)
  lockedRef.current = locked
  const close = React.useCallback(() => { if (!lockedRef.current) onCloseRef.current() }, [])

  const analyze = async () => {
    if (locked) return
    const trimmed = url.trim()
    if (!trimmed) { setError('请粘贴要分析的分享链接。'); return }
    if (!/^https?:\/\//i.test(trimmed)) { setError('请输入以 http:// 或 https:// 开头的链接。'); return }
    setBusy(true); setError(null); setCommitError(null)
    try {
      const p = await api.previewImport(spaceId, { url: trimmed })
      setPreview(p)
      setSelection({
        nodes: new Set(p.nodes.filter(n => n.selected !== false).map(n => n.key)),
        questions: new Set(p.questions.filter(q => q.selected !== false).map(q => q.key)),
        edges: new Set(p.edges.filter(e => e.selected !== false).map(e => e.key)),
      })
      setStep('preview')
      if (!p.nodes.length && !p.questions.length) toast('没有从分享链接中识别出可导入的内容。', 'info')
    } catch (err) {
      setError(errorText(err, '分析分享链接失败，请检查链接后重试。'))
    } finally {
      setBusy(false)
    }
  }

  const toggle = (group: 'nodes' | 'questions' | 'edges', key: string) => {
    setSelection(prev => {
      const next = new Set(prev[group])
      if (next.has(key)) next.delete(key); else next.add(key)
      return { ...prev, [group]: next }
    })
  }

  const selectGroup = (group: 'nodes' | 'questions' | 'edges', keys: string[], select: boolean) => {
    setSelection(prev => ({ ...prev, [group]: select ? new Set(keys) : new Set<string>() }))
  }

  const selNodes = preview ? preview.nodes.filter(n => selection.nodes.has(n.key)) : []
  const selQuestions = preview ? preview.questions.filter(q => selection.questions.has(q.key)) : []
  const selEdges = preview ? preview.edges.filter(e => selection.edges.has(e.key)) : []
  const totalSelected = selNodes.length + selQuestions.length + selEdges.length
  const hasItems = !!preview && (preview.nodes.length > 0 || preview.questions.length > 0)
  const titleByKey = React.useMemo(() => new Map((preview?.nodes ?? []).map(n => [n.key, n.title ?? '未命名知识点'])), [preview])

  const commit = async () => {
    if (!preview || committing || totalSelected === 0) return
    setCommitting(true); setCommitError(null)
    try {
      const result = await api.commitImport(spaceId, preview.batchId, {
        questions: selQuestions.map(q => q.key),
        nodes: selNodes.map(n => n.key),
        edges: selEdges.map(e => e.key),
      })
      onCommitted(result)
    } catch (err) {
      setCommitError(errorText(err, '导入失败，请重试。'))
    } finally {
      setCommitting(false)
    }
  }

  const footer = step === 'url' ? (
    <>
      <Button variant="ghost" disabled={busy} onClick={onGoImport}>去导入中心</Button>
      <span className="dsl-graph-foot-spacer" />
      <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
      <Button variant="primary" icon="sparkles" loading={busy} onClick={() => void analyze()}>开始分析</Button>
    </>
  ) : (
    <>
      <Button variant="ghost" disabled={committing} onClick={() => { setStep('url'); setError(null); setCommitError(null) }}>换一个链接</Button>
      {!hasItems ? <Button variant="secondary" disabled={committing} onClick={onGoImport}>去导入中心</Button> : null}
      <span className="dsl-graph-foot-spacer" />
      {hasItems ? (
        <>
          <Button variant="secondary" disabled={committing} onClick={close}>取消</Button>
          <Button variant="primary" icon="check" loading={committing} disabled={totalSelected === 0} onClick={() => void commit()}>
            确认导入{totalSelected ? ` · ${totalSelected} 项` : ''}
          </Button>
        </>
      ) : <Button variant="secondary" disabled={committing} onClick={close}>关闭</Button>}
    </>
  )

  return (
    <Modal
      open
      onClose={close}
      title="分享链接分析"
      description={step === 'url' ? '粘贴 DeepSeek 对话分享链接，先识别知识点与题目，确认后再写入当前学习区。' : '核对识别结果，按需勾选要导入的知识点、题目与关系。'}
      icon="link"
      size="lg"
      footer={footer}
    >
      {step === 'url' ? (
        <div className="dsl-graph-form">
          {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
          <Field label="分享链接" required htmlFor={`${baseId}-url`} hint="支持分享页链接；若平台限制访问，也可以改用导入中心分析原文。">
            <input
              id={`${baseId}-url`}
              className="dsl-input"
              type="url"
              inputMode="url"
              autoFocus
              value={url}
              placeholder="https://chat.deepseek.com/share/…"
              onChange={e => { setUrl(e.target.value); if (error) setError(null) }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void analyze() } }}
              aria-invalid={!!error}
            />
          </Field>
          <InlineNotice tone="info" icon="info">
            分析只生成预览，不会立刻改动知识树。确认前你可以逐项勾选要导入的内容。
          </InlineNotice>
          {busy ? <div className="dsl-graph-share-progress" role="status"><span className="dsl-graph-spin" aria-hidden="true" />正在读取分享内容并识别知识点与题目…</div> : null}
        </div>
      ) : preview ? (
        <div className="dsl-graph-share-preview">
          {commitError ? <InlineNotice tone="error">{commitError}</InlineNotice> : null}
          <div className="dsl-graph-preview-summary">
            <div className="dsl-graph-preview-source">
              <span className="dsl-graph-preview-icon" aria-hidden="true"><Icon name="link" size={16} /></span>
              <div className="dsl-graph-preview-source-text">
                <strong>{preview.sourceName || '分享链接'}</strong>
                <span>{preview.sourceKind === 'share' ? '分享链接' : preview.sourceKind === 'file' ? '文件' : '文本'} · {preview.engine === 'ai' ? 'AI 辅助识别' : preview.engine === 'mixed' ? '本地 + AI 识别' : '本地规则识别'}</span>
              </div>
            </div>
            {preview.summary || preview.textPreview ? <p className="dsl-graph-preview-desc">{plainPreview(preview.summary || preview.textPreview, 220)}</p> : null}
            <div className="dsl-graph-preview-counts">
              <span><b>{preview.nodes.length}</b> 个知识点</span>
              <span><b>{preview.questions.length}</b> 道题目</span>
              <span><b>{preview.edges.length}</b> 条关系</span>
            </div>
          </div>

          {!hasItems ? (
            <InlineNotice tone="info" icon="info">
              没有从链接中识别出可导入的知识点或题目。可以换一个链接再试，或到导入中心分析原文。
            </InlineNotice>
          ) : null}
          {preview.nodes.length === 0 && preview.questions.length > 0 ? (
            <InlineNotice tone="info" icon="info">主要识别到了题目，可在导入中心查看详情；你也可以直接确认，仅导入选中的题目。</InlineNotice>
          ) : null}
          {preview.warnings.map((w, i) => <InlineNotice key={`${i}-${w}`} tone="warn">{w}</InlineNotice>)}

          {preview.nodes.length > 0 ? (
            <div className="dsl-graph-import-group">
              <div className="dsl-graph-import-group-head">
                <h3><span className="dsl-graph-kind-dot" data-kind="concept" aria-hidden="true" />知识点 <span>{selNodes.length} / {preview.nodes.length}</span></h3>
                <div className="dsl-graph-import-group-actions">
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('nodes', preview.nodes.map(n => n.key), true)}>全选</button>
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('nodes', [], false)}>全不选</button>
                </div>
              </div>
              <div className="dsl-graph-check-list">
                {preview.nodes.map(n => (
                  <label className="dsl-check dsl-graph-check-row" key={n.key}>
                    <input type="checkbox" checked={selection.nodes.has(n.key)} onChange={() => toggle('nodes', n.key)} />
                    <span className="dsl-graph-check-main">
                      <span className="dsl-graph-check-title"><span className="dsl-graph-kind-dot" data-kind={n.kind ?? 'concept'} aria-hidden="true" />{n.title || '未命名知识点'}</span>
                      <span className="dsl-graph-check-sub">{KIND_LABEL[n.kind ?? 'concept']}{n.summary ? ` · ${plainPreview(n.summary, 54)}` : ''}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ) : null}

          {preview.questions.length > 0 ? (
            <div className="dsl-graph-import-group">
              <div className="dsl-graph-import-group-head">
                <h3><span className="dsl-graph-kind-dot" data-kind="example" aria-hidden="true" />题目 <span>{selQuestions.length} / {preview.questions.length}</span></h3>
                <div className="dsl-graph-import-group-actions">
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('questions', preview.questions.map(q => q.key), true)}>全选</button>
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('questions', [], false)}>全不选</button>
                </div>
              </div>
              <div className="dsl-graph-check-list">
                {preview.questions.map((q, i) => (
                  <label className="dsl-check dsl-graph-check-row" key={q.key}>
                    <input type="checkbox" checked={selection.questions.has(q.key)} onChange={() => toggle('questions', q.key)} />
                    <span className="dsl-graph-check-main">
                      <span className="dsl-graph-check-title dsl-graph-check-question"><span className="dsl-graph-check-index">{i + 1}</span>{plainPreview(q.content, 100)}</span>
                      <span className="dsl-graph-check-sub">{q.warning ? q.warning : q.confidence !== undefined ? `识别置信度 ${Math.round(q.confidence * 100)}%` : '识别出的题目'}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ) : null}

          {preview.edges.length > 0 ? (
            <div className="dsl-graph-import-group">
              <div className="dsl-graph-import-group-head">
                <h3><span className="dsl-graph-kind-dot" data-kind="technique" aria-hidden="true" />关系 <span>{selEdges.length} / {preview.edges.length}</span></h3>
                <div className="dsl-graph-import-group-actions">
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('edges', preview.edges.map(e => e.key), true)}>全选</button>
                  <button type="button" className="dsl-graph-text-link" onClick={() => selectGroup('edges', [], false)}>全不选</button>
                </div>
              </div>
              <div className="dsl-graph-check-list">
                {preview.edges.map(e => (
                  <label className="dsl-check dsl-graph-check-row" key={e.key}>
                    <input type="checkbox" checked={selection.edges.has(e.key)} onChange={() => toggle('edges', e.key)} />
                    <span className="dsl-graph-check-main">
                      <span className="dsl-graph-check-title">
                        <span className={cx('dsl-graph-rel-tag', `rel-${e.relation}`)}>{REL_STYLES[e.relation]?.label ?? e.relation}</span>
                        {titleByKey.get(e.fromKey) ?? e.fromKey} → {titleByKey.get(e.toKey) ?? e.toKey}
                      </span>
                      <span className="dsl-graph-check-sub">关系仅在其两端知识点都被选中时才会创建。</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ) : null}
          {hasItems && totalSelected === 0 ? <p className="dsl-graph-muted-line">还没有勾选任何内容，至少选择一项后才能导入。</p> : null}
        </div>
      ) : null}
    </Modal>
  )
}
