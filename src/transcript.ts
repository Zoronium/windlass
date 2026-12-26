// Follows a worker's log as it grows, for the live screen.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { clean, redact } from './safety.ts'
import type { Agent, Helper, Step } from './types.ts'

const MAX_BYTES = 32 * 1024 * 1024
const MAX_STEPS = 2000
const MAX_TEXT = 20_000

// Cleaned first, so an escape code inside a secret cannot hide it from redact.
const safe = (text: string, env?: NodeJS.ProcessEnv) => redact(clean(text), env).replaceAll('\t', '    ').trimEnd()

/** Each call reads what is new. `steps` is a new array only when something was added; `cut` says earlier ones are missing. */
export function followLog(agent: Agent, logPath: string, maxBytes = MAX_BYTES): (alive: boolean) => { steps: Step[]; helpers: Helper[]; cut: boolean } {
  const reader = agent.follow?.()
  let steps: Step[] = []
  let at = -1
  let missing = false
  const add = (found: Step[]) => {
    // one copy per batch: reading process.env for every step made a 30 MB log take half a minute on Windows
    const env = { ...process.env }
    const good = found.map((s) => {
      const text = safe(s.text, env)
      return { ...s, who: s.who && safe(s.who, env), text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[${text.length - MAX_TEXT} more characters are in the log]` : text }
    }).filter((s) => s.text.trim())
    missing ||= steps.length + good.length > MAX_STEPS
    if (good.length) steps = [...steps, ...good].slice(-MAX_STEPS)
  }

  const readNew = () => {
    let fd
    try {
      fd = openSync(logPath, 'r')
    } catch {
      return // not started yet
    }
    try {
      const size = fstatSync(fd).size
      let cut = false
      // ponytail: a huge log starts at its last 32 MB; page backwards if anyone needs the beginning
      if (at < 0 || size - at > maxBytes) [at, cut] = [Math.max(0, size - maxBytes), size > maxBytes]
      missing ||= cut
      const buffer = Buffer.alloc(size - at)
      const got = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, at))
      const end = got.lastIndexOf(10) + 1 // a line still being written waits for the next call
      const found: Step[] = []
      got.toString('utf8', cut ? got.indexOf(10) + 1 : 0, end).split('\n').forEach((line) => {
        try {
          const event = JSON.parse(line)
          if (event && typeof event === 'object') found.push(...reader!.steps(event))
        } catch {
          // not an event
        }
      })
      add(found)
      at += end
    } finally {
      closeSync(fd)
    }
  }

  return (alive) => {
    if (reader) readNew()
    else {
      // Other CLIs have no format we know well enough: show the short account `log` gives.
      const activity = agent.read(logPath, alive).activity
      if (activity.length !== steps.length || safe(activity.at(-1) ?? '') !== steps.at(-1)?.text) {
        steps = []
        add(activity.map((text) => ({ kind: 'says', text, at: null, who: null })))
      }
    }
    return { steps, cut: missing, helpers: alive ? (reader?.helpers() ?? []).map((h) => ({ ...h, name: safe(h.name) })) : [] }
  }
}
