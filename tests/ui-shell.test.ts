import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session, SessionActivityState, Workspace } from '../src/shared/types'
import { taskCenterEntries, workspaceSessionSections } from '../src/ui/shell'

const workspaces: Workspace[] = [
  { id: 'alpha', name: 'Alpha Studio', path: 'C:/work/alpha', isGit: true, createdAt: '2026-01-01T00:00:00.000Z' },
  { id: 'beta', name: '通用工作区', path: 'C:/data/general', isGit: false, createdAt: '2026-01-01T00:00:00.000Z' },
]

const sessions: Session[] = [
  { id: 'a1', workspaceId: 'alpha', title: 'Prepare release notes', engineId: 'codex', archived: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z' },
  { id: 'a2', workspaceId: 'alpha', title: 'Old draft', engineId: 'codex', archived: true, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
  { id: 'b1', workspaceId: 'beta', title: '旅行清单', engineId: 'openai', archived: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' },
]

test('workspace search spans every project and keeps each result under its workspace', () => {
  const sections = workspaceSessionSections(workspaces, sessions, 'release', false)
  assert.deepEqual(sections.map(section => [section.workspace.name, section.sessions.map(session => session.id)]), [
    ['Alpha Studio', ['a1']],
  ])

  const byWorkspace = workspaceSessionSections(workspaces, sessions, '通用工作区', false)
  assert.deepEqual(byWorkspace.map(section => [section.workspace.id, section.sessions.map(session => session.id)]), [
    ['beta', ['b1']],
  ])
})

test('workspace sections keep the selected archive scope and hide empty search groups', () => {
  const archived = workspaceSessionSections(workspaces, sessions, '', true)
  assert.deepEqual(archived.map(section => [section.workspace.id, section.sessions.map(session => session.id)]), [
    ['alpha', ['a2']],
  ])

  const noMatch = workspaceSessionSections(workspaces, sessions, 'missing', false)
  assert.deepEqual(noMatch, [])
})

test('task center lists only running, queued, and attention sessions in actionable order', () => {
  const states: Record<string, SessionActivityState> = {
    a1: 'attention',
    b1: 'running',
    done: 'queued',
  }
  const taskSessions = [
    ...sessions,
    { id: 'done', workspaceId: 'beta', title: 'Queued work', engineId: 'local', archived: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]
  const entries = taskCenterEntries(taskSessions, states)
  assert.deepEqual(entries.map(entry => [entry.session.id, entry.state]), [
    ['b1', 'running'],
    ['done', 'queued'],
    ['a1', 'attention'],
  ])
})
