import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { QUIZ_TYPE_LABEL, groupQuestionsByType, orderChoiceKeys } from '../src/client/pages/quiz-sheet.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const quizSource = fs.readFileSync(path.join(here, '..', 'src', 'client', 'pages', 'Quiz.tsx'), 'utf8')

test('answer-sheet grouping keeps canonical type order and original global indices', () => {
  const questions = [
    { id: 's1', type: 'single' },
    { id: 'm1', type: 'multiple' },
    { id: 's2', type: 'single' },
    { id: 'c1', type: 'calculation' },
    { id: 'm2', type: 'multiple' },
  ]
  const groups = groupQuestionsByType(questions)
  assert.deepEqual(groups.map(group => group.type), ['single', 'multiple', 'calculation'])
  assert.deepEqual(groups.map(group => group.label), ['单选题', '多选题', '计算题'])
  assert.deepEqual(groups[0].rows.map(row => [row.item.id, row.index]), [['s1', 0], ['s2', 2]])
  assert.deepEqual(groups[1].rows.map(row => [row.item.id, row.index]), [['m1', 1], ['m2', 4]])
  assert.deepEqual(groups[2].rows.map(row => [row.item.id, row.index]), [['c1', 3]])
})

test('all question types have readable Chinese labels and unknown groups are absent', () => {
  assert.deepEqual(Object.keys(QUIZ_TYPE_LABEL), [
    'single', 'multiple', 'true_false', 'fill', 'numeric', 'short', 'calculation', 'essay',
  ])
  assert.ok(Object.values(QUIZ_TYPE_LABEL).every(label => label.length > 0))
  assert.equal(groupQuestionsByType([]).length, 0)
})

test('Quiz answer sheet renders grouped sections with typed accessibility labels', () => {
  assert.match(quizSource, /import \{ groupQuestionsByType, orderChoiceKeys \} from '\.\/quiz-sheet\.ts'/)
  assert.match(quizSource, /dsl-quiz-sheet-sections/)
  assert.match(quizSource, /dsl-quiz-sheet-section/)
  assert.match(quizSource, /aria-label=\{`\$\{group\.label\} 第 \$\{index \+ 1\} 题/)
  assert.match(quizSource, /groupQuestionsByType\(questions\)/)
  assert.match(quizSource, /\{group\.rows\.length\} 题/)
  assert.match(quizSource, /已答 \{groupAnswered\} \/ 未答 \{groupUnanswered\}/)
  assert.doesNotMatch(quizSource, /className="dsl-quiz-sheet-grid" role="group" aria-label="题号导航"/)
})

test('multiple-choice keys render in option order and legacy click order is normalized', () => {
  const options = [{ key: 'A' }, { key: 'B' }, { key: 'C' }, { key: 'D' }]
  assert.deepEqual(orderChoiceKeys(['B', 'A', 'C'], options), ['A', 'B', 'C'])
  assert.deepEqual(orderChoiceKeys(['c', 'C', ' a '], options), ['A', 'C'])
  assert.deepEqual(orderChoiceKeys(['X', 'B', 'A'], options), ['A', 'B', 'X'])
  assert.deepEqual(orderChoiceKeys(['B', 'A'], [{ key: 'B' }, { key: 'A' }]), ['B', 'A'])
  assert.match(quizSource, /import \{ groupQuestionsByType, orderChoiceKeys \} from '\.\/quiz-sheet\.ts'/)
  assert.match(quizSource, /choice: orderChoiceKeys\(next, question\?\.options \?\? \[\]\)/)
  assert.match(quizSource, /const orderedKeys = orderChoiceKeys\(keys, options\)/)
})
