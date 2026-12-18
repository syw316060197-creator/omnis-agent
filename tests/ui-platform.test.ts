import assert from 'node:assert/strict'
import test from 'node:test'
import { inferTaskIntent } from '../src/ui/task-intent.ts'
import { chooseDefaultEngine } from '../src/shared/default-engine.ts'

test('one composer separates requests from questions, negation and calendar mentions', () => {
  for (const goal of ['你周一有空吗？','先别修改代码','不要每天提醒我','这份报告是什么意思？','你怎么写周报？','以后周报按进度写']) assert.equal(inferTaskIntent(goal).target, 'chat', goal)
  assert.equal(inferTaskIntent('帮我写一份周报').requiresReview, false)
  assert.equal(inferTaskIntent('每周五自动写周报').target, 'schedule')
  assert.equal(inferTaskIntent('帮我写一份周报').target, 'document')
  assert.equal(inferTaskIntent('你好','autonomous').target, 'chat')
})
test('old local preference cannot hijack a new greeting', () => {
  assert.equal(chooseDefaultEngine([{id:'local',ready:true},{id:'openai',ready:true}],'local'), 'openai')
  assert.notEqual(chooseDefaultEngine([{id:'local',ready:true}]), 'local')
})
