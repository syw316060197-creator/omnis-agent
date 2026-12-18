import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick } from 'vue'
import { button, mountComponent, text } from './ui-platform-renderer.ts'
import { parseWorkbenchRoute, workbenchPath } from '../src/ui/navigation.ts'

test('HelpGuide shows first-use steps, submission confirmation, module map, and offline limits', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/HelpGuide.vue', () => ({ online: false }))
  const content = text(root)
  for (const phrase of ['快速开始', '发送与确认', '普通对话', '只读项目分析', '隔离编程', '任务中心', '个人资料库', '能力工坊', '模型与设备设置']) {
    assert.ok(content.includes(phrase), `help guide should explain ${phrase}`)
  }
  assert.match(content, /主机离线.*(?:不能|无法)执行/)
  assert.equal(button(root, '开始普通对话').props.disabled, true)
  assert.equal(button(root, '连接已有项目').props.disabled, true)
  assert.ok(!content.includes('有可选的对话引擎'))
})

test('HelpGuide navigation emits the selected destination without requesting data', async t => {
  const selected: string[] = []
  const actions = {
    general: '开始普通对话', back: '返回对话', tasks: '打开任务中心', library: '打开个人资料库',
    artifacts: '查看成果', capabilities: '进入能力工坊', settings: '模型与设备设置', workspace: '连接已有项目', search: '打开查找',
  }
  const handlers = Object.fromEntries(Object.keys(actions).map(key => ['on' + key[0]!.toUpperCase() + key.slice(1), () => selected.push(key)]))
  const { root, calls } = await mountComponent(t, 'src/ui/components/HelpGuide.vue', () => ({ ...handlers, online: true, chatReady: true }))
  for (const label of Object.values(actions)) button(root, label).props.onClick()
  await nextTick()
  assert.deepEqual(selected, Object.keys(actions))
  assert.equal(calls.length, 0)
})

test('sidebar opens the guide from its own navigation item', async t => {
  let visits = 0
  const { root } = await mountComponent(t, 'src/ui/components/WorkbenchSidebar.vue', () => ({
    workspaces: [], sessions: [], states: {}, workspaceId: null, sessionId: null, archived: false, open: true,
    busy: false, connected: 'online', connectionLabel: '主机在线', capabilitiesOpen: false, guideOpen: true,
    running: 0, queued: 0, settingsAvailable: true, onGuide: () => visits++,
  }))
  const guide = button(root, '使用指南')
  assert.equal(guide.props['aria-current'], 'page')
  guide.props.onClick()
  assert.equal(visits, 1)
})

test('guide route round trips and retains its workspace', () => {
  const route = parseWorkbenchRoute('/guide', '?workspace=alpha')
  assert.deepEqual(route, { view: 'guide', workspaceId: 'alpha' })
  assert.equal(workbenchPath(route), '/guide?workspace=alpha')
  assert.equal(workbenchPath({ view: 'guide' }), '/guide')
  assert.deepEqual(parseWorkbenchRoute('/guide', '?capability=other'), { view: 'guide' })
  assert.equal(parseWorkbenchRoute('/elsewhere', '').view, 'chat')
})
