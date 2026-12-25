// The live screen of `status --watch`. render() is pure; watch() owns the terminal. It only looks: no key changes any work.
import { setTimeout as sleep } from 'node:timers/promises'

export interface Row {
  id: string
  title: string
  project: string
  model: string
  group: 'needs' | 'active' | 'waiting' | 'done'
  /** What it is doing, waiting for, or how it ended. */
  note: string
  bad?: boolean
}
export interface View {
  running: boolean
  paused: string | null
  usage: { name: string; used: number; resets: string | null; stop: number }[]
  freeMB: number
  lowMemory: boolean
  workers: number
  maxWorkers: number
  cost: string
  rows: Row[]
  /** The row whose details are shown. */
  selected: string | null
  /** What the captain can do about the selected row. */
  hint: string | null
  /** The worker's own words, oldest first. */
  activity: string[]
}

type Paint = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'cyan'
const CODES: Record<Paint, number> = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 }
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}|[\u{20000}-\u{3fffd}]/u
const cells = (c: string) => (/[\p{M}\u200d]/u.test(c) ? 0 : WIDE.test(c) ? 2 : 1)
export const width = (text: string) => [...text].reduce((n, c) => n + cells(c), 0)

/** Exactly `max` columns or fewer; a cut is marked. */
export function fit(text: string, max: number): string {
  if (width(text) <= max) return text
  let out = ''
  let used = 1
  for (const c of text) {
    if ((used += cells(c)) > max) break
    out += c
  }
  return max > 0 ? `${out}…` : ''
}
const pad = (text: string, to: number) => text + ' '.repeat(Math.max(0, to - width(text)))

/** The whole screen: at most `height` lines, none wider than `columns`. */
export function render(view: View, columns: number, height: number, now = new Date(), color = true): string[] {
  const W = Math.max(20, Math.min(columns, 120) - 2)
  const paint = (text: string, ...how: Paint[]) => (color && text ? `\x1b[${how.map((h) => CODES[h]).join(';')}m${text}\x1b[0m` : text)
  /** Fits plain pieces into one line before painting them, so a cut never lands inside a colour code. */
  const line = (...parts: [string, ...Paint[]][]) => {
    let left = W
    return ` ${parts.map(([text, ...how]) => {
      const cut = fit(text, left)
      left -= width(cut)
      return how.length ? paint(cut, ...how) : cut
    }).join('')}`
  }
  const rule = (title: string, ...how: Paint[]) => line([title, 'bold', ...how], [` ${'─'.repeat(Math.max(0, W - width(title) - 1))}`, 'dim'])

  const state: [string, Paint] = view.paused ? ['‖ paused', 'yellow'] : view.running ? ['● running', 'green'] : ['○ idle', 'dim']
  const clock = now.toTimeString().slice(0, 8)
  const head = [line(['windlass', 'bold', 'cyan'], [' '.repeat(Math.max(2, W - 8 - state[0].length - 2 - clock.length))], [state[0], state[1]], [`  ${clock}`, 'dim']), '']
  if (view.paused) head.push(line([view.paused, 'yellow']))
  const label = Math.max(0, ...view.usage.map((u) => width(u.name)))
  for (const u of view.usage) {
    const size = Math.max(6, Math.min(24, W - label - 34))
    const full = Math.round(Math.min(1, Math.max(0, u.used)) * size)
    const over = u.used >= u.stop
    head.push(line([`${pad(u.name, label)}  `], ['█'.repeat(full), over ? 'red' : u.used >= u.stop * 0.8 ? 'yellow' : 'green'], ['░'.repeat(size - full), 'dim'],
      [` ${String(Math.round(u.used * 100)).padStart(3)}%`, 'bold'], [over ? '  no new work starts' : '', 'red'], [u.resets ? `  resets ${u.resets}` : '', 'dim']))
  }
  head.push(line(['Workers ', 'dim'], [`${view.workers} of ${view.maxWorkers}`], ['   Memory ', 'dim'], [`${(view.freeMB / 1024).toFixed(1)} GB free`, ...(view.lowMemory ? ['yellow' as const] : [])], ['   Cost ', 'dim'], [view.cost]), '')

  const icon = (r: Row): [string, Paint] => r.bad ? ['✗', 'red'] : r.group === 'needs' ? ['!', 'yellow']
    : r.group === 'active' ? [SPIN[Math.floor(now.getTime() / 250) % SPIN.length]!, 'cyan'] : r.group === 'waiting' ? ['·', 'dim'] : ['✓', 'green']
  const list: string[] = []
  const tasks = new Set<string>()
  let at = 0
  for (const [group, title, tone] of [['needs', 'NEEDS YOU', 'yellow'], ['active', 'WORKING', 'cyan'], ['waiting', 'WAITING', 'dim'], ['done', 'FINISHED', 'dim']] as const) {
    const rows = view.rows.filter((r) => r.group === group)
    if (!rows.length) continue
    if (list.length) list.push('')
    list.push(rule(title, tone))
    for (const r of rows) {
      const chosen = r.id === view.selected
      if (chosen) at = list.length
      const [mark, hue] = icon(r)
      const note = fit(r.note, Math.floor(W / 2))
      const room = W - 4 - width(note) - 2
      list.push(line([chosen ? '› ' : '  ', 'cyan'], [`${mark} `, hue], [`${pad(fit(r.title, room), room)}  `, ...(chosen ? ['bold' as const] : group === 'done' ? ['dim' as const] : [])],
        [note, r.bad ? 'red' : group === 'needs' ? 'yellow' : 'dim']))
      tasks.add(list.at(-1)!)
    }
  }
  if (!list.length) list.push(line(['No work yet. Tell your first mate what you want done.', 'dim']))

  const chosen = view.rows.find((r) => r.id === view.selected)
  const foot = ['', line(['↑ ↓', 'bold'], [' choose   ', 'dim'], ['q', 'bold'], [' close (the work goes on)', 'dim'])]
  // A short window keeps the chosen row in view; the details get what is left.
  const body = Math.max(1, height - head.length - foot.length)
  const listMax = Math.max(1, Math.min(list.length, chosen && body >= 12 ? body - 6 : body))
  const from = Math.max(0, Math.min(at - Math.floor(listMax / 2), list.length - listMax))
  const seen = list.slice(from, from + listMax)
  while (seen.length > 1 && !tasks.has(seen.at(-1)!)) seen.pop() // no heading without a task under it
  const out = [...head, ...seen]
  const room = body - listMax
  if (chosen && room >= 4) {
    const about = [line([`${chosen.project} · ${chosen.model} · ${chosen.id}`, 'dim'])]
    if (view.hint) about.push(line([view.hint, 'yellow']))
    const lines = view.activity.slice(-Math.max(0, Math.min(14, room - 2 - about.length)) || Infinity)
    out.push('', rule(fit(chosen.title, W - 4)), ...about)
    if (room - 2 - about.length > 0) out.push(...lines.map((l, i) => line(['│ ', 'dim'], [l, ...(i === lines.length - 1 && chosen.group === 'active' ? [] : ['dim' as const])])))
  }
  return [...out, ...foot].slice(0, height)
}

