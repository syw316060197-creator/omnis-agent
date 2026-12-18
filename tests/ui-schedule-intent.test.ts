import assert from 'node:assert/strict'
import test from 'node:test'
import { formatScheduleZone, parseScheduleIntent } from '../src/ui/schedule-intent.ts'
import { calendarInstant, nextCalendarOccurrence, scheduleDateTimeToIso } from '../src/shared/schedule-calendar.ts'

const now = new Date('2026-12-14T00:00:00.000Z')

test('parses Chinese weekly weekday and time into a calendar plan that continues until paused', () => {
  const result = parseScheduleIntent('每周一上午九点检查待处理工作流', now, 'Asia/Shanghai')

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.timing, {
    mode: 'repeat',
    startAt: '2026-12-14T01:00:00.000Z',
    calendar: { frequency: 'weekly', timeZone: 'Asia/Shanghai', localTime: '09:00', weekday: 1 },
    timeZone: 'Asia/Shanghai',
    maxRuns: null,
  })
  assert.equal(result.taskText, '检查待处理工作流')
  assert.equal(result.timeZone, 'Asia/Shanghai')
})

test('a spoken clock time leaves the full task verb and no time prefix in the reminder', () => {
  for (const [phrase, expected] of [['每天早上九点提醒我喝水', '提醒我喝水'], ['每周五上午九点分析本周数据', '分析本周数据'], ['每天早晨九点二十分分析报表', '分析报表'], ['每天晚上八点半分析订单', '分析订单']]) {
    const parsed = parseScheduleIntent(phrase!, now, 'Asia/Shanghai')
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.equal(parsed.taskText, expected)
  }
})

test('moves a passed daily local time to the next day and leaves no hidden catch-up time', () => {
  const result = parseScheduleIntent('每天 09:00 检查项目状态', new Date('2026-12-14T02:00:00.000Z'), 'Asia/Shanghai')

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.timing.startAt, '2026-12-15T01:00:00.000Z')
  assert.deepEqual(result.timing.calendar, { frequency: 'daily', timeZone: 'Asia/Shanghai', localTime: '09:00' })
})

test('rejects an unsupported or incomplete time phrase with a correction request', () => {
  const result = parseScheduleIntent('每个工作日上午处理报表', now, 'Asia/Shanghai')

  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.message, /时间|频率|明确/)
})

test('rejects a nonexistent local daylight-saving time instead of shifting it silently', () => {
  const result = parseScheduleIntent('2027-03-14 02:30 检查项目', now, 'America/New_York')

  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.message, /不存在|夏令时|时间/)
})

test('parses half-hour intervals and requests correction for conflicting recurrence cues', () => {
  const interval = parseScheduleIntent('每半小时检查项目状态', now, 'Asia/Shanghai')
  assert.equal(interval.ok, true)
  if (interval.ok) {
    assert.equal(interval.timing.intervalMinutes, 30)
    assert.equal(interval.timing.startAt, '2026-12-14T00:30:00.000Z')
    assert.equal(interval.taskText, '检查项目状态')
  }

  const ambiguous = parseScheduleIntent('每天每周一上午九点检查项目状态', now, 'Asia/Shanghai')
  assert.equal(ambiguous.ok, false)
  if (!ambiguous.ok) assert.match(ambiguous.message, /冲突|一种|明确/)
})

test('shows the offset that will apply at the next-run time', () => {
  assert.equal(formatScheduleZone('America/New_York', new Date('2027-07-01T13:00:00.000Z')), 'America/New_York（UTC-04:00）')
})

test('manual date entry respects the chosen timezone and rejects invalid calendar dates', () => {
  assert.equal(scheduleDateTimeToIso('2027-01-01T09:00', 'Asia/Shanghai'), '2027-01-01T01:00:00.000Z')
  assert.equal(scheduleDateTimeToIso('2027-02-30T09:00', 'Asia/Shanghai'), null)
  assert.equal(scheduleDateTimeToIso('2027-03-14T02:30', 'America/New_York'), null)
})

test('fall-back clock repeats execute once and the next daily date keeps the local clock', () => {
  assert.equal(calendarInstant({ year: 2027, month: 11, day: 7, hour: 1, minute: 30 }, 'America/New_York')?.toISOString(), '2027-11-07T05:30:00.000Z')
  assert.equal(nextCalendarOccurrence({ frequency: 'daily', timeZone: 'America/New_York', localTime: '01:30' }, '2027-11-07T05:30:00.000Z'), '2027-11-08T06:30:00.000Z')
})
