import type { ScheduleCalendar } from './schedules.js'

export interface CalendarParts { year: number; month: number; day: number; hour: number; minute: number; weekday: number }
const formatters = new Map<string, Intl.DateTimeFormat>()

export function calendarPartsAt(instant: Date, timeZone: string): CalendarParts {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23' })
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value!)
    formatters.set(timeZone, formatter)
  }
  const values = formatter.formatToParts(instant)
  const part = (name: string) => values.find(value => value.type === name)?.value ?? ''
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return { year: Number(part('year')), month: Number(part('month')), day: Number(part('day')), hour: Number(part('hour')), minute: Number(part('minute')), weekday: weekdays[part('weekday')] ?? 0 }
}

export function calendarDateAfter(parts: Pick<CalendarParts, 'year' | 'month' | 'day'>, days: number) {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

/** Missing DST times return null; repeated times choose the first occurrence. */
export function calendarInstant(parts: Pick<CalendarParts, 'year' | 'month' | 'day' | 'hour' | 'minute'>, timeZone: string): Date | null {
  const requested = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  if (!Number.isFinite(requested)) return null
  const offsets = new Set<number>()
  try {
    for (const hours of [-36, -12, 0, 12, 36]) {
      const sampled = requested + hours * 3600000, local = calendarPartsAt(new Date(sampled), timeZone)
      offsets.add(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - sampled)
    }
    const candidates = [...offsets].map(offset => requested - offset).sort((a, b) => a - b)
    for (const candidate of candidates) {
      const actual = calendarPartsAt(new Date(candidate), timeZone)
      if (actual.year === parts.year && actual.month === parts.month && actual.day === parts.day && actual.hour === parts.hour && actual.minute === parts.minute) return new Date(candidate)
    }
  } catch { return null }
  return null
}

export function localScheduleDateTime(iso: string, timeZone: string): string {
  try {
    const parts = calendarPartsAt(new Date(iso), timeZone)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
  } catch { return '' }
}

export function scheduleDateTimeToIso(value: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  return calendarInstant({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]), minute: Number(match[5]) }, timeZone)?.toISOString() ?? null
}

/** Return the next calendar occurrence strictly after an instant. */
export function nextCalendarOccurrence(calendar: ScheduleCalendar, after: string | number): string | null {
  const afterMs = typeof after === 'string' ? Date.parse(after) : after
  if (!Number.isFinite(afterMs)) return null
  const current = calendarPartsAt(new Date(afterMs), calendar.timeZone)
  const [hour, minute] = calendar.localTime.split(':').map(Number)
  for (let days = 0; days < 16; days++) {
    const date = calendarDateAfter(current, days)
    if (calendar.frequency === 'weekly' && new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() !== calendar.weekday) continue
    const candidate = calendarInstant({ ...date, hour: hour!, minute: minute! }, calendar.timeZone)
    if (candidate && candidate.getTime() > afterMs) return candidate.toISOString()
  }
  return null
}
