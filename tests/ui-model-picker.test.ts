import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'

type Rect = { x: number; y: number; width: number; height: number; top: number; right: number; bottom: number; left: number }
type HostNode = {
  tag: string
  text: string
  props: Record<string, any>
  children: HostNode[]
  parent: HostNode | null
  style: Record<string, any>
  value: string
  rect: Rect
  clientHeight: number
  scrollHeight: number
  scrollTop: number
  options: HostNode[]
  contains(target: unknown): boolean
  getBoundingClientRect(): Rect
  focus(): void
  scrollIntoView(): void
}

const makeNode = (tag: string, text = ''): HostNode => {
  const result: HostNode = {
    tag, text, props: {}, children: [], parent: null, style: {}, value: '',
    rect: { x: 100, y: 200, width: 300, height: 36, top: 200, right: 400, bottom: 236, left: 100 },
    clientHeight: 190, scrollHeight: 190, scrollTop: 0,
    get options() { return this.children.filter(item => item.tag === 'option') },
    contains(target) { return target === this || this.children.some(child => child.contains(target)) },
    getBoundingClientRect() { return this.rect },
    focus() { const document = (globalThis as any).document; if (document) document.activeElement = this },
    scrollIntoView() {},
  }
  return result
}

const all = (root: HostNode): HostNode[] => [root, ...root.children.flatMap(all)]
const find = (root: HostNode, predicate: (item: HostNode) => boolean) => all(root).find(predicate)

async function picker(t: TestContext, options: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-picker-'))
  const filename = resolve('src/ui/components/ModelPicker.vue')
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings } })
  const source = script.content.replace('export default ', 'const __component = ') + '\n' + template.code + '\n__component.render = render; export default __component'
  const sourceFile = ts.createSourceFile('picker.ts', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(sourceFile, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier)).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose()
  const target = join(directory, 'ModelPicker.mjs')
  await writeFile(target, emitted)
  const { default: Component } = await import(pathToFileURL(target).href)

  const documentListeners = new Map<string, (event: any) => void>()
  const windowListeners = new Map<string, (event: any) => void>()
  const body = makeNode('body')
  const documentMock = {
    body,
    documentElement: { clientWidth: 900, clientHeight: 600 },
    activeElement: null as HostNode | null,
    querySelector: (selector: string) => selector === 'body' ? body : null,
    addEventListener: (name: string, listener: (event: any) => void) => documentListeners.set(name, listener),
    removeEventListener: (name: string) => documentListeners.delete(name),
  }
  const windowMock = {
    innerWidth: 900, innerHeight: 600,
    addEventListener: (name: string, listener: (event: any) => void) => windowListeners.set(name, listener),
    removeEventListener: (name: string) => windowListeners.delete(name),
  }
  const globals = globalThis as typeof globalThis & { document?: any; window?: any }
  const oldDocument = globals.document, oldWindow = globals.window
  globals.document = documentMock as any; globals.window = windowMock as any
  let cleanup: (() => void) | null = null
  t.after(async () => { try { cleanup?.() } finally { globals.document = oldDocument; globals.window = oldWindow; await rm(directory, { recursive: true, force: true }) } })

  const renderer = createRenderer<HostNode, HostNode>({
    createElement: tag => makeNode(tag), createText: value => makeNode('#text', value), createComment: value => makeNode('#comment', value),
    setText: (targetNode, value) => { targetNode.text = value },
    setElementText: (targetNode, value) => { targetNode.text = value; targetNode.children = [] },
    patchProp(targetNode, key, _previous, value) { targetNode.props[key] = value; if (key === 'value') targetNode.value = value; if (key === 'style' && value) targetNode.style = { ...value } },
    parentNode: targetNode => targetNode.parent,
    nextSibling: targetNode => targetNode.parent?.children[targetNode.parent.children.indexOf(targetNode) + 1] ?? null,
    querySelector: selector => documentMock.querySelector(selector),
    insert(targetNode, parent, anchor) { if (targetNode.parent) targetNode.parent.children.splice(targetNode.parent.children.indexOf(targetNode), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, targetNode); targetNode.parent = parent },
    remove(targetNode) { if (targetNode.parent) targetNode.parent.children.splice(targetNode.parent.children.indexOf(targetNode), 1); targetNode.parent = null },
  })
  const updates: string[] = []
  const root = makeNode('root')
  const app = renderer.createApp(Component, { id: 'model-id', maxlength: 128, modelValue: '', options, label: '模型 ID', 'onUpdate:modelValue': (value: string) => updates.push(value) })
  app.mount(root)
  cleanup = () => app.unmount()
  await nextTick()
  const input = find(root, item => item.tag === 'input' && item.props.role === 'combobox')!
  const control = find(root, item => item.props.class === 'model-picker-control')!
  return {
    root, body, input, control, updates, documentMock, documentListeners, windowListeners,
    async setDisabled(value: boolean) { (app as any)._instance.props.disabled = value; await nextTick() },
    async setOptions(value: string[]) { (app as any)._instance.props.options = value; await nextTick() },
  }
}

