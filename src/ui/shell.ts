import type { Session, SessionActivityState, Workspace } from '../shared/types'

export interface WorkspaceSessionSection {
  workspace: Workspace
  sessions: Session[]
}

export interface TaskCenterEntry {
  session: Session
  state: SessionActivityState
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase()
}

/** Build the visible session groups for the project switcher and global search. */
export function workspaceSessionSections(
  workspaces: Workspace[],
  sessions: Session[],
  query = '',
  archived = false,
): WorkspaceSessionSection[] {
  const needle = normalize(query)
  return workspaces.flatMap(workspace => {
    const workspaceSessions = sessions
      .filter(session => session.workspaceId === workspace.id && session.archived === archived)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    const matched = !needle || normalize(workspace.name).includes(needle)
      ? workspaceSessions
      : workspaceSessions.filter(session => normalize(session.title).includes(needle))
    return matched.length ? [{ workspace, sessions: matched }] : []
  })
}

/** Select the sessions that need attention and order them by urgency. */
export function taskCenterEntries(
  sessions: Session[],
  states: Record<string, SessionActivityState | undefined>,
): TaskCenterEntry[] {
  const order: Record<SessionActivityState, number> = { running: 0, queued: 1, attention: 2 }
  return sessions
    .flatMap(session => {
      const state = states[session.id]
      return state ? [{ session, state }] : []
    })
    .sort((left, right) => order[left.state] - order[right.state]
      || right.session.updatedAt.localeCompare(left.session.updatedAt))
}
