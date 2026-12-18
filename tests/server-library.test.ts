import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersonalLibrary, handleLibraryRoute } from '../src/server/library.ts'
import { exportOfficeDocument } from '../src/server/office-export.ts'

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-library-'))
  const library = new PersonalLibrary(dataDir)
  return {
    dataDir,
    library,
    async close() { library.close(); await rm(dataDir, { recursive: true, force: true }) },
  }
}

function request(library: PersonalLibrary, method: string, path: string, options: { query?: string; body?: unknown } = {}) {
  return handleLibraryRoute(library, {
    method,
    path,
    query: new URLSearchParams(options.query),
    body: options.body,
  })
}

test('notes and result text persist in SQLite and search returns bounded metadata', async () => {
  const f = await fixture()
  try {
    const created = await request(f.library, 'POST', '/api/library/items', { body: {
      kind: 'note', title: 'Release checklist', content: 'Verify migration before release.', category: 'engineering', tags: ['release', 'database'],
    } })
    assert.equal(created?.status, 201)
    const item = created?.body as any
    assert.equal(item.kind, 'note')
    assert.equal(item.version, 1)
    assert.equal(item.contentText, 'Verify migration before release.')
    assert.equal(item.source.kind, 'manual')

    const result = await request(f.library, 'POST', '/api/library/items', { body: {
      kind: 'result', title: 'Market review', content: 'A completed analysis result.', source: { kind: 'result', label: 'Saved from a completed answer' },
    } })
    assert.equal((result?.body as any).kind, 'result')

    const listed = await request(f.library, 'GET', '/api/library', { query: 'q=migration&category=engineering&tag=database&limit=5' })
    const rows = (listed?.body as any).items
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, item.id)
    assert.equal(rows[0].excerpt, 'Verify migration before release.')
    assert.equal('contentText' in rows[0], false)

    for (const q of ['database', 'engineering']) {
      const metadataMatch = await request(f.library, 'GET', '/api/library', { query: 'q=' + q })
      assert.deepEqual((metadataMatch?.body as any).items.map((row: any) => row.id), [item.id])
    }
    const page1 = await request(f.library, 'GET', '/api/library', { query: 'limit=1&offset=0' })
    const page2 = await request(f.library, 'GET', '/api/library', { query: 'limit=1&offset=1' })
    assert.equal((page1?.body as any).items.length, 1)
    assert.equal((page1?.body as any).hasMore, true)
    assert.notEqual((page1?.body as any).items[0].id, (page2?.body as any).items[0].id)

    f.library.close()
    const reopened = new PersonalLibrary(f.dataDir)
    try {
      const detail = await request(reopened, 'GET', `/api/library/items/${item.id}`)
      assert.equal((detail?.body as any).contentText, 'Verify migration before release.')
      assert.equal((detail?.body as any).version, 1)
    } finally { reopened.close() }
  } finally { await f.close() }
})

test('text, image, PDF and Office imports retain downloadable originals and bounded extracted text', async t => {
  const f = await fixture()
  t.after(f.close)
  const textBytes = Buffer.from('Working notes\nOne explicit source.', 'utf8')
  const text = await request(f.library, 'POST', '/api/library/imports', { body: {
    attachment: { kind: 'text', name: 'notes.md', content: textBytes.toString('utf8') },
    category: 'research', tags: ['source'],
  } })
  const textItem = text?.body as any
  assert.equal(textItem.kind, 'file')
  assert.equal(textItem.contentText, textBytes.toString('utf8'))
  assert.deepEqual(textItem.source, { kind: 'file', filename: 'notes.md', mimeType: 'text/markdown; charset=utf-8' })
  const textDownload = await request(f.library, 'GET', `/api/library/items/${textItem.id}/download`)
  assert.equal(textDownload?.file?.filename, 'notes.md')
  assert.deepEqual(textDownload?.file?.data, textBytes)

  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const image = await request(f.library, 'POST', '/api/library/imports', { body: {
    attachment: { kind: 'image', name: 'diagram.png', mimeType: 'image/png', data: imageBytes.toString('base64') },
  } })
  const imageItem = image?.body as any
  assert.equal(imageItem.kind, 'file')
  assert.equal(imageItem.contentText, null)
  assert.deepEqual((await request(f.library, 'GET', `/api/library/items/${imageItem.id}/download`))?.file?.data, imageBytes)
  await assert.rejects(request(f.library, 'GET', `/api/library/items/${imageItem.id}/reference`), (error: unknown) => (error as any).status === 415)

  const pdfBytes = Buffer.from('%PDF-1.4\n(Extracted PDF) Tj\n%%EOF', 'latin1')
  const pdf = await request(f.library, 'POST', '/api/library/imports', { body: {
    attachment: { kind: 'document', name: 'brief.pdf', mimeType: 'application/pdf', data: pdfBytes.toString('base64') },
  } })
  const pdfItem = pdf?.body as any
  assert.equal(pdfItem.contentText, 'Extracted PDF')
  assert.deepEqual((await request(f.library, 'GET', `/api/library/items/${pdfItem.id}/download`))?.file?.data, pdfBytes)

  for (const format of ['docx', 'xlsx', 'pptx'] as const) {
    const office = exportOfficeDocument({ title: 'Memo', content: `Office ${format} extracted value`, format })
    const imported = await request(f.library, 'POST', '/api/library/imports', { body: {
      attachment: { kind: 'document', name: office.filename, mimeType: office.mimeType, data: office.data.toString('base64') },
    } })
    const officeItem = imported?.body as any
    assert.match(officeItem.contentText, new RegExp(`Office ${format} extracted value`))
    assert.deepEqual((await request(f.library, 'GET', `/api/library/items/${officeItem.id}/download`))?.file?.data, office.data)
    if (format === 'docx') {
      await assert.rejects(request(f.library, 'POST', '/api/library/imports', { body: {
        attachment: { kind: 'document', name: office.filename, mimeType: office.mimeType, data: office.data.toString('base64'), path: 'C:\\private.docx' },
      } }), (error: unknown) => (error as any).status === 400)
    }
  }
})

