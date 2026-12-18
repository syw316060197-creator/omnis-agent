import type { GoalNotice } from '../shared/goal-desk'
import type { TaskCenterEntry } from './shell'

export interface TaskOverviewRow {
  kind: 'goal' | 'session'
  id: string
  title: string
  detail: string
  targetId: string
  urgency: number
}

const goalLabels: Record<GoalNotice['status'], string> = { paused: '待确认', interrupted: '已中断', failed: '需处理', completed: '已完成' }
const sessionLabels: Record<TaskCenterEntry['state'], string> = { running: '执行中', queued: '排队中', attention: '需处理' }
const urgency: Record<GoalNotice['status'] | TaskCenterEntry['state'], number> = {
  paused: 0, interrupted: 0, failed: 0, running: 1, queued: 1, attention: 2, completed: 3,
}

/** Build a single actionable list from persisted goal notices and current session activity. */
export function taskOverviewRows(entries: TaskCenterEntry[], notices: GoalNotice[], workspaceNames: ReadonlyMap<string, string>): TaskOverviewRow[] {
  const goals: TaskOverviewRow[] = notices.map(item => ({
    kind: 'goal', id: item.id, title: item.title,
    detail: `${workspaceNames.get(item.workspaceId) ?? '工作区'} · ${goalLabels[item.status]}`,
    targetId: item.id, urgency: urgency[item.status],
  }))
  const sessions: TaskOverviewRow[] = entries.map(item => ({
    kind: 'session', id: item.session.id, title: item.session.title,
    detail: `${workspaceNames.get(item.session.workspaceId) ?? '工作区'} · ${sessionLabels[item.state]}`,
    targetId: item.session.id, urgency: urgency[item.state],
  }))
  return [...goals, ...sessions].sort((left, right) => left.urgency - right.urgency)
}
