// The live screen of `status --watch`. render() and renderTranscript() are pure; watch() owns the terminal.
// It only looks: no key changes any work.
import { setTimeout as sleep } from 'node:timers/promises'
import type { Step } from './types.ts'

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
  /** The worker's question or summary, when that is what the captain needs to read. */
  words: string | null
  /** What the worker has running right now besides itself. */
  helpers: { name: string; kind: string; note: string }[]
  /** Everything it said, did and got back, oldest first. */
  steps: Step[]
}

type Paint = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'cyan'
const CODES: Record<Paint, number> = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 }
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
const spin = (now: Date) => SPIN[Math.floor(now.getTime() / 250) % SPIN.length]!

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
/** Wraps at spaces where it can; keeps leading spaces, which matter in code. */
export function wrap(text: string, max: number): string[] {
  const out: string[] = []
  for (const source of text.split('\n')) {
    let line = ''
    let used = 0
    let space = 0 // where the line can be cut; 0 = nowhere yet
    for (const c of source) {
      const w = cells(c)
      if (used + w > max && line) {
        const rest = space && c !== ' ' ? line.slice(space) : ''
        out.push((space && c !== ' ' ? line.slice(0, space) : line).trimEnd())
        line = rest
        used = width(rest)
        space = 0
        if (c === ' ') continue
      }
      line += c
      used += w
      if (c === ' ' && line.trim()) space = line.length
    }
    out.push(line.trimEnd())
  }
  return out
}
const pad = (text: string, to: number) => text + ' '.repeat(Math.max(0, to - width(text)))

const painter = (color: boolean) => (text: string, ...how: Paint[]) => (color && text ? `\x1b[${how.map((h) => CODES[h]).join(';')}m${text}\x1b[0m` : text)

/** Line drawing for one window: a line is fitted before it is painted, so a cut never lands inside a colour code. */
function pen(columns: number, color: boolean) {
  const W = Math.max(20, columns - 2)
  const paint = painter(color)
  const line = (...parts: [string, ...Paint[]][]) => {
    let left = W
    return ` ${parts.map(([text, ...how]) => {
      const cut = fit(text, left)
      left -= width(cut)
      return how.length ? paint(cut, ...how) : cut
    }).join('')}`
  }
  const rule = (title: string, ...how: Paint[]) => line([title, 'bold', ...how], [` ${'─'.repeat(Math.max(0, W - width(title) - 1))}`, 'dim'])
  return { W, line, rule }
}

const LOOK: Record<Step['kind'], [string, Paint | null, Paint | null]> = {
  says: ['●', 'green', null], thinks: ['✻', 'yellow', 'dim'], does: ['▸', 'cyan', null], output: ['│', 'dim', 'dim'], error: ['│', 'red', 'red'],
}
const drawn = new WeakMap<Step, { key: string; lines: string[] }>()

/** One step as lines. Commands and outputs longer than `most` lines keep their start and end. */
function stepLines(step: Step, columns: number, color: boolean, most: number): string[] {
  const key = `${columns} ${color} ${most}`
  const known = drawn.get(step)
  if (known?.key === key) return known.lines
  const { W, line } = pen(columns, color)
  const [mark, hue, tone] = LOOK[step.kind]
  let text = wrap(step.text, W - 8)
  if (text.length > most && step.kind !== 'says' && step.kind !== 'thinks') {
    text = text.filter((t) => t)
    const start = Math.ceil(most / 2)
    const end = Math.floor(most / 2)
    if (text.length > most) text = [...text.slice(0, start), `… ${text.length - start - end} more lines`, ...text.slice(text.length - end)]
  }
  const boxed = step.kind === 'output' || step.kind === 'error'
  const clock = step.at && !boxed ? new Date(step.at).toTimeString().slice(0, 5) : ''
  const lines = text.map((t, i) => line([pad(i ? '' : clock, 6), 'dim'], [`${boxed || !i ? mark : ' '} `, ...(hue ? [hue] : [])], [t, ...(tone ? [tone] : [])]))
  drawn.set(step, { key, lines })
  return lines
}

