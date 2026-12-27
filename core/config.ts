export type Kind = 'five_hour' | 'seven_day'
export type Config = ReturnType<typeof config>

export function config(o: Record<string, unknown>) {
  // A value that is missing, not a number, or out of range falls back to the default.
  const notes: string[] = []
  const num = (k: string, d: number, min = 0, max = 100) => {
    const raw = typeof o[k] === 'string' ? (o[k] as string).trim() : o[k]
    const unset = raw === undefined || raw === null || raw === ''
    const v = unset ? NaN : Number(raw)
    if (Number.isFinite(v) && v >= min && v <= max) return v
    if (!unset) notes.push(`${k} "${String(raw)}" is out of range; using ${d}.`)
    return d
  }
  const warn = { five_hour: num('warn_at_percent_left', 7), seven_day: num('weekly_warn_at_percent_left', 3) }
  const pause = { five_hour: num('pause_at_percent_left', 4), seven_day: num('weekly_pause_at_percent_left', 2) }
  for (const [k, w, p] of [['', warn.five_hour, pause.five_hour], ['weekly_', warn.seven_day, pause.seven_day]] as const)
    if (w <= p) notes.push(`${k}warn_at_percent_left ${w} is not above ${k}pause_at_percent_left ${p}, so there is no separate warning.`)
  return {
    warn, pause, notes,
    gateCalls: num('gate_after_tool_calls', 5, 0, 1000),
    gatePoints: num('gate_after_points', 3, 1),
    // Relative to the project root, plain characters only, not .git or .claude; anything else falls back (facts.sh applies the same rule).
    dir: ((d: string) => (d && d !== '.' && !d.startsWith('/') && !d.includes('..') && /^[A-Za-z0-9._/-]+$/.test(d) && !/^\.(?:git|claude)(?:\/|$)/i.test(d) ? d : '.handoffs'))(String(o.handoff_dir ?? '').trim().replace(/^\.\//, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/')),
    words: num('handoff_word_budget', 600, 100, 10000),
    // Context-size handoff: off (0) unless set. Repeats every ctxStep points (0 = once) until a handoff passes.
    ctxAt: num('context_handoff_at_percent', 0, 0, 99),
    ctxStep: num('context_renudge_points', 5, 0, 100),
  }
}