test('picker preserves native Home and End editing while closed and retains a typed filter on click', async t => {
  const options = Array.from({ length: 96 }, (_, index) => 'picker-model-' + String(index).padStart(2, '0') + '-long-name')
  const h = await picker(t, options)
  assert.equal(h.input.props.id, 'model-id', 'caller id belongs to the input')
  assert.equal(h.input.props.maxlength, 128)
  for (const key of ['Home', 'End']) {
    let prevented = false
    h.input.props.onKeydown({ key, preventDefault() { prevented = true } })
    assert.equal(prevented, false, key + ' should retain native caret editing while the list is closed')
    assert.equal(h.input.props['aria-expanded'], false)
  }

  h.input.props.onInput({ target: { value: 'picker-model-08' } })
  await nextTick()
  assert.equal(find(h.body, item => item.props.role === 'listbox')?.children.filter(item => item.props.role === 'option').length, 1)
  h.input.props.onClick()
  await nextTick()
  const list = find(h.body, item => item.props.role === 'listbox')!
  assert.equal(list.children.filter(item => item.props.role === 'option').length, 1, 'clicking a filtered input must preserve its filter')
  assert.equal(list.props.onPointerdown, undefined, 'native scrollbars receive pointer gestures directly')
})

test('picker prevents Enter from submitting when the typed model has no candidates', async t => {
  const h = await picker(t, [])
  h.input.props.onInput({ target: { value: 'manual-model-id' } })
  let prevented = false
  h.input.props.onKeydown({ key: 'Enter', preventDefault() { prevented = true } })
  assert.equal(prevented, true, 'Enter without candidates should not submit the surrounding form')
  assert.equal(h.updates.at(-1), 'manual-model-id', 'manual text remains available for saving')
})

test('picker closes immediately on Tab even while pointerup cleanup is pending', async t => {
  const h = await picker(t, ['model-one', 'model-two'])
  h.input.props.onClick(); await nextTick()
  const outside = makeNode('button')
  h.documentListeners.get('pointerdown')!({ target: h.input })
  h.documentListeners.get('pointerup')!({})
  h.documentMock.activeElement = outside
  h.control.props.onFocusout({ relatedTarget: outside })
  await nextTick()
  assert.equal(h.input.props['aria-expanded'], false, 'the pending pointer cleanup should finish the Tab dismissal')
})

test('picker clears stale pointer state and closes on pointercancel after focus leaves', async t => {
  const h = await picker(t, ['model-one', 'model-two'])
  h.input.props.onClick(); await nextTick()
  h.documentListeners.get('pointerdown')!({ target: h.input })
  const outside = makeNode('button')
  h.documentMock.activeElement = outside
  h.documentListeners.get('pointercancel')!({ target: outside })
  await nextTick()
  assert.equal(h.input.props['aria-expanded'], false, 'pointercancel should dismiss an unfocused picker')
})

test('picker ignores stale option clicks after becoming disabled', async t => {
  const h = await picker(t, ['model-one', 'model-two'])
  h.input.props.onClick(); await nextTick()
  const list = find(h.body, item => item.props.role === 'listbox')!
  const option = list.children.find(item => item.props.role === 'option')!
  await h.setDisabled(true)
  option.props.onClick()
  assert.deepEqual(h.updates, [], 'a disabled picker must not accept an option selection')
  assert.equal(h.input.props['aria-expanded'], false, 'disabling the picker should close its list')
})

