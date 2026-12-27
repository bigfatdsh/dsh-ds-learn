import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KNOWLEDGE_DELETE_RETENTION, QUESTION_DELETE_ARCHIVE_HINT,
  knowledgeDeleteGuidance, knowledgeDeleteSuccessToast, questionDeleteConsequenceNotes, questionDeleteDecision,
  questionDeleteMetrics, questionDeleteSuccessToast,
} from '../src/client/pages/delete-state.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const pagesDir = path.join(here, '..', 'src', 'client', 'pages')
const read = name => fs.readFileSync(path.join(pagesDir, name), 'utf8')
const bank = read('Bank.tsx')
const knowledge = read('Knowledge.tsx')
const bankCss = read('bank.css')
const knowledgeCss = read('knowledge.css')

const questionImpact = (overrides = {}) => ({
  questionId: 'q-1',
  attempts: 0,
  quizItems: 0,
  childQuestions: 0,
  nodeLinks: 0,
  canDelete: true,
  blockers: [],
  ...overrides,
})

const knowledgeImpact = (overrides = {}) => ({
  docId: 'doc-1',
  title: '资料',
  chunks: 3,
  answerRefs: 0,
  canDelete: true,
  messages: [],
  ...overrides,
})

test('question delete metrics expose all four impact counts with stable labels', () => {
  const metrics = questionDeleteMetrics(questionImpact({ attempts: 2, quizItems: 1, childQuestions: 3, nodeLinks: 4 }))
  assert.deepEqual(metrics.map(item => [item.key, item.label, item.value]), [
    ['attempts', '作答次数', 2],
    ['quizItems', '被测验引用次数', 1],
    ['childQuestions', '子变式数', 3],
    ['nodeLinks', '知识点关联数', 4],
  ])
  assert.deepEqual(questionDeleteMetrics(questionImpact({ attempts: NaN, quizItems: -3 })).map(item => item.value), [0, 0, 0, 0])
})

test('question delete stays blocked by attempts or quiz references and never hides blockers', () => {
  assert.deepEqual(questionDeleteDecision(questionImpact()), { allowed: true, blockers: [] })
  assert.equal(questionDeleteDecision(questionImpact({ childQuestions: 3, nodeLinks: 2 })).allowed, true)

  const attempts = questionDeleteDecision(questionImpact({ attempts: 2, canDelete: false, blockers: ['已有 2 次作答记录。'] }))
  assert.equal(attempts.allowed, false)
  assert.deepEqual(attempts.blockers, ['已有 2 次作答记录。'])

  const quiz = questionDeleteDecision(questionImpact({ quizItems: 2 }))
  assert.equal(quiz.allowed, false)
  assert.match(quiz.blockers.join(' '), /测验/)
  assert.match(quiz.blockers.join(' '), /2/)

  const fallback = questionDeleteDecision(questionImpact({ canDelete: false }))
  assert.equal(fallback.allowed, false)
  assert.ok(fallback.blockers.length > 0)
  const blockedByMessage = questionDeleteDecision(questionImpact({ canDelete: false, blockers: ['关联数据仍需处理。'] }))
  assert.deepEqual(blockedByMessage.blockers, ['关联数据仍需处理。'])
})

test('question delete success toast reports detached children only when present', () => {
  assert.equal(questionDeleteSuccessToast({ ok: true, questionId: 'q-1', detachedChildren: 0 }), '题目已永久删除。')
  const toast = questionDeleteSuccessToast({ ok: true, questionId: 'q-1', detachedChildren: 2 })
  assert.match(toast, /2 个子变式/)
  assert.match(toast, /解除/)
})

