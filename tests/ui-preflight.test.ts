import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import type { CompletionCriteria } from '../src/shared/types.ts'
import { button, labeled, mountComponent, text } from './ui-platform-renderer.ts'

const path = 'src/ui/components/TaskPreflight.vue'
const props = {
  workspace: { name: '示例', path: 'E:/project' },
  taskKind: 'coding', engine: { name: 'Codex', id: 'codex', ready: true, capabilities: { fileWrite: true, shellExec: true } },
  approvedMcpNames: ['reader'], attachments: [{ name: 'brief.txt' }], suggestion: '检查所有输出',
}

test('suggestions stay optional while required files use normalized relative paths', async t => {
  const draft = ref<CompletionCriteria | null>(null)
  const { root, calls } = await mountComponent(t, path, () => ({ ...props, draft: draft.value, 'onUpdate:draft': (value: CompletionCriteria | null) => { draft.value = value } }))
  const toggle = labeled(root, '查看本次任务预检')
  assert.equal(toggle.props['aria-expanded'], false)
  toggle.props.onClick()
  await nextTick()
  assert.equal(draft.value, null)
  assert.equal(labeled(root, '完成标准').props.value, '')
  assert.equal(labeled(root, '完成标准').props.placeholder, props.suggestion)
  assert.match(text(root), /reader/)
  assert.match(text(root), /brief.txt/)
  assert.match(text(root), /E:\/project/)
  const file = labeled(root, '必需文件相对路径')
  const type = async (value: string) => { file.props.onInput({ target: { value } }); await nextTick() }
  await type('../other')
  assert.equal(button(root, '添加文件').props.disabled, true)
  assert.match(text(root), /相对路径/)
  await type('docs' + String.fromCharCode(92) + 'output.txt')
  button(root, '添加文件').props.onClick()
  await nextTick()
  assert.deepEqual(draft.value, { text: '', requiredFiles: ['docs/output.txt'] })
  await type('docs/output.txt')
  assert.match(text(root), /已添加/)
  await type('')
  labeled(root, '完成标准').props.onInput({ target: { value: '核对文件' } })
  await nextTick()
  button(root, '使用建议').props.onClick()
  await nextTick()
  assert.deepEqual(draft.value, { text: props.suggestion, requiredFiles: ['docs/output.txt'] })
  labeled(root, '移除文件 docs/output.txt').props.onClick()
  await nextTick()
  assert.deepEqual(draft.value, { text: props.suggestion, requiredFiles: [] })
  labeled(root, '完成标准').props.onInput({ target: { value: '' } })
  await nextTick()
  assert.equal(draft.value, null)
  assert.equal(calls.length, 0)
})

test('scope reflects the current task, collaboration, images and host boundaries', async t => {
  const config = ref<Record<string, unknown>>({ collaboration: true })
  const { root } = await mountComponent(t, path, () => ({ ...props, ...config.value, draft: null }))
  labeled(root, '查看本次任务预检').props.onClick()
  await nextTick()
  assert.match(text(root), /独立工作树/)
  assert.doesNotMatch(text(root), /reader/)
  config.value = { taskKind: 'conversation', autoDelegate: true }
  await nextTick()
  assert.match(text(root), /独立文本/)
  assert.match(text(root), /工具关闭/)
  config.value = { taskKind: 'conversation', engine: { id: 'openai', name: 'API', ready: true }, attachments: [{ kind: 'image', name: 'image.png' }] }
  await nextTick()
  assert.match(text(root), /图片.*关闭/)
  config.value = { taskKind: 'diagnostic', engine: { id: 'local', name: '诊断', ready: true } }
  await nextTick()
  assert.match(text(root), /Git 差异摘要/)
  assert.doesNotMatch(text(root), /reader/)
})
