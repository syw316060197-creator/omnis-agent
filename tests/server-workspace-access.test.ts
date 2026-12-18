import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceReservations, workspaceRootsOverlap } from '../src/server/workspace-access.js'

test('Windows workspace ownership is case and separator independent and respects ancestor boundaries', () => {
  const reservations = new WorkspaceReservations()
  assert.equal(reservations.reserve('writer', 'C:\\Project\\src\\..', 'exclusive'), true)
  assert.equal(reservations.canReserve('reader', 'c:/project/lib', 'shared'), false)
  assert.equal(reservations.canReserve('ancestor', 'C:\\', 'exclusive'), false)
  assert.equal(reservations.canReserve('sibling', 'C:/Project-other', 'exclusive'), true)
  assert.equal(reservations.canReserve('drive', 'D:/Project', 'exclusive'), true)
  reservations.release('writer')
  assert.equal(reservations.reserve('reader-a', 'C:/Project', 'shared'), true)
  assert.equal(reservations.reserve('reader-b', 'c:/PROJECT/subfolder', 'shared'), true)
  assert.equal(reservations.reserve('writer', 'C:/Project', 'exclusive'), false)
  reservations.release('reader-a')
  assert.equal(reservations.reserve('writer', 'C:/Project', 'exclusive'), false)
  reservations.release('reader-b')
  assert.equal(reservations.reserve('writer', 'C:/Project', 'exclusive'), true)
  assert.equal(workspaceRootsOverlap('\\\\host\\share\\Project', '//HOST/share/project/child'), true)
  assert.equal(workspaceRootsOverlap('\\\\host\\share\\Project', '//host/share2/project'), false)
})
