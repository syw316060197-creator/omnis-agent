import type { Message, SessionDetail, SessionHistoryPage, Turn } from '../shared/types'

function uniqueMessages(first: Message[], second: Message[]): Message[] {
  return [...new Map([...first, ...second].map(message => [message.id, message])).values()]
}
function mergeTurns(previous: Turn[], current: Turn[], messages: Message[]): Turn[] {
  const ids = new Set(current.map(turn => turn.id))
  const visible = new Set(messages.map(message => message.turnId))
  // Every server snapshot includes live controls. A missing old live turn is no
  // longer actionable; do not retain a stale cancel button after it completes.
  const retained = previous.filter(turn => visible.has(turn.id) && (!['running', 'queued'].includes(turn.status) || ids.has(turn.id)))
  return [...new Map([...retained, ...current].map(turn => [turn.id, turn])).values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function appendHistory(current: SessionDetail, incoming: SessionHistoryPage, direction: 'older' | 'newer'): SessionDetail {
  const history = current.history
  if (!history) return { ...current, messages: incoming.messages, turns: incoming.turns, history: incoming.page }
  const messages = direction === 'older' ? uniqueMessages(incoming.messages, current.messages) : uniqueMessages(current.messages, incoming.messages)
  return { ...current, messages, turns: mergeTurns(current.turns, incoming.turns, messages), history: {
    oldestId: messages[0]?.id ?? null, newestId: messages.at(-1)?.id ?? null,
    hasOlder: direction === 'older' ? incoming.page.hasOlder : history.hasOlder,
    hasNewer: direction === 'newer' ? incoming.page.hasNewer : history.hasNewer,
  } }
}

export function refreshHistory(current: SessionDetail | null, latest: SessionDetail): SessionDetail {
  if (!current?.history || !latest.history || current.session.id !== latest.session.id || !current.messages.length) return latest
  const latestById = new Map(latest.messages.map(message => [message.id, message]))
  const firstShared = current.messages.findIndex(message => latestById.has(message.id))
  const overlaps = firstShared >= 0
  const followsLatest = !current.history.hasNewer && overlaps
  const messages = followsLatest ? uniqueMessages(current.messages.slice(0, firstShared), latest.messages) : current.messages.map(message => latestById.get(message.id) ?? message)
  return { ...latest, messages, turns: mergeTurns(current.turns, latest.turns, messages), history: {
    oldestId: messages[0]?.id ?? null, newestId: messages.at(-1)?.id ?? null,
    hasOlder: followsLatest && firstShared === 0 ? latest.history.hasOlder : current.history.hasOlder,
    hasNewer: followsLatest ? latest.history.hasNewer : messages.at(-1)?.id !== latest.history.newestId || latest.history.hasNewer,
  } }
}

export function refreshControls(current: SessionDetail, latest: SessionDetail): SessionDetail {
  return { ...current, session: latest.session, turns: mergeTurns(current.turns, latest.turns, current.messages) }
}
