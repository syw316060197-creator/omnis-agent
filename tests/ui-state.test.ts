import test from 'node:test'
import assert from 'node:assert/strict'
import { createAttachmentManifest, SubmissionLedger, summarizeUsage, visibleSessions, safeWebUrl, parseMarkdown, parseGitDiff, inlineTokens, createRefreshQueue } from '../src/ui/state.ts'
import type { Session, Usage } from '../src/shared/types.ts'

function storage() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}

test('an unknown submission outcome retains the same UUID and payload across retries and reload', () => {
  const persisted = storage()
  let next = 0
  const first = new SubmissionLedger(persisted, () => `request-${++next}`)
  const submitted = first.begin('session-a', { prompt: '检查项目', engineId: 'local' })
  assert.equal(submitted.clientRequestId, 'request-1')
  assert.deepEqual(first.begin('session-a', { prompt: '检查项目', engineId: 'local' }), submitted)
  const reloaded = new SubmissionLedger(persisted, () => 'different-id')
  assert.deepEqual(reloaded.pending('session-a'), submitted)
  assert.deepEqual(reloaded.begin('session-a', { prompt: '检查项目', engineId: 'local' }), submitted)
})

test('submission ledger persists request identity and attachment checksums without attachment content', () => {
  const persisted = storage()
  const attachments = [
    { kind: 'text' as const, name: 'private.md', content: 'sensitive source text' },
    { kind: 'image' as const, name: 'private.png', mimeType: 'image/png' as const, data: 'cHJpdmF0ZS1pbWFnZQ==' },
  ]
  const ledger = new SubmissionLedger(persisted, () => 'request-safe')
  ledger.begin('session-safe', { prompt: 'Use these references', engineId: 'local', attachments })

  const stored = persisted.getItem('omnis.pending.v1') ?? ''
  assert.equal(stored.includes('sensitive source text'), false)
  assert.equal(stored.includes('cHJpdmF0ZS1pbWFnZQ=='), false)
  const restored = new SubmissionLedger(persisted, () => 'new-request')
  assert.equal(restored.pending('session-safe')?.clientRequestId, 'request-safe')
  assert.equal(restored.pending('session-safe')?.prompt, 'Use these references')
  assert.equal(restored.pending('session-safe')?.attachments, undefined)
})

test('attachment manifests use a stable SHA-256 fingerprint of the in-memory source', () => {
  assert.deepEqual(createAttachmentManifest([{ name: 'notes.md', content: 'abc' }]), [{
    kind: 'text', name: 'notes.md', byteLength: 3,
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  }])
  assert.equal(createAttachmentManifest([{ kind: 'image', name: 'one.png', mimeType: 'image/png', data: 'YQ==' }])[0]?.byteLength, 1)
})

test('legacy submission and retry ledger rows are sanitized while preserving their receipts', () => {
  const persisted = storage()
  const originalAttachment = { name: 'legacy.md', content: 'legacy source body' }
  persisted.setItem('omnis.pending.v1', JSON.stringify([
    ['session-old', { prompt: 'legacy prompt', engineId: 'codex', clientRequestId: 'old-request', attachments: [originalAttachment] }],
    ['retry:turn-old', { prompt: 'retry prompt', engineId: 'codex', clientRequestId: 'retry-request' }],
  ]))

  const ledger = new SubmissionLedger(persisted)
  assert.equal(ledger.pending('session-old')?.clientRequestId, 'old-request')
  assert.equal(ledger.pending('session-old')?.prompt, 'legacy prompt')
  assert.equal(ledger.pending('session-old')?.attachments, undefined)
  assert.equal(ledger.provideAttachments('session-old', [{ name: 'legacy.md', content: 'different body' }]), false)
  assert.equal(ledger.provideAttachments('session-old', [originalAttachment]), true)
  assert.equal(ledger.pending('session-old')?.clientRequestId, 'old-request')
  assert.throws(() => ledger.begin('session-old', { prompt: 'legacy prompt', engineId: 'codex', attachments: [{ name: 'legacy.md', content: 'different body' }] }))
  assert.equal(ledger.pending('retry:turn-old')?.clientRequestId, 'retry-request')
  assert.equal(ledger.reconcile('retry:turn-old', [{ clientRequestId: 'retry-request' }]), true)
  assert.equal((persisted.getItem('omnis.pending.v1') ?? '').includes('legacy source body'), false)
})

test('an unresolved request cannot silently be replaced by edited input', () => {
  const ledger = new SubmissionLedger(storage(), () => 'same-id')
  ledger.begin('s', { prompt: '第一项任务', engineId: 'codex' })
  assert.throws(() => ledger.begin('s', { prompt: '第二项任务', engineId: 'codex' }))
  assert.throws(() => ledger.begin('s', { prompt: '第一项任务', engineId: 'openai' }))
  assert.equal(ledger.pending('s')?.prompt, '第一项任务')
})

test('only a matching authoritative receipt clears an unresolved request', () => {
  let next = 0
  const ledger = new SubmissionLedger(storage(), () => `id-${++next}`)
  ledger.begin('s', { prompt: '检查', engineId: 'local' })
  assert.equal(ledger.reconcile('s', [{ clientRequestId: 'another' }]), false)
  assert.equal(ledger.pending('s')?.clientRequestId, 'id-1')
  assert.equal(ledger.reconcile('s', [{ clientRequestId: 'id-1' }]), true)
  assert.equal(ledger.pending('s'), null)
  assert.equal(ledger.begin('s', { prompt: '检查', engineId: 'local' }).clientRequestId, 'id-2')
})