test('picker closes when its option directory is cleared', async t => {
  const h = await picker(t, ['model-one', 'model-two'])
  h.input.props.onClick(); await nextTick()
  await h.setOptions([])
  assert.equal(h.input.props['aria-expanded'], false, 'an empty directory should close the open list')
})

test('picker supports list navigation, selection, re-opening, outside dismissal, and Tab blur', async t => {
  const options = Array.from({ length: 96 }, (_, index) => 'picker-model-' + String(index).padStart(2, '0') + '-long-name')
  const h = await picker(t, options)
  h.input.props.onClick(); await nextTick()
  h.input.props.onKeydown({ key: 'ArrowDown', preventDefault() {} }); await nextTick()
  const first = h.input.props['aria-activedescendant']
  h.input.props.onKeydown({ key: 'PageDown', preventDefault() {} }); await nextTick()
  assert.notEqual(h.input.props['aria-activedescendant'], first)
  h.input.props.onKeydown({ key: 'PageUp', preventDefault() {} }); await nextTick()
  assert.equal(h.input.props['aria-activedescendant'], first)
  h.input.props.onKeydown({ key: 'Home', preventDefault() {} }); await nextTick()
  assert.equal(h.input.props['aria-activedescendant'], 'model-choice-0')
  h.input.props.onKeydown({ key: 'End', preventDefault() {} }); await nextTick()
  assert.equal(h.input.props['aria-activedescendant'], 'model-choice-95')
  h.input.props.onKeydown({ key: 'Enter', preventDefault() {} }); await nextTick()
  assert.deepEqual(h.updates, ['picker-model-95-long-name'])
  assert.equal(h.input.props['aria-expanded'], false)

  h.input.props.onClick(); await nextTick()
  assert.equal(find(h.body, item => item.props.role === 'listbox')?.children.filter(item => item.props.role === 'option').length, 96, 'reopening after selection should allow switching models')
  const outside = makeNode('button')
  h.documentListeners.get('pointerdown')!({ target: outside })
  await nextTick()
  assert.equal(h.input.props['aria-expanded'], false)
  h.input.props.onClick(); await nextTick()
  h.documentMock.activeElement = outside
  assert.equal(h.control.contains(outside), false)
  assert.equal(find(h.body, item => item.props.role === 'listbox')!.contains(outside), false)
  h.control.props.onFocusout({ relatedTarget: outside })
  await nextTick(); await nextTick()
  assert.equal(h.input.props['aria-expanded'], false, 'Tab focus leaving the control closes the list')
})

test('short upward lists stay anchored and reposition or close as the viewport scrolls', async t => {
  const h = await picker(t, ['short-model-one', 'short-model-two'])
  h.input.rect = { x: 100, y: 550, width: 300, height: 36, top: 550, right: 400, bottom: 586, left: 100 }
  h.input.props.onClick(); await nextTick(); await nextTick()
  let list = find(h.body, item => item.props.role === 'listbox')!
  assert.equal(list.style.transform, 'translateY(-100%)')
  assert.equal(list.style.top, '546px', 'upward list bottom remains four pixels above the input')
  assert.ok(Number.parseFloat(list.style.maxHeight) <= 538)

  h.input.rect = { x: 120, y: 180, width: 260, height: 36, top: 180, right: 380, bottom: 216, left: 120 }
  h.windowListeners.get('scroll')!({})
  await nextTick()
  list = find(h.body, item => item.props.role === 'listbox')!
  assert.equal(list.style.transform, 'none')
  assert.equal(list.style.top, '220px', 'scrolling the settings panel keeps the list attached to the input')

  h.input.rect = { x: 120, y: -44, width: 260, height: 36, top: -44, right: 380, bottom: -8, left: 120 }
  h.windowListeners.get('scroll')!({})
  await nextTick()
  assert.equal(h.input.props['aria-expanded'], false, 'list closes when its anchor scrolls out of view')
})