test('edits use optimistic versions while trash and restore preserve the original file', async t => {
  const f = await fixture()
  t.after(f.close)
  const original = Buffer.from('v1\n')
  const uploaded = await request(f.library, 'POST', '/api/library/imports', { body: {
    attachment: { kind: 'text', name: 'plan.txt', content: original.toString('utf8') },
  } })
  const item = uploaded?.body as any
  const updated = await request(f.library, 'PUT', `/api/library/items/${item.id}`, { body: {
    baseVersion: 1, title: 'Renamed plan', category: 'work', tags: ['current'],
  } })
  assert.equal((updated?.body as any).version, 2)
  await assert.rejects(request(f.library, 'PUT', `/api/library/items/${item.id}`, { body: {
    baseVersion: 1, title: 'Stale title',
  } }), (error: unknown) => (error as any).status === 409)
  const versions = await request(f.library, 'GET', `/api/library/items/${item.id}/versions`)
  assert.deepEqual((versions?.body as any[]).map(row => row.version), [2, 1])

  const trashed = await request(f.library, 'POST', `/api/library/items/${item.id}/trash`)
  assert.equal((trashed?.body as any).status, 'trashed')
  await assert.rejects(request(f.library, 'GET', `/api/library/items/${item.id}/download`), (error: unknown) => (error as any).status === 410)
  const restored = await request(f.library, 'POST', `/api/library/items/${item.id}/restore`)
  assert.equal((restored?.body as any).status, 'available')
  assert.deepEqual((await request(f.library, 'GET', `/api/library/items/${item.id}/download`))?.file?.data, original)
})

test('only explicit reference reads expose bounded text and never accept paths', async t => {
  const f = await fixture()
  t.after(f.close)
  const created = await request(f.library, 'POST', '/api/library/items', { body: {
    kind: 'result', title: 'Small result', content: 'User-selected content.',
  } })
  const item = created?.body as any
  assert.deepEqual((await request(f.library, 'GET', `/api/library/items/${item.id}/reference`))?.body, {
    name: 'Small result', content: 'User-selected content.',
  })
  const large = await request(f.library, 'POST', '/api/library/items', { body: {
    kind: 'note', title: 'Large note', content: 'x'.repeat(64 * 1024 + 1),
  } })
  await assert.rejects(request(f.library, 'GET', `/api/library/items/${(large?.body as any).id}/reference`), (error: unknown) => (error as any).status === 413)

  await assert.rejects(request(f.library, 'POST', '/api/library/imports', { body: {
    attachment: { kind: 'text', name: '..\\outside.txt', content: 'no path import' },
  } }), (error: unknown) => (error as any).status === 400)
  await assert.rejects(request(f.library, 'POST', '/api/library/imports', { body: {
    path: 'C:\\Users\\someone\\private.txt',
  } }), (error: unknown) => (error as any).status === 400)
  await assert.rejects(request(f.library, 'POST', '/api/library/items', { body: {
    kind: 'note', title: 'Too large', content: 'x'.repeat(512 * 1024 + 1),
  } }), (error: unknown) => (error as any).status === 413)
})
