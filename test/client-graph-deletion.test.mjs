import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canConfirmDeletion, dedupeEdgesById, EDGE_DELETE_POLICY, edgeDeleteImpactView,
  NODE_DELETE_POLICY, nodeDeleteImpactRows, relationDisplayLabel, usableImpactMessages,
} from '../src/client/pages/graph-delete.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const graphSource = fs.readFileSync(path.join(here, '..', 'src', 'client', 'pages', 'Graph.tsx'), 'utf8')
const graphCss = fs.readFileSync(path.join(here, '..', 'src', 'client', 'pages', 'graph.css'), 'utf8')

function nodeImpact(overrides = {}) {
  return {
    nodeId: 'n1',
    title: '导数',
    questionLinks: 3,
    edges: 2,
    children: 1,
    quizRefs: 4,
    parentTitle: '微积分',
    messages: ['题目和作答历史会保留。'],
    ...overrides,
  }
}

function edgeImpact(overrides = {}) {
  return {
    edgeId: 'e1',
    fromTitle: '极限',
    toTitle: '导数',
    relation: 'prerequisite',
    label: '先修',
    ...overrides,
  }
}

test('node delete impact copy states that questions and attempts are preserved', () => {
  assert.equal(NODE_DELETE_POLICY, '删除知识点只解除题目关联并移除关系，不删除题目或作答')
  assert.match(NODE_DELETE_POLICY, /不删除题目或作答/)
})

test('node delete impact rows show all counts and reparent destination', () => {
  const rows = nodeDeleteImpactRows(nodeImpact())
  assert.deepEqual(rows.map(row => [row.key, row.value]), [
    ['questionLinks', '3 个'],
    ['edges', '2 条'],
    ['children', '1 个'],
    ['quizRefs', '4 处'],
  ])
  assert.equal(rows.find(row => row.key === 'questionLinks')?.hint, '只解除关联，题目与作答历史保留')
  assert.equal(rows.find(row => row.key === 'children')?.hint, '子节点将上移至父节点：微积分')
  assert.equal(rows.find(row => row.key === 'quizRefs')?.hint, '将清理测验快照中的引用')
})

test('node delete impact lifts root children to top level and handles empty/malformed counts safely', () => {
  const rows = nodeDeleteImpactRows(nodeImpact({ questionLinks: 0, edges: 0, children: 2, quizRefs: 0, parentTitle: '  ' }))
  assert.equal(rows.find(row => row.key === 'children')?.hint, '子节点将上移为顶层知识点')
  assert.match(rows.find(row => row.key === 'questionLinks')?.hint ?? '', /没有需要解除/)
  assert.match(rows.find(row => row.key === 'edges')?.hint ?? '', /没有需要移除/)
  assert.match(rows.find(row => row.key === 'quizRefs')?.hint ?? '', /没有测验快照引用/)
  const empty = nodeDeleteImpactRows(nodeImpact({ children: 0 }))
  assert.equal(empty.find(row => row.key === 'children')?.hint, '没有子知识点')
  const malformed = nodeDeleteImpactRows(nodeImpact({ questionLinks: -2, edges: Number.NaN, children: 0, quizRefs: -1 }))
  assert.equal(malformed[0]?.value, '0 个')
  assert.equal(malformed[1]?.value, '0 条')
  assert.equal(malformed[3]?.value, '0 处')
})

test('edge delete copy and impact view keep node titles while showing relation and custom label', () => {
  assert.match(EDGE_DELETE_POLICY, /不会删除两端知识点/)
  const view = edgeDeleteImpactView(edgeImpact({ label: '求导基础' }))
  assert.deepEqual(view, { fromTitle: '极限', toTitle: '导数', relation: '先修', label: '求导基础' })
  const duplicateLabel = edgeDeleteImpactView(edgeImpact())
  assert.equal(duplicateLabel.label, '')
  assert.equal(relationDisplayLabel('related'), '关联')
  assert.equal(relationDisplayLabel('custom-relation'), 'custom-relation')
  assert.equal(relationDisplayLabel('  '), '知识关系')
})

test('impact messages are trimmed and empty messages are dropped', () => {
  assert.deepEqual(usableImpactMessages(['  保留作答  ', '', '   ', '清理快照']), ['保留作答', '清理快照'])
  assert.deepEqual(usableImpactMessages(undefined), [])
})

test('confirm availability requires a loaded impact and no loading, busy or load error', () => {
  const ready = { impactReady: true, loading: false, busy: false, impactError: false }
  assert.equal(canConfirmDeletion(ready), true)
  assert.equal(canConfirmDeletion({ ...ready, impactReady: false }), false)
  assert.equal(canConfirmDeletion({ ...ready, loading: true }), false)
  assert.equal(canConfirmDeletion({ ...ready, busy: true }), false)
  assert.equal(canConfirmDeletion({ ...ready, impactError: true }), false)
})

test('node detail edges are deduped by id, keeping later status/label updates and stable insertion order', () => {
  const edges = dedupeEdgesById([
    { id: 'e1', from: 'a', to: 'b', relation: 'related', status: 'pending', label: '关联' },
    { id: 'e2', from: 'b', to: 'c', relation: 'related', status: 'confirmed', label: '关联' },
    { id: 'e1', from: 'a', to: 'b', relation: 'related', status: 'confirmed', label: '已确认' },
  ])
  assert.deepEqual(edges.map(edge => edge.id), ['e1', 'e2'])
  assert.equal(edges[0]?.status, 'confirmed')
  assert.equal(edges[0]?.label, '已确认')
})

test('Graph UI loads impacts before either delete API and shares the guarded confirmation flow', () => {
  assert.match(graphSource, /api\.getNodeDeleteImpact\(/)
  assert.match(graphSource, /api\.deleteNode\(/)
  assert.match(graphSource, /api\.getEdgeDeleteImpact\(/)
  assert.match(graphSource, /api\.deleteEdge\(/)
  assert.match(graphSource, /deleteSeqRef/)
  assert.match(graphSource, /NODE_DELETE_POLICY/)
  assert.match(graphSource, /EDGE_DELETE_POLICY/)
  assert.match(graphSource, /nodeDeleteImpactRows/)
  assert.match(graphSource, /edgeDeleteImpactView/)
  assert.match(graphSource, /dedupeEdgesById/)
  assert.match(graphSource, /canConfirmDeletion/)
  assert.match(graphSource, /aria-busy=/)
  assert.match(graphSource, /role="status"/)
})

test('Graph exposes edge delete controls in the relation list and styles both confirmation variants', () => {
  assert.match(graphSource, /onDeleteEdge/)
  assert.match(graphSource, /onClick=\{\(\) => onDeleteEdge\(edge\)\}/)
  assert.match(graphSource, /删除关系/)
  assert.match(graphSource, /dsl-graph-rel-delete/)
  assert.match(graphCss, /\.dsl-graph-rel-row\b/)
  assert.match(graphCss, /\.dsl-graph-rel-delete\b/)
  assert.match(graphCss, /\.dsl-graph-delete-impact\b/)
  assert.match(graphCss, /\.dsl-graph-edge-delete-nodes\b/)
})

test('Graph renders server impact messages inside the node deletion modal', () => {
  assert.match(graphSource, /usableImpactMessages\(nodeImpact\.messages\)/)
  assert.match(graphSource, /messages\.map\(/)
  assert.match(graphSource, /className="dsl-graph-delete-messages"/)
  assert.match(graphCss, /\.dsl-graph-delete-messages\b/)
})