/** Draws until q, Esc or Ctrl+C. `look` reads the state; its argument is the row the captain chose, or null. */
export async function watch(look: (chosen: string | null) => Promise<View>, { stdin, stdout }: Pick<NodeJS.Process, 'stdin' | 'stdout'> = process): Promise<void> {
  const stop = new AbortController()
  let chosen: string | null = null
  let view = await look(null)
  let stale = false
  const draw = () => {
    const lines = render(view, stdout.columns, stdout.rows, new Date(), !process.env.NO_COLOR)
    stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\r\n')}\x1b[J`)
  }
  const key = (data: string) => {
    if (data === 'q' || data === 'Q' || data === '\x1b' || data === '\x03') return stop.abort()
    const step = data === '\x1b[A' || data === 'k' ? -1 : data === '\x1b[B' || data === 'j' ? 1 : 0
    if (!step || !view.rows.length) return
    const next = view.rows.findIndex((r) => r.id === view.selected) + step
    chosen = view.rows[Math.max(0, Math.min(view.rows.length - 1, next))]!.id
    view = { ...view, selected: chosen, hint: null, activity: [] }
    stale = true
    draw()
  }
  const end = () => stop.abort()
  // Alternate screen, no cursor, no line wrap: whatever was in the terminal comes back afterwards.
  const restore = () => void stdout.write('\x1b[?7h\x1b[?25h\x1b[?1049l')
  process.once('exit', restore)
  process.once('SIGINT', end).once('SIGTERM', end).once('SIGHUP', end)
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l')
  stdin.setRawMode(true).setEncoding('utf8').on('data', key).resume()
  stdout.on('resize', draw)
  try {
    for (let tick = 0; !stop.signal.aborted; tick++) {
      if (stale || tick % 8 === 0) {
        stale = false
        const fresh = await look(chosen)
        if (!stale) view = fresh // a key pressed while looking wins
      }
      draw()
      await sleep(250, undefined, { signal: stop.signal }).catch(() => {})
    }
  } finally {
    stdout.off('resize', draw)
    stdin.off('data', key).setRawMode(false).pause()
    process.off('SIGINT', end).off('SIGTERM', end).off('SIGHUP', end).off('exit', restore)
    restore()
  }
}
