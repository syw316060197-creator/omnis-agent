import type { CreateSchedule, ScheduleCalendar, ScheduleMode } from '../shared/schedules.js'
import { calendarPartsAt as partsAt, calendarInstant as zonedInstant, calendarDateAfter as shiftDate } from '../shared/schedule-calendar.js'

export type ScheduleTiming = Pick<CreateSchedule, 'startAt' | 'mode' | 'maxRuns'> & { intervalMinutes?: number; calendar?: ScheduleCalendar; timeZone?: string }
export type ScheduleIntentResult =
  | { ok: true; timing: ScheduleTiming; taskText: string; timeZone: string }
  | { ok: false; message: string }

type Parts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number }
type MatchRange = { index: number; length: number }
const chineseDigits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

function numberValue(value: string): number {
  if (/^\d+$/.test(value)) return Number(value)
  if (value === '十') return 10
  const ten = value.indexOf('十')
  if (ten >= 0) {
    const tens = ten === 0 ? 1 : chineseDigits[value[ten - 1]!] ?? NaN
    const ones = ten === value.length - 1 ? 0 : chineseDigits[value[ten + 1]!] ?? NaN
    return tens * 10 + ones
  }
  return value.length === 1 ? chineseDigits[value] ?? NaN : NaN
}

function timeRange(text: string): { range: MatchRange; hour: number; minute: number } | null {
  const pattern = /(?:(早上|早晨|上午|中午|下午|晚上)\s*)?(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})(?:\s*(?::|：)\s*(\d{1,2})|\s*[点时]\s*(?:(半)|([零〇一二两三四五六七八九十\d]{1,3})(?:\s*分(?!析))?)?)/u.exec(text)
  if (!pattern || pattern.index === undefined) return null
  let hour = numberValue(pattern[2]!)
  const minuteText = pattern[3] ?? pattern[4] ?? pattern[5] ?? '0'
  const minute = minuteText === '半' ? 30 : numberValue(minuteText)
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null
  const period = pattern[1]
  if (period) {
    if (hour < 1 || hour > 12) return null
    if (['早上', '早晨', '上午'].includes(period) && hour === 12) hour = 0
    if ((period === '下午' || period === '晚上') && hour < 12) hour += 12
    if (period === '中午' && hour < 11) hour += 12
  }
  if (hour < 0 || hour > 23) return null
  return { range: { index: pattern.index, length: pattern[0].length }, hour, minute }
}

function dateRange(text: string, now: Parts, timeZone: string): { range: MatchRange; date: Pick<Parts, 'year' | 'month' | 'day'> } | null {
  const named = /(今天|明天|后天)/u.exec(text)
  if (named?.index !== undefined) {
    const offset = named[1] === '今天' ? 0 : named[1] === '明天' ? 1 : 2
    return { range: { index: named.index, length: named[0].length }, date: shiftDate(now, offset) }
  }
  const explicit = /(\d{4})\s*(?:年|[-/.])\s*(\d{1,2})\s*(?:月|[-/.])\s*(\d{1,2})\s*(?:日|号)?/u.exec(text)
  if (!explicit || explicit.index === undefined) return null
  const date = { year: Number(explicit[1]), month: Number(explicit[2]), day: Number(explicit[3]) }
  if (!zonedInstant({ ...date, hour: 12, minute: 0 }, timeZone)) return null
  return { range: { index: explicit.index, length: explicit[0].length }, date }
}

function removeRanges(text: string, ranges: MatchRange[]): string {
  const removed = new Set<number>()
  for (const range of ranges) for (let index = range.index; index < range.index + range.length; index++) removed.add(index)
  return text.split('').filter((_character, index) => !removed.has(index)).join('').replace(/[，,；;、\s]+/gu, ' ').replace(/^\s*[的于在]\s*/u, '').replace(/\s*([，,；;。])\s*/gu, '$1 ').trim()
}

function nextCandidate(base: Pick<Parts, 'year' | 'month' | 'day'>, hour: number, minute: number, intervalDays: number | null, now: Date, timeZone: string): Date | null {
  let offset = 0
  for (let attempt = 0; attempt < 3; attempt++) {
    const date = shiftDate(base, offset)
    const candidate = zonedInstant({ ...date, hour, minute }, timeZone)
    if (!candidate) return null
    if (candidate.getTime() > now.getTime()) return candidate
    if (intervalDays === null) return null
    offset += intervalDays
  }
  return null
}