test('question delete confirmation explains node-link and child-question consequences', () => {
  assert.deepEqual(questionDeleteConsequenceNotes(questionImpact()), [])
  const nodeOnly = questionDeleteConsequenceNotes(questionImpact({ nodeLinks: 3 }))
  assert.equal(nodeOnly.length, 1)
  assert.match(nodeOnly[0], /同时解除 3 个知识点关联/)
  const childOnly = questionDeleteConsequenceNotes(questionImpact({ childQuestions: 2 }))
  assert.equal(childOnly.length, 1)
  assert.match(childOnly[0], /解除 2 个子变式的父题引用/)
  assert.match(childOnly[0], /子题本身保留/)
  const both = questionDeleteConsequenceNotes(questionImpact({ nodeLinks: 4, childQuestions: 1 }))
  assert.equal(both.length, 2)
  assert.match(both.join(' '), /4 个知识点关联/)
  assert.match(both.join(' '), /1 个子变式/)
  assert.deepEqual(questionDeleteConsequenceNotes(questionImpact({ nodeLinks: -1, childQuestions: NaN })), [])
})

test('knowledge delete guidance states retention and answer-reference cleanup precisely', () => {
  const clean = knowledgeDeleteGuidance(knowledgeImpact())
  assert.deepEqual([clean.allowed, clean.chunks, clean.answerRefs], [true, 3, 0])
  assert.equal(clean.retentionNotice, KNOWLEDGE_DELETE_RETENTION)
  assert.match(clean.retentionNotice, /分块/)
  assert.match(clean.retentionNotice, /题目/)
  assert.match(clean.retentionNotice, /知识点/)
  assert.match(clean.retentionNotice, /知识树/)
  assert.match(clean.retentionNotice, /作答/)
  assert.match(clean.answerRefNotice, /没有/)
  assert.doesNotMatch(clean.answerRefNotice, /清理/)

  const referenced = knowledgeDeleteGuidance(knowledgeImpact({ answerRefs: 2 }))
  assert.equal(referenced.allowed, true)
  assert.equal(referenced.answerRefs, 2)
  assert.match(referenced.answerRefNotice, /2 处/)
  assert.match(referenced.answerRefNotice, /答案出处/)
  assert.match(referenced.answerRefNotice, /清理/)
  assert.match(referenced.answerRefNotice, /证据/)

  const notes = knowledgeDeleteGuidance(knowledgeImpact({ messages: ['将删除 3 个分块。'] }))
  assert.deepEqual(notes.notes, ['将删除 3 个分块。'])

  const blocked = knowledgeDeleteGuidance(knowledgeImpact({ canDelete: false, messages: ['资料仍在处理中。'] }))
  assert.equal(blocked.allowed, false)
  assert.deepEqual(blocked.blockers, ['资料仍在处理中。'])
  assert.deepEqual(blocked.notes, [])
  assert.equal(knowledgeDeleteGuidance(knowledgeImpact({ canDelete: false })).blockers.length, 1)
})

test('knowledge delete success toast uses clearedAnswerRefs and deletedChunks from the result', () => {
  const withRefs = knowledgeDeleteSuccessToast({ ok: true, clearedAnswerRefs: 2, deletedChunks: 4 })
  assert.match(withRefs, /4 个分块/)
  assert.match(withRefs, /2 处/)
  assert.match(withRefs, /答案出处/)
  assert.match(withRefs, /证据/)
  assert.equal(knowledgeDeleteSuccessToast({ ok: true, clearedAnswerRefs: 0, deletedChunks: 0 }), '已删除知识库资料。')
})

test('Bank keeps archive/restore and adds an archived view plus permanent-delete entry points', () => {
  assert.match(bank, /\{\s*value:\s*'archived',\s*label:\s*'已归档'\s*\}/)
  assert.match(bank, /view:\s*bankTab/)
  assert.match(bank, /还没有已归档的题目/)
  assert.match(bank, /归档题目/)
  assert.match(bank, /恢复题目/)
  assert.match(bank, /永久删除题目/)
  assert.match(bank, /api\.getQuestionDeleteImpact/)
  assert.match(bank, /api\.deleteQuestion/)
  assert.match(bank, /QuestionDeleteModal/)
  assert.match(bank, /data-autofocus/)
  assert.doesNotMatch(bank, /window\.confirm/)
})

