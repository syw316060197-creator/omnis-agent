import test from 'node:test'
import assert from 'node:assert/strict'
import { attachmentBytes, readAttachments, ATTACHMENT_ACCEPT, ATTACHMENT_LIMITS } from '../src/ui/attachments.js'
import type { Attachment } from '../src/shared/attachments.js'

function file(name: string, content: string | Uint8Array, type = '') {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  return { name, type, size: bytes.length, async arrayBuffer() { return bytes.slice().buffer } }
}

test('mixed attachment reader returns new files and preserves exact UTF-8 text', async () => {
  const text = await readAttachments([file('notes.md', '  中文 \n', 'text/markdown')], [{ name: 'old.txt', content: 'retained' }])
  assert.deepEqual(text, [{ kind: 'text', name: 'notes.md', content: '  中文 \n' }])
  assert.equal(attachmentBytes(text), new TextEncoder().encode('  中文 \n').length)
  const image = await readAttachments([file('capture.png', new Uint8Array([137, 80, 78]), 'image/png')])
  assert.deepEqual(image, [{ kind: 'image', name: 'capture.png', mimeType: 'image/png', data: 'iVBO' }])
  const office = await readAttachments([file('report.docx', 'PK', '')])
  assert.deepEqual(office, [{ kind: 'document', name: 'report.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: 'UEs=' }])
})

test('mixed attachment reader enforces file, text, binary and total count bounds', async () => {
  assert.equal(ATTACHMENT_LIMITS.binaryFileBytes, 384 * 1024)
  assert.match(ATTACHMENT_ACCEPT, /\.pdf/)
  assert.match(ATTACHMENT_ACCEPT, /image\/png/)
  await assert.rejects(readAttachments([file('photo.svg', '<svg/>', 'image/svg+xml')]), /格式|支持|文本/)
  await assert.rejects(readAttachments([file('text.txt', new Uint8Array([0xc3, 0x28]), 'text/plain')]), /UTF-8/)
  await assert.rejects(readAttachments([file('../notes.md', 'text')]), /文件名/)
  await assert.rejects(readAttachments([file('photo.png', new Uint8Array(384 * 1024 + 1), 'image/png')]), /384/)
  await assert.rejects(readAttachments([file('a.png', new Uint8Array(300 * 1024), 'image/png'), file('b.png', new Uint8Array(300 * 1024), 'image/png')]), /512/)
  await assert.rejects(readAttachments([file('new.txt', 'x')], Array.from({ length: 4 }, () => ({ name: 'old.txt', content: 'x' }))), /4/)
})

test('mixed attachment reader rejects mismatched declared MIME and incomplete binary reads', async () => {
  await assert.rejects(readAttachments([file('photo.png', 'bytes', 'image/jpeg')]), /格式|类型|扩展名/)
  await assert.rejects(readAttachments([file('photo.png', 'bytes', 'application/x-msdownload')]), /格式|类型|支持/)
  const incomplete = { ...file('photo.png', 'bytes', 'image/png'), size: 1 }
  await assert.rejects(readAttachments([incomplete]), /完整/)
})

test('removal during attachment reading releases the retained byte budget and does not re-add old files', async () => {
  const existing: Attachment[] = [{ name: 'old.txt', content: 'x'.repeat(64 * 1024) }, { name: 'also-old.txt', content: 'y'.repeat(64 * 1024) }]
  let finish!: (value: ArrayBuffer) => void
  const incoming = { ...file('new.txt', 'z'.repeat(64 * 1024), 'text/plain'), arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { finish = resolve }) }
  const pending = readAttachments([incoming], existing)
  existing.splice(0, existing.length)
  finish(new TextEncoder().encode('z'.repeat(64 * 1024)).buffer)
  const result = await pending
  assert.equal(result.length, 1)
  assert.equal(result[0]?.name, 'new.txt')
})