/** Steps as lines, naming whoever is speaking when that changes. With `last`, only the end is worked out. */
function stepsAsLines(steps: Step[], columns: number, color: boolean, most: number, last = Infinity): string[] {
  const { line } = pen(columns, color)
  const parts: string[][] = []
  let count = 0
  for (let i = steps.length - 1; i >= 0 && count < last; i--) {
    const step = steps[i]!
    const lines = stepLines(step, columns, color, most)
    const turn = step.who !== (steps[i - 1]?.who ?? null) ? [line([step.who ? `helper: ${step.who}` : 'the worker again', 'bold', 'yellow'])] : []
    parts.push([...turn, ...lines])
    count += turn.length + lines.length
  }
  const all = parts.reverse().flat()
  return last === Infinity ? all : all.slice(Math.max(0, all.length - last))
}

/** The chosen task's whole transcript. `top` is the first line shown; null follows the newest. */
export function renderTranscript(view: View, columns: number, height: number, top: number | null, full: boolean, now = new Date(), color = true): { lines: string[]; top: number; max: number } {
  const { W, line, rule } = pen(columns, color)
  const row = view.rows.find((r) => r.id === view.selected)
  const all = stepsAsLines(view.steps, columns, color, full ? 400 : 8)
  const room = Math.max(1, height - 4)
  const max = Math.max(0, all.length - room)
  const from = top === null ? max : Math.max(0, Math.min(top, max))
  const where = from >= max ? (row?.group === 'active' ? 'newest, live' : 'the end') : `${Math.round((from / max) * 100)}%`
  const note = `  ${row?.note ?? ''}`
  const busy = view.helpers.length ? `  ${spin(now)} ${view.helpers.map((h) => (h.kind === 'thinking' ? 'thinking' : h.name)).join(', ')}` : ''
  const body = all.length ? all.slice(from, from + room) : [line(['Nothing yet.', 'dim'])]
  const lines = [
    line([fit(row?.title ?? '', Math.max(10, W - width(note) - Math.min(30, width(busy)))), 'bold', 'cyan'], [note, 'dim'], [busy, 'yellow']),
    rule(`TRANSCRIPT · ${where}`, 'dim'),
    ...body, ...Array(room - body.length).fill(''), '',
    line(['↑ ↓', 'bold'], [' scroll  ', 'dim'], ['PgUp PgDn', 'bold'], [' page  ', 'dim'], ['End', 'bold'], [' newest  ', 'dim'], ['o', 'bold'], [full ? ' less output  ' : ' full output  ', 'dim'], ['Esc', 'bold'], [' back', 'dim']),
  ]
  return { lines: lines.slice(0, height), top: from, max }
}

/** The whole screen: at most `height` lines, none wider than `columns`. */
export function render(view: View, columns: number, height: number, now = new Date(), color = true): string[] {
  const { W, line, rule } = pen(columns, color)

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
    : r.group === 'active' ? [spin(now), 'cyan'] : r.group === 'waiting' ? ['·', 'dim'] : ['✓', 'green']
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
  const foot = ['', line(['↑ ↓', 'bold'], [' choose   ', 'dim'], ['Enter', 'bold'], [' everything it said and did   ', 'dim'], ['q', 'bold'], [' close (the work goes on)', 'dim'])]
  // A short window keeps the chosen row in view; the details get what is left.
  const body = Math.max(1, height - head.length - foot.length)
  const details = (room: number): string[] => {
    if (!chosen || room < 4) return []
    const about = [line([`${chosen.project} · ${chosen.model} · ${chosen.id}`, 'dim'])]
    if (view.hint) about.push(line([view.hint, 'yellow']))
    if (view.words) about.push(...wrap(view.words, W - 2).map((l) => line(['│ ', 'yellow'], [l])))
    for (const h of view.helpers) about.push(line([`${spin(now)} `, 'yellow'], [`${h.kind}: `, 'yellow'], [h.name], [`  ${h.note}`, 'dim']))
    const left = room - 3 - about.length
    const steps = left > 0 ? stepsAsLines(view.steps, columns, color, 4, left) : []
    return ['', rule(fit(chosen.title, W - 4)), ...about.slice(0, room - 2), ...(steps.length ? ['', ...steps] : [])]
  }
  const listMax = Math.max(1, Math.min(list.length, body - details(Math.floor(body / 2)).length))
  const from = Math.max(0, Math.min(at - Math.floor(listMax / 2), list.length - listMax))
  const seen = list.slice(from, from + listMax)
  while (seen.length > 1 && !tasks.has(seen.at(-1)!)) seen.pop() // no heading without a task under it
  const out = [...head, ...seen, ...details(body - listMax)]
  return [...out, ...foot].slice(0, height)
}