test('Bank question deletion guards duplicate submits, stale responses, and list/detail refresh', () => {
  assert.match(bank, /questionDeleteLockRef/)
  assert.match(bank, /questionDeleteSeqRef/)
  assert.match(bank, /impact\.questionId !== question\.id/)
  assert.match(bank, /result\.questionId !== target\.question\.id/)
  assert.match(bank, /setItems\(prev => prev\.filter\(item => item\.id !== target\.question\.id\)\)/)
  assert.match(bank, /invalidate\(\)/)
  assert.match(bank, /questionDeleteSuccessToast\(result\)/)
  assert.match(bank, /questionDeleteConsequenceNotes\(impact\)/)
  assert.match(bank, /consequenceNotes\.map/)
  assert.match(bank, /QUESTION_DELETE_ARCHIVE_HINT/)
  assert.match(bankCss, /\.dsl-bank-delete-stem \{[^}]*overflow-wrap:\s*anywhere/)
  assert.match(bankCss, /\.dsl-bank-delete-stats \{[^}]*grid-template-columns/)
  assert.match(bankCss, /@media \(max-width: 520px\)/)
})

test('Knowledge deletion uses a real Modal with impact, blockers, busy guards and result feedback', () => {
  assert.doesNotMatch(knowledge, /window\.confirm/)
  assert.match(knowledge, /api\.getKnowledgeDeleteImpact/)
  assert.match(knowledge, /api\.deleteKnowledge/)
  assert.match(knowledge, /title="永久删除知识库资料？"/)
  assert.match(knowledge, /分块数/)
  assert.match(knowledge, /答案出处引用/)
  assert.match(knowledge, /retentionNotice/)
  assert.match(knowledge, /answerRefNotice/)
  assert.match(knowledge, /knowledgeDeleteGuidance/)
  assert.match(knowledge, /knowledgeDeleteSuccessToast\(result\)/)
  assert.match(knowledge, /deleteLockRef/)
  assert.match(knowledge, /deleteSeqRef/)
  assert.match(knowledge, /impact\.docId !== doc\.id/)
  assert.match(knowledge, /data-autofocus/)
  assert.match(knowledge, /删除资料/)
})

test('Knowledge releases the delete submit lock before its async list/space refresh', () => {
  const start = knowledge.indexOf('const confirmDelete = React.useCallback')
  assert.ok(start >= 0)
  const end = knowledge.indexOf('}, [deleteState, dsl, load, spaceId])', start)
  assert.ok(end > start)
  const block = knowledge.slice(start, end)
  assert.match(block, /deleteSeqRef\.current \+= 1[\s\S]*deleteLockRef\.current = false[\s\S]*await load\(\)/)
  assert.ok(block.indexOf('deleteLockRef.current = false') < block.indexOf('await load()'))
  assert.match(block, /await dsl\.refreshSpaces\(\)/)
  assert.doesNotMatch(block, /finally\s*\{[\s\S]*deleteLockRef\.current = false/)
  assert.match(knowledge, /const seq = \+\+seqRef\.current[\s\S]*if \(seq !== seqRef\.current\) return/)
})

test('Knowledge keeps existing actions and safely wraps long titles without raw HTML', () => {
  assert.match(knowledge, /generateHandout/)
  assert.match(knowledge, /下载 Markdown/)
  assert.match(knowledge, /删除资料/)
  assert.match(knowledge, /title=\{deleteState\.doc\.title\}/)
  assert.doesNotMatch(knowledge, /dangerouslySetInnerHTML/)
  assert.doesNotMatch(bank, /dangerouslySetInnerHTML/)
  assert.match(knowledgeCss, /\.dsl-kn-delete-title \{[^}]*overflow-wrap:\s*anywhere/)
  assert.match(knowledgeCss, /\.dsl-kn-delete-title \{[^}]*white-space:\s*pre-wrap/)
  assert.ok(QUESTION_DELETE_ARCHIVE_HINT.includes('归档'))
})
