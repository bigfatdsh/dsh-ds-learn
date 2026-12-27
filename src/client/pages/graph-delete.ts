import type { GraphEdgeDeleteImpact, GraphNodeDeleteImpact, KnowledgeEdge } from '../../shared/types.ts'

export const NODE_DELETE_POLICY = '删除知识点只解除题目关联并移除关系，不删除题目或作答'
export const EDGE_DELETE_POLICY = '只删除这条关系，不会删除两端知识点。'

const RELATION_LABELS: Record<string, string> = {
  prerequisite: '先修',
  contains: '包含',
  applies: '适用',
  related: '关联',
  contrast: '易混',
}

export function relationDisplayLabel(relation: string): string {
  const key = relation.trim()
  return RELATION_LABELS[key] ?? (key || '知识关系')
}

export interface DeleteImpactRow {
  key: string
  label: string
  value: string
  hint: string
}

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** The impact shown before deleting a node. Counts are defensive: a malformed negative count never reads as destructive work. */
export function nodeDeleteImpactRows(impact: GraphNodeDeleteImpact): DeleteImpactRow[] {
  const questionLinks = safeCount(impact.questionLinks)
  const edges = safeCount(impact.edges)
  const children = safeCount(impact.children)
  const quizRefs = safeCount(impact.quizRefs)
  const parentTitle = impact.parentTitle?.trim()
  return [
    {
      key: 'questionLinks',
      label: '题目关联',
      value: `${questionLinks} 个`,
      hint: questionLinks > 0 ? '只解除关联，题目与作答历史保留' : '没有需要解除的题目关联',
    },
    {
      key: 'edges',
      label: '知识关系',
      value: `${edges} 条`,
      hint: edges > 0 ? '相关关系将一并移除' : '没有需要移除的知识关系',
    },
    {
      key: 'children',
      label: '子知识点',
      value: `${children} 个`,
      hint: children > 0
        ? parentTitle
          ? `子节点将上移至父节点：${parentTitle}`
          : '子节点将上移为顶层知识点'
        : '没有子知识点',
    },
    {
      key: 'quizRefs',
      label: '测验引用',
      value: `${quizRefs} 处`,
      hint: quizRefs > 0 ? '将清理测验快照中的引用' : '没有测验快照引用',
    },
  ]
}

export interface EdgeDeleteImpactView {
  fromTitle: string
  toTitle: string
  relation: string
  label: string
}

/** A normalized, presentation-ready view of an edge delete impact; a label equal to the relation name is not repeated. */
export function edgeDeleteImpactView(impact: GraphEdgeDeleteImpact): EdgeDeleteImpactView {
  const relation = relationDisplayLabel(impact.relation)
  const label = impact.label?.trim() ?? ''
  return {
    fromTitle: impact.fromTitle.trim() || '未命名知识点',
    toTitle: impact.toTitle.trim() || '未命名知识点',
    relation,
    label: label && label !== relation ? label : '',
  }
}

export function usableImpactMessages(messages: readonly string[] | undefined): string[] {
  return (messages ?? []).map(message => message.trim()).filter(Boolean)
}

export function canConfirmDeletion(input: {
  impactReady: boolean
  loading: boolean
  busy: boolean
  impactError: boolean
}): boolean {
  return input.impactReady && !input.loading && !input.busy && !input.impactError
}

/** Stable React keys for node-detail edges; a later copy with the same id wins for status/label updates. */
export function dedupeEdgesById<T extends Pick<KnowledgeEdge, 'id'>>(edges: readonly T[]): T[] {
  const byId = new Map<string, T>()
  for (const edge of edges) byId.set(edge.id, edge)
  return [...byId.values()]
}
