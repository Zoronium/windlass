// The live screen for programs: one JSON object per line, read by the Claude Code pane. It only looks.
import { setTimeout as sleep } from 'node:timers/promises'
import type { Step } from './types.ts'
import { latestAction } from './watch.ts'
import type { View } from './watch.ts'

/** A broken pipe only shows when written to, so a quiet feed still writes this often. */
const PING_MS = 5000

/** `task` also sends that task's steps. `look` must have it selected, so its question and hint are the ones shown. */
export async function feed(look: () => Promise<View>, task: string | null, follow: boolean, out: NodeJS.WriteStream = process.stdout): Promise<void> {
  let gone = false
  out.on('error', () => { gone = true })
  let wrote = 0
  const send = (line: object) => {
    wrote = Date.now()
    out.write(`${JSON.stringify({ v: 1, ...line })}\n`)
  }
  let state = ''
  let about = ''
  let run: number | null | undefined
  let last: Step | undefined

  while (!gone) {
    const view = await look()
    const { rows, logs, selected, hint, words, ...rest } = view
    const board = {
      type: 'state',
      ...rest,
      rows: rows.map((r) => {
        const log = logs.get(r.id)
        if (r.group !== 'active' || !log) return r
        return { ...r, helpers: log.helpers, latest: latestAction(log.steps)?.slice(0, 160) ?? null }
      }),
    }
    // free memory never holds still, so it alone is no news
    const now = JSON.stringify({ ...board, freeMB: 0 })
    if (now !== state) send(board)
    state = now

    if (task !== null) {
      const log = logs.get(task)
      const steps = log?.steps ?? []
      const at = last ? steps.lastIndexOf(last) : -1
      // start over for a new run, or when what was sent is no longer there
      const reset = (log?.run ?? null) !== run || (last !== undefined && at < 0)
      const fresh = reset ? steps : steps.slice(at + 1)
      const cut = log?.cut ?? false
      const said = JSON.stringify([words, hint, cut])
      if (reset || fresh.length || said !== about) send({ type: 'steps', id: task, run: log?.run ?? null, reset, steps: fresh, cut, words, hint })
      ;[run, last, about] = [log?.run ?? null, steps.at(-1), said]
    }

    if (!follow) return
    if (!out.isTTY && Date.now() - wrote >= PING_MS) send({ type: 'ping' })
    await sleep(500)
  }
}
