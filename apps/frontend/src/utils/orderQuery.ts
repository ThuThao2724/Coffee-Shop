// Staff screens load the open orders plus today's (`openOrSince`), not a branch's whole history:
// that list is ~10k orders and took about two seconds per refresh.

/** Start of today in the browser's time zone (the shop's), as an ISO timestamp. */
export function startOfTodayIso(now: Date = new Date()): string {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return start.toISOString()
}

/** Today's date in the browser's time zone, in the YYYY-MM-DD form of an <input type="date">. */
export function todayDateInput(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/**
 * First or last millisecond of a YYYY-MM-DD day in the browser's time zone, as an ISO timestamp.
 * Appending a `Z` instead would cut the day at UTC midnight, 07:00 in Vietnam.
 */
export function localDayBoundaryIso(day: string, edge: 'start' | 'end'): string {
  const time = edge === 'start' ? 'T00:00:00.000' : 'T23:59:59.999'
  return new Date(`${day}${time}`).toISOString()
}