test('retry attempts and other sessions have independent persisted request identities', () => {
  let next = 0
  const ledger = new SubmissionLedger(storage(), () => `id-${++next}`)
  ledger.begin('a', { prompt: 'A', engineId: 'local' })
  ledger.begin('b', { prompt: 'B', engineId: 'local' })
  const retry = ledger.begin('retry:turn-1', { prompt: 'A', engineId: 'local' })
  assert.equal(retry.clientRequestId, 'id-3')
  ledger.settle('b')
  assert.equal(ledger.pending('a')?.clientRequestId, 'id-1')
  assert.equal(ledger.pending('retry:turn-1')?.clientRequestId, 'id-3')
})

test('unknown model usage and cost remain unknown when other turns have exact zero usage', () => {
  const known: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
  const unknown: Usage = { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }
  assert.deepEqual(summarizeUsage([known, unknown]), { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
  assert.deepEqual(summarizeUsage([known]), known)
  assert.deepEqual(summarizeUsage([]), unknown)
  assert.equal(summarizeUsage([{ ...known, costUsd: 0.2 }, { ...known, costUsd: 0.3 }]).costUsd, 0.5)
})

test('session search respects workspace and archive state while sorting latest activity first', () => {
  const row = (id: string, workspaceId: string, title: string, archived: boolean, updatedAt: string): Session => ({ id, workspaceId, title, archived, updatedAt, createdAt: updatedAt, engineId: 'local' })
  const sessions = [row('1', 'a', 'API 调试', false, '2026-12-01'), row('2', 'a', 'api 文档', false, '2026-12-03'), row('3', 'a', 'API 归档', true, '2026-12-04'), row('4', 'b', 'API 其他', false, '2026-12-05')]
  assert.deepEqual(visibleSessions(sessions, 'a', false, ' api ').map(s => s.id), ['2', '1'])
  assert.deepEqual(visibleSessions(sessions, 'a', true, '').map(s => s.id), ['3'])
  assert.deepEqual(visibleSessions(sessions, 'b', false, '').map(s => s.id), ['4'])
})

test('readable message parsing keeps source text inert and only allows web links', () => {
  assert.equal(safeWebUrl('javascript:alert(1)'), null)
  assert.equal(safeWebUrl('data:text/html,hello'), null)
  assert.equal(safeWebUrl('https://example.com/a?q=1'), 'https://example.com/a?q=1')
  assert.equal(safeWebUrl('file:///C:/secret'), null)
  const blocks = parseMarkdown('# 标题\n\n```html\n<img src=x onerror=alert(1)>\n```\n\n<script>alert(1)</script>')
  assert.equal(blocks[0]?.kind, 'heading')
  assert.deepEqual(blocks[1], { kind: 'code', language: 'html', text: '<img src=x onerror=alert(1)>' })
  assert.equal(blocks[2]?.text, '<script>alert(1)</script>')
})

test('events arriving during an authoritative reload cause one follow-up reload without overlap', async () => {
  let release: () => void = () => {}
  let serverVersion = 1
  let renderedVersion = 0
  let calls = 0
  let active = 0
  const refresh = createRefreshQueue(async () => {
    calls++
    assert.equal(active++, 0, 'reloads must not overlap')
    const snapshot = serverVersion
    if (calls === 1) await new Promise<void>(resolve => { release = resolve })
    renderedVersion = snapshot
    active--
  })
  const first = refresh()
  serverVersion = 2
  const second = refresh()
  const third = refresh()
  release()
  await Promise.all([first, second, third])
  assert.equal(renderedVersion, 2)
  assert.equal(calls, 2)
})

test('authoritative reload can recover after a failed fetch', async () => {
  let calls = 0
  const refresh = createRefreshQueue(async () => { if (++calls === 1) throw new Error('offline') })
  await assert.rejects(refresh(), /offline/)
  await refresh()
  assert.equal(calls, 2)
})

test('markdown parser supports tables, grouped quotes, ordered lists, horizontal rules and inline styles safely', () => {
  const md = [
    '> line one',
    '> line two',
    '',
    '| Name | Status |',
    '| --- | --- |',
    '| UI | **Ready** |',
    '',
    '1. First *item*',
    '  2. Nested ~~old~~ item',
    '---',
  ].join('\n')
  const blocks = parseMarkdown(md)
  assert.equal(blocks[0]?.kind, 'quote')
  assert.equal(blocks[0]?.text, 'line one\nline two')
  assert.equal(blocks[1]?.kind, 'table')
  if (blocks[1]?.kind === 'table') {
    assert.deepEqual(blocks[1].headers, ['Name', 'Status'])
    assert.deepEqual(blocks[1].rows, [['UI', '**Ready**']])
  }
  assert.equal(blocks[2]?.kind, 'list')
  if (blocks[2]?.kind === 'list') {
    assert.equal(blocks[2].ordered, true)
    assert.equal(blocks[2].marker, '1.')
  }
  assert.equal(blocks[3]?.kind, 'list')
  if (blocks[3]?.kind === 'list') {
    assert.equal(blocks[3].depth, 1)
  }
  assert.equal(blocks[4]?.kind, 'rule')
  assert.deepEqual(inlineTokens('*em* and ~~del~~'), [
    { kind: 'italic', text: 'em' },
    { kind: 'text', text: ' and ' },
    { kind: 'strike', text: 'del' },
  ])
})

test('git diff parser splits files and counts added and removed lines', () => {
  const raw = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-old line',
    '+new line',
    ' context',
  ].join('\n')
  const sections = parseGitDiff(raw)
  assert.equal(sections.length, 1)
  assert.equal(sections[0]?.path, 'src/a.ts')
  assert.equal(sections[0]?.added, 1)
  assert.equal(sections[0]?.removed, 1)
  assert.equal(parseGitDiff('').length, 0)
})