/** Parse a small, explicit subset of Chinese schedule phrases without model calls. */
export function parseScheduleIntent(input: string, now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): ScheduleIntentResult {
  const text = input.trim()
  if (!text || text.length > 16000) return { ok: false, message: '请写明要执行的任务和明确的计划时间。' }
  if (!Number.isFinite(now.getTime())) return { ok: false, message: '当前时间不可用，请手动设置计划时间。' }
  let current: Parts
  try { current = partsAt(now, timeZone) } catch { return { ok: false, message: '无法识别当前时区，请手动设置计划时间。' } }

  const intervalMatch = /每\s*(?:隔\s*)?(\d{1,6}|[零〇一二两三四五六七八九十]{1,3}|半)\s*(分钟|分|小时|时|天|日)(?:钟)?/u.exec(text)
  const weekdayMatch = /每(?:周|星期)\s*([一二三四五六日天])?/u.exec(text)
  const dailyMatch = /每(?:天|日)/u.exec(text)
  const intervalMinutes = intervalMatch ? (intervalMatch[1] === '半' ? 0.5 : numberValue(intervalMatch[1]!)) * (/^分/u.test(intervalMatch[2]!) ? 1 : /^(?:小时|时)/u.test(intervalMatch[2]!) ? 60 : 1440) : null
  const repeat = intervalMatch || weekdayMatch || dailyMatch
  const parsedTime = timeRange(text)
  const date = dateRange(text, current, timeZone)
  const recurrenceCount = Number(Boolean(intervalMatch)) + Number(Boolean(weekdayMatch)) + Number(Boolean(dailyMatch))
  if (recurrenceCount > 1) return { ok: false, message: '发现冲突的执行频率，请只保留一种明确的重复时间。' }
  if (intervalMatch && (parsedTime || date)) return { ok: false, message: '固定间隔和指定钟点或日期不能同时解析，请保留一种，或手动设置开始时间。' }
  if (parsedTime && timeRange(text.slice(parsedTime.range.index + parsedTime.range.length))) return { ok: false, message: '发现多个时间，请只保留一个明确的开始钟点。' }
  if (date && dateRange(text.slice(date.range.index + date.range.length), current, timeZone)) return { ok: false, message: '发现多个日期，请只保留一个明确的开始日期。' }
  if (repeat && !parsedTime && !intervalMatch) return { ok: false, message: '请补充明确的本地执行时间，例如“每天 09:00”或“每周一上午九点”。' }
  if (!repeat && !parsedTime) return { ok: false, message: '未识别到明确计划时间。请使用“明天 09:00”或“每天 09:00”等受支持写法。' }
  if (!repeat && parsedTime && !date) return { ok: false, message: '单次计划需要明确日期，例如“明天 09:00”；未指定日期时不会猜测。' }
  if (intervalMinutes !== null && (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 525600)) return { ok: false, message: '重复间隔需在 1–525600 分钟之间。' }

  let startAt: Date | null = null
  let mode: ScheduleMode = repeat ? 'repeat' : 'once'
  if (intervalMatch) {
    startAt = new Date(now.getTime() + intervalMinutes! * 60000)
  } else if (parsedTime) {
    const scheduleDays = weekdayMatch ? 7 : dailyMatch ? 1 : null
    if (weekdayMatch?.[1]) {
      const day = weekdayMatch[1] === '日' || weekdayMatch[1] === '天' ? 0 : numberValue(weekdayMatch[1]!)
      if (date) {
        const actualDay = new Date(Date.UTC(date.date.year, date.date.month - 1, date.date.day)).getUTCDay()
        if (actualDay !== day) return { ok: false, message: '日期与指定星期不一致，请修正其中一项后再预览。' }
        startAt = nextCandidate(date.date, parsedTime.hour, parsedTime.minute, 7, now, timeZone)
      } else {
      const delta = (day - current.weekday + 7) % 7
      startAt = nextCandidate(shiftDate(current, delta), parsedTime.hour, parsedTime.minute, 7, now, timeZone)
      }
    } else if (scheduleDays !== null) {
      const base = date?.date ?? { year: current.year, month: current.month, day: current.day }
      startAt = nextCandidate(base, parsedTime.hour, parsedTime.minute, scheduleDays, now, timeZone)
    } else if (weekdayMatch) {
      const base = date?.date ?? { year: current.year, month: current.month, day: current.day }
      startAt = nextCandidate(base, parsedTime.hour, parsedTime.minute, 7, now, timeZone)
    } else if (date) {
      startAt = nextCandidate(date.date, parsedTime.hour, parsedTime.minute, null, now, timeZone)
    }
  }
  if (!startAt) return { ok: false, message: '这个本地时间不存在或已过去，请调整日期和时间后再预览。' }

  const ranges: MatchRange[] = []
  if (intervalMatch?.index !== undefined) ranges.push({ index: intervalMatch.index, length: intervalMatch[0].length })
  if (weekdayMatch?.index !== undefined) ranges.push({ index: weekdayMatch.index, length: weekdayMatch[0].length })
  if (dailyMatch?.index !== undefined) ranges.push({ index: dailyMatch.index, length: dailyMatch[0].length })
  if (parsedTime) ranges.push(parsedTime.range)
  if (date) ranges.push(date.range)
  const taskText = removeRanges(text, ranges)
  if (!taskText) return { ok: false, message: '请补充计划时间之外的任务内容，例如“每天 09:00 检查待处理问题”。' }
  const calendar: ScheduleCalendar | undefined = mode === 'repeat' && !intervalMatch && parsedTime
    ? { frequency: weekdayMatch ? 'weekly' : 'daily', timeZone, localTime: String(parsedTime.hour).padStart(2, '0') + ':' + String(parsedTime.minute).padStart(2, '0'), ...(weekdayMatch ? { weekday: weekdayMatch[1] ? ['日', '一', '二', '三', '四', '五', '六'].indexOf(weekdayMatch[1] === '天' ? '日' : weekdayMatch[1]) : partsAt(startAt, timeZone).weekday } : {}) }
    : undefined
  return { ok: true, timing: { mode, startAt: startAt.toISOString(), timeZone, ...(mode === 'repeat' ? { ...(calendar ? { calendar } : { intervalMinutes: intervalMinutes! }), maxRuns: null } : { maxRuns: 1 }) }, taskText, timeZone }
}

export function scheduleTaskKind(input: string): 'reminder' | 'analysis' { return /提醒|通知我|叫我/u.test(input) ? 'reminder' : 'analysis' }

export function formatScheduleTime(value: string, timeZone: string): string {
  try { return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full', timeStyle: 'short', timeZone }).format(new Date(value)) }
  catch { return '时间不可用' }
}

export function formatScheduleZone(timeZone: string, at = new Date()): string {
  try {
    const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }).formatToParts(at).find(part => part.type === 'timeZoneName')?.value ?? 'GMT'
    return `${timeZone}（${offset.replace('GMT', 'UTC')}）`
  } catch { return timeZone }
}
