import { summarizeWork } from '../../contracts/work-records.ts';

const clarify = { matches: [], clarification: '请确认单个工作日期（YYYY-MM-DD）和有效时区，例如 Asia/Shanghai。' };

function shift(date, days) {
  const value = new Date(date);
  if (!Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date) return;
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function workDate(query, asOf, timeZone = 'Asia/Shanghai') {
  const dates = [...query.matchAll(/今天|昨天|(?<!\d)(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?!\d)日?/gu)];
  if (!dates.length) return /\d{1,2}月\d{1,2}日/u.test(query) ? clarify : { query, includes: () => true };
  if (dates.length !== 1) return clarify;
  let format;
  try { format = new Intl.DateTimeFormat('sv-SE', { timeZone }); }
  catch { return clarify; }
  const [token, year, month, day] = dates[0];
  const today = Date.parse(asOf);
  if (!year && !Number.isFinite(today)) return clarify;
  const start = year ? [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-')
    : shift(format.format(today), token === '昨天' ? -1 : 0);
  const endExclusive = shift(start, 1);
  if (!endExclusive) return clarify;
  // 按本地日历比较，夏令时切换日不一定有 24 小时。
  const matches = stamp => format.format(Date.parse(stamp)) === start;
  return { query: query.replace(token, ' '), dateRange: { timeZone, start, endExclusive },
    includes(task) {
      if (!task.records?.length) return matches(task.updatedAt);
      const { records, closed } = summarizeWork(task);
      return [...records, ...closed].some(record => matches(record.createdAt));
    } };
}
