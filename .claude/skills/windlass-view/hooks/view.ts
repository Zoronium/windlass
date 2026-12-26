// The pane's logic, with nothing from Claude Code or Node so the tests can run it.
// The feed's shapes, written out so the mod reads on its own. test/feed.test.ts feeds it the real thing.
export interface Step { kind: 'says' | 'thinks' | 'does' | 'output' | 'error'; text: string; who: string | null }
export interface Row {
  id: string
  title: string
  project: string
  model: string
  group: 'needs' | 'active' | 'waiting' | 'done'
  note: string
  bad?: boolean
  latest?: string | null
}
export interface Board { paused: string | null; rows: Row[] }
export interface Detail { id: string; run: number | null; steps: Step[]; dropped: number; cut?: boolean; words: string | null; hint: string | null }
export interface Data { board: Board | null; detail: Detail | null }

const KEPT = 1000

/** Takes in one line of `windlass feed`. Anything else is ignored. */
export function take(data: Data, line: string): boolean {
  let msg: any
  try {
    msg = JSON.parse(line)
  } catch {
    return false
  }
  if (msg?.v !== 1) return false
  if (msg.type === 'state') data.board = msg
  else if (msg.type === 'steps') {
    const old = !msg.reset && data.detail?.id === msg.id ? data.detail : null
    const steps = [...(old?.steps ?? []), ...msg.steps]
    const over = Math.max(0, steps.length - KEPT)
    data.detail = { id: msg.id, run: msg.run, steps: steps.slice(over), dropped: (old?.dropped ?? 0) + over, cut: msg.cut === true, words: msg.words, hint: msg.hint }
  } else return msg.type === 'ping'
  return true
}

/** Joins the pieces a child writes into whole lines. */
export function lines(rest: { text: string }, piece: string): string[] {
  const parts = (rest.text + piece).split('\n')
  rest.text = parts.pop()!
  return parts
}

/** The status line's words; undefined shows nothing, which is right when no work is open. */
export function summary(board: Board | null): string | undefined {
  const count = (group: Row['group']) => board?.rows.filter((r) => r.group === group).length ?? 0
  const parts = [[count('active'), 'working'], [count('needs'), 'needs you'], [count('waiting'), 'waiting']] as const
  return parts.filter(([n]) => n).map(([n, what]) => `${n} ${what === 'needs you' && n > 1 ? 'need you' : what}`).join(', ') || undefined
}

// The engine draws only the first 100,000 characters of a tree, which would lose the newest.
const ROOM = 60_000
const MARK: Record<Step['kind'], string> = { says: '●', thinks: '✻', does: '▸', output: '│', error: '✗' }

export interface Line { text: string; color?: 'success' | 'warning' | 'error'; dim?: boolean; bold?: boolean }

/** The newest steps that fit, oldest first, naming the speaker when it changes. */
export function transcript(detail: Detail): Line[] {
  const { steps } = detail
  let from = steps.length
  for (let used = 0; from > 0; from--) if ((used += steps[from - 1]!.text.length + 2) > ROOM && from < steps.length) break
  const out: Line[] = []
  // no number: the feed may have left out steps before these were counted
  if (detail.cut || detail.dropped || from) out.push({ text: 'Earlier steps are not shown here. `windlass log` has the run.', dim: true })
  for (let i = from; i < steps.length; i++) {
    const step = steps[i]!
    if (step.who !== (i > from ? steps[i - 1]!.who : null)) out.push({ text: step.who ? `helper: ${step.who}` : 'the worker again', color: 'warning', bold: true })
    out.push({
      text: `${MARK[step.kind]} ${step.text.slice(0, ROOM)}`,
      ...(step.kind === 'error' ? { color: 'error' as const } : step.kind === 'says' ? {} : step.kind === 'does' ? { color: 'success' as const } : { dim: true }),
    })
  }
  return out
}

/** A feed that stayed up this long was working, so its end is a new fault. One that prints and dies is not. */
const STEADY_MS = 30_000
export const failuresAfter = (failures: number, upMs: number): number => (upMs >= STEADY_MS ? 0 : failures)

/** How long to wait before starting the feed again. */
export const delay = (failures: number): number => Math.min(60_000, 1000 * 2 ** Math.min(failures, 6))