/** Draws until q, Esc or Ctrl+C. `look` reads the state; its argument is the row the captain chose, or null. */
export async function watch(look: (chosen: string | null) => Promise<View>, { stdin, stdout }: Pick<NodeJS.Process, 'stdin' | 'stdout'> = process): Promise<void> {
  const stop = new AbortController()
  let chosen: string | null = null
  let view = await look(null)
  let stale = false
  let open = false
  let full = false
  let top: number | null = null
  let shown = { top: 0, max: 0 }
  const draw = () => {
    const color = !process.env.NO_COLOR
    let lines
    if (open) ({ lines, ...shown } = renderTranscript(view, stdout.columns, stdout.rows, top, full, new Date(), color))
    else lines = render(view, stdout.columns, stdout.rows, new Date(), color)
    stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\r\n')}\x1b[J`)
  }
  const key = (data: string) => {
    if (data === 'q' || data === 'Q' || data === '\x03' || (data === '\x1b' && !open)) return stop.abort()
    const step = data === '\x1b[A' || data === 'k' ? -1 : data === '\x1b[B' || data === 'j' ? 1 : 0
    if (open) {
      const page = Math.max(1, stdout.rows - 6)
      const to = step ? shown.top + step : data === '\x1b[5~' ? shown.top - page : data === '\x1b[6~' || data === ' ' ? shown.top + page
        : data === '\x1b[H' || data === '\x1b[1~' ? 0 : data === '\x1b[F' || data === '\x1b[4~' ? shown.max : null
      if (data === '\x1b' || data === '\x1b[D') open = false
      else if (data === 'o') [full, top] = [!full, null]
      else if (to === null) return
      else top = to >= shown.max ? null : Math.max(0, to)
      return draw()
    }
    if (data === '\r' || data === '\x1b[C') {
      // chosen too, so the transcript stays put when another task moves to the top of the list
      if (view.selected) [open, top, chosen] = [true, null, view.selected]
      return draw()
    }
    if (!step || !view.rows.length) return
    const next = view.rows.findIndex((r) => r.id === view.selected) + step
    chosen = view.rows[Math.max(0, Math.min(view.rows.length - 1, next))]!.id
    view = { ...view, selected: chosen, hint: null, words: null, helpers: [], steps: [] }
    stale = true
    draw()
  }
  // The mouse wheel arrives as several arrow keys at once.
  const keys = (data: string) => void data.match(/\x1b\[[\d;]*[A-Za-z~]|[^]/g)?.forEach(key)
  const end = () => stop.abort()
  // Alternate screen, no cursor, no line wrap: whatever was in the terminal comes back afterwards.
  const restore = () => void stdout.write('\x1b[?7h\x1b[?25h\x1b[?1049l')
  process.once('exit', restore)
  process.once('SIGINT', end).once('SIGTERM', end).once('SIGHUP', end)
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l')
  stdin.setRawMode(true).setEncoding('utf8').on('data', keys).resume()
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
    stdin.off('data', keys).setRawMode(false).pause()
    process.off('SIGINT', end).off('SIGTERM', end).off('SIGHUP', end).off('exit', restore)
    restore()
  }
}
