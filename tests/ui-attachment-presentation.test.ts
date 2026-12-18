import test from 'node:test'
import assert from 'node:assert/strict'
import { requestSummary } from '../src/ui/attachments.js'
import { parseAttachments } from '../src/server/attachments.js'

test('a task summary shows attachment names while the model receives full text', () => {
  const files = [{ name: 'notes.txt', content: 'a private sample' }]
  const submitted = parseAttachments('总结', files)
  assert.equal(requestSummary(submitted), '总结\n附件：notes.txt')
  assert.deepEqual(submitted.textAttachments, files)
  assert.match(submitted.prompt, /a private sample/)
})

test('typing an exact copy of the envelope never hides user text', () => {
  const { prompt } = parseAttachments('讨论这段协议', [{ name: 'notes.txt', content: 'example' }])
  assert.equal(requestSummary({prompt}), prompt)
  assert.equal(requestSummary(parseAttachments(prompt, [])), prompt)
})
