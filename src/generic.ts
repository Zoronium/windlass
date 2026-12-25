import { sessionId, CREDITS } from './safety.ts'
// An adapter for any agent CLI, driven by data, plus the helpers the other adapters share.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { eachLine, withStderr } from './claude.ts'
import { resultSchema } from './prompts.ts'
import { WindlassError } from './types.ts'
import type { Agent, RunReport } from './types.ts'

export interface GenericSpec {
  command: string
  args: string[]
  /** The whole command line of a resumed run. Without it, a resumed run starts afresh. */
  resumeArgs?: string[]
  /** Spliced in at "{modelArgs}" when a model is given, noModelArgs when not. */
  modelArgs?: string[]
  noModelArgs?: string[]
  note?: string
  /** Set on top of the worker's environment. */
  env?: Record<string, string>
  /** false = nothing on stdin, for a CLI that would read it as an answer to a question. */
  stdin?: boolean
  /** false = it cannot write git data, so windlass commits its work. */
  commits?: boolean
  /** false = it cannot run commands. */
  commands?: boolean
  /** Defaults to the command itself. */
  signIn?: string
}

export type Result = { status: 'done' | 'blocked' | 'failed'; summary: string; question: string | null; report: string | null }

export const MAX_ACTIVITY = 200

export const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function short(v: unknown, max = 120): string {
  const line = typeof v === 'string' ? v.trim().split('\n', 1)[0].trim() : ''
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

/** Whether a value is a result by resultSchema, except that models often leave the null fields out. */
export function isResult(v: unknown): v is Result {
  if (!isObject(v)) return false
  const properties: Record<string, { type: string | string[]; enum?: string[] }> = resultSchema.properties
  return ['status', 'summary'].every((key) => Object.hasOwn(v, key))
    && Object.entries(v).every(([key, value]) => {
      if (!Object.hasOwn(properties, key)) return false
      const rule = properties[key]
      return [rule.type].flat().includes(value === null ? 'null' : typeof value)
        && (!rule.enum || rule.enum.includes(value as string))
    })
}

const SCRIPT = /\.(ts|mjs|cjs|js)$/i

const isFile = (path: string) => existsSync(path) && statSync(path).isFile()

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  // a copied process.env is a plain object, and Windows spells the key "Path"
  const key = Object.keys(env).find((k) => k.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/** npm's .cmd shim can't be spawned, so run what it would have run; null if that is gone. */
function throughShim(shim: string): { command: string; args: string[] } | null {
  const text = readFileSync(shim, 'utf8')
  const found = [...text.matchAll(/"%(?:dp0%|~dp0)\\?([^"]*)"[ \t]+%\*/g)].at(-1)
  if (found) {
    const target = join(dirname(shim), ...found[1].split('\\'))
    const exe = /\.exe$/i.test(target)
    if (exe || SCRIPT.test(target) || /_prog=node\b|%(?:dp0%|~dp0)\\node\.exe/i.test(text)) {
      if (!isFile(target)) return null
      return exe ? { command: target, args: [] } : { command: process.execPath, args: [target] }
    }
  }
  throw new WindlassError(
    `${shim} is a batch file that is not an npm shim. Windows cannot run it safely without a shell; point the command at the program's .exe or .js file instead.`,
  )
}

/** A Chocolatey shim whose package is gone. A package may be named otherwise, so it is only a last resort. */
function leftover(path: string): boolean {
  const shim = /^(.*[\\/]chocolatey)[\\/]bin[\\/]([^\\/]+)\.exe$/i.exec(path)
  return !!shim && !['', '.install', '.portable'].some((suffix) => existsSync(join(shim[1], 'lib', shim[2] + suffix)))
}

/** How to spawn a command without a shell; null if it is not installed. */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  const windows = process.platform === 'win32'
  const extensions = windows
    ? (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : []
  // on Windows a name without an extension is npm's sh script, never the program
  const names = !windows || extname(command) ? [command, ...extensions.map((e) => command + e)] : extensions.map((e) => command + e)
  const dirs = /[\\/]/.test(command)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(delimiter).map((d) => d.replaceAll('"', '')).filter(isAbsolute)

  let lastResort: { command: string; args: string[] } | null = null
  for (const dir of dirs) {
    for (const name of names) {
      const path = dir ? join(dir, name) : resolve(name)
      if (!isFile(path)) continue
      const found = SCRIPT.test(path) ? { command: process.execPath, args: [path] }
        : /\.(cmd|bat)$/i.test(path) ? throughShim(path) : { command: path, args: [] }
      if (!found) continue
      if (!leftover(path)) return found
      lastResort ??= found
      break
    }
  }
  return lastResort
}

// Every prompt is sent between these markers. The id keeps a brief that quotes one from ending the span
// early. A real newline must follow the first, so one still escaped inside JSON is left for when it is decoded.
const ECHO = /<<<windlass-prompt ([0-9a-f]+)>>>(?=\r?\n)[\s\S]*?(?:<<<end-windlass-prompt \1>>>|$)/g
const OPENING = /<<<windlass-prompt ([0-9a-f]+)>>>(?=\r?\n)/g

const endMarker = (id: string) => `<<<end-windlass-prompt ${id}>>>`

/** Blanks echoes of the prompt, keeping length. One that was cut short is blanked to the end. */
const withoutEcho = (text: string) => text.replace(ECHO, (echo) => echo.replace(/[^\n]/g, ' '))

/** The same for a plain stream read line by line: returns what of each line is not echo. */
function echoFilter(): (line: string) => string {
  let end = ''
  return (line) => {
    let rest = line.replace(/\r$/, '')
    if (end) {
      const at = rest.indexOf(end)
      if (at < 0) return ''
      rest = rest.slice(at + end.length)
      end = ''
    }
    rest = withoutEcho(rest)
    // the marker ending a line is the newline case that a single line cannot show
    const open = /<<<windlass-prompt ([0-9a-f]+)>>>$/.exec(rest)
    if (!open) return rest
    end = endMarker(open[1])
    return rest.slice(0, open.index)
  }
}

// how much of one run of text is kept; a result is far smaller
const KEEP = 1 << 20

/** Drops the old part of a growing text without letting any of an echo through. */
function trimmed(text: string): string {
  const open = [...text.matchAll(OPENING)].at(-1)
  if (open && !text.includes(endMarker(open[1]), open.index)) return `${open[0]}\n${text.slice(-KEEP)}`
  return withoutEcho(text).slice(-KEEP)
}

/** Index just past the brace closing the one at `from`, or -1. */
function closing(text: string, from: number): number {
  let depth = 0
  let quoted = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
      else if (c === '\n') return -1 // JSON strings hold no raw newline
    } else if (c === '"') quoted = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

/** Every outermost JSON object embedded in free text: prose, code fences and all. */
function objectsIn(text: string): { value: unknown; end: number }[] {
  const found: { value: unknown; end: number }[] = []
  const opening = /\{(?=\s*["}])/g
  for (let match; (match = opening.exec(text)); ) {
    const end = closing(text, match.index)
    if (end < 0) continue
    try {
      found.push({ value: JSON.parse(text.slice(match.index, end)), end })
      opening.lastIndex = end
    } catch {
      // not JSON: an object may still start further inside
    }
  }
  return found
}

// drafts an agent writes to itself
const THINKING = /^(thought|thinking|reasoning)$/i

/** What a tool printed, the user said or the agent only thought is not its answer. */
const notTheAgent = (v: Record<string, any>) =>
  ['user', 'system', 'tool'].includes(v.role) || (typeof v.type === 'string' && /tool|thought|thinking|reasoning/i.test(v.type))

/** Results at or under a value. Strings are searched only when asked: events' strings are read as streams. */
function resultsIn(value: unknown, inStrings = true): Result[] {
  if (typeof value === 'string') return inStrings ? objectsIn(withoutEcho(value)).flatMap((o) => resultsIn(o.value)) : []
  if (Array.isArray(value)) return value.flatMap((v) => resultsIn(v, inStrings))
  if (!isObject(value) || notTheAgent(value)) return []
  if (isResult(value)) return [{ ...value, question: value.question ?? null, report: value.report ?? null }]
  return Object.entries(value).flatMap(([key, v]) => (THINKING.test(key) ? [] : resultsIn(v, inStrings)))
}

/** Calls back for each string the agent may have said, with its path of keys. */
function strings(value: unknown, path: string, on: (path: string, text: string) => void): void {
  if (typeof value === 'string') on(path, value)
  else if (Array.isArray(value)) for (const item of value) strings(item, path, on)
  else if (isObject(value) && !notTheAgent(value)) {
    for (const [key, item] of Object.entries(value)) if (!THINKING.test(key)) strings(item, `${path}.${key}`, on)
  }
}

const SESSION_KEYS = ['session_id', 'sessionId', 'sessionID', 'thread_id', 'conversation_id']

const ownSessionId = (v: Record<string, any>): string | null =>
  SESSION_KEYS.map((key) => v[key]).find((id) => typeof id === 'string' && id !== '') ?? null

function nestedSessionId(v: unknown): string | null {
  if (!isObject(v) && !Array.isArray(v)) return null
  if (isObject(v)) {
    if (notTheAgent(v)) return null
    const own = ownSessionId(v)
    if (own) return own
  }
  for (const item of Object.values(v)) {
    const id = nestedSessionId(item)
    if (id) return id
  }
  return null
}

const AUTH = /not (?:logged|signed) in|please (?:run .{0,30}login|log ?in|sign ?in)|authentication[ _](?:failed|error)|invalid api key|401 unauthorized|unauthorized \(401\)|(?:token|session) (?:has )?expired|sign in again|opening authentication page|manual authorization is required|authentication consent could not be obtained|please visit the following url to authorize|set an auth method|authentication required/i
const LIMIT = /usage limit (?:reached|exceeded)|hit your .{0,30}limit|rate[ _-]limit (?:reached|exceeded)|rate_limit_exceeded|quota (?:exceeded|exhausted)|insufficient_quota|exceeded your .{0,20}quota|out of credits|429 too many requests/i

/**
 * Reads a log of unknown format a line at a time. A line holding a whole object or array is an event;
 * other lines gather into runs of text, and the objects found in those are events too.
 */
function readGeneric(logPath: string, alive = false): RunReport {
  const report: RunReport = { sessionId: null, costUsd: 0, result: null, usage: null, activity: [] }
  let at = 0
  let best: Result | null = null
  let bestAt = -1
  const offer = (when: number, results: Result[]) => {
    if (results.length && when >= bestAt) [best, bestAt] = [results.at(-1)!, when]
  }
  // The same field of the same kind of event, across events, is one stream of text. Strings are only
  // ever searched joined up, so an echoed prompt is recognised however it was cut into chunks.
  const streams = new Map<string, { text: string; marks: { end: number; at: number }[] }>()
  let topId: string | null = null
  let nestedId: string | null = null
  let auth: string | undefined
  let limit: string | undefined
  // Antigravity says how its turn ended: only SUCCESS counts, and a refused command still says SUCCESS
  let failure: string | null = null
  const refused: string[] = []

  const complain = (text: string) => {
    for (const line of withoutEcho(text).split('\n')) {
      if (AUTH.test(line) || CREDITS.test(line)) auth ??= line
      if (!CREDITS.test(line) && LIMIT.test(line)) limit ??= line
    }
  }
  const errorFields = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(errorFields)
    if (!isObject(v) || notTheAgent(v)) return
    for (const [key, item] of Object.entries(v)) {
      if (/^(?:status|status_code|api_error_status|code)$/i.test(key) && item === 402) complain('HTTP 402')
      if (/error/i.test(key)) strings(item, key, (_, text) => complain(text))
      else errorFields(item)
    }
  }
  const did = (said: string) => {
    if (said) report.activity.push(said)
    if (report.activity.length > MAX_ACTIVITY) report.activity.shift()
  }

  const onEvent = (event: unknown) => {
    at++
    if (isObject(event)) {
      topId ??= ownSessionId(event)
      if (typeof event.conversation_id === 'string' && typeof event.status === 'string' && event.status !== 'SUCCESS') {
        failure = `the turn ended with status ${event.status}${event.error ? `: ${short(JSON.stringify(event.error), 500)}` : ''}`
      }
      // Grok says why it stopped: only the end of a turn is a finished answer
      if (typeof event.requestId === 'string' && typeof event.stopReason === 'string' && !/^end_?turn$/i.test(event.stopReason)) {
        failure = `the turn stopped early: ${short(event.stopReason)}`
      }
      for (const denied of Array.isArray(event.denied_actions) ? event.denied_actions : []) {
        const what = [denied?.action, denied?.display_name].filter(Boolean).join(' ')
        refused.push(what)
        did(`was refused: ${what}`)
      }
      if (event.is_error === true || /error|fail/i.test(`${event.type} ${event.subtype}`)) {
        strings(event, '', (_, text) => complain(text))
      } else errorFields(event)
      if (!['user', 'system'].includes(event.role)) {
        const tool = /tool/i.test(String(event.type)) ? short(event.part?.tool ?? event.tool ?? event.name) : ''
        const said = [event.part?.text, event.text, event.content, event.message].find((v) => typeof v === 'string')
        did(tool ? `used ${tool}` : withoutEcho(short(said)).trim())
      }
    } else errorFields(event)
    nestedId ??= nestedSessionId(event)
    offer(at, resultsIn(event, false))
    strings(event, isObject(event) ? String(event.type) : '', (path, text) => {
      const stream = streams.get(path) ?? { text: '', marks: [] }
      stream.text += text
      stream.marks.push({ end: stream.text.length, at })
      streams.set(path, stream)
      if (stream.text.length <= 2 * KEEP) return
      const length = stream.text.length
      stream.text = trimmed(stream.text)
      const cut = length - stream.text.length
      stream.marks = stream.marks.map((m) => ({ end: m.end - cut, at: m.at })).filter((m) => m.end > 0)
    })
  }

  let plain: string[] = []
  let size = 0
  const flush = () => {
    // errors end a run, so only the tail of plain output counts
    complain(plain.filter((l) => l.trim()).slice(-20).join('\n'))
    // pretty-printed JSON among plain lines
    for (const { value } of objectsIn(plain.join('\n'))) onEvent(value)
    plain = []
    size = 0
  }
  const filter = echoFilter()
  eachLine(logPath, (raw) => {
    const line = filter(raw)
    let event: unknown = null
    // indented lines belong to a pretty-printed document
    if (/^[{[]/.test(line)) {
      try {
        event = JSON.parse(line)
      } catch {
        // part of something longer
      }
    }
    if (typeof event === 'object' && event) {
      flush()
      for (const item of Array.isArray(event) ? event : [event]) onEvent(item)
      return
    }
    did(short(line))
    plain.push(line)
    size += line.length + 1
    // drop the older half in one go, so that trimming stays cheap
    if (size > 2 * KEEP) {
      plain = plain.join('\n').slice(-KEEP).split('\n')
      size = KEEP
    }
  }, alive)
  flush()

  for (const { text, marks } of streams.values()) {
    for (const o of objectsIn(withoutEcho(text))) offer(marks.find((m) => m.end >= o.end)!.at, resultsIn(o.value))
  }
  report.sessionId = sessionId(topId ?? nestedId)
  if (best && !failure) {
    report.result = { ok: true, ...(best as Result), denials: refused, error: null, authFailed: false }
    return report
  }
  if (!best && refused.length) {
    failure ??= `no structured output: a command was refused (${refused.join(', ')}). This run cannot run commands: finish without them.`
  }
  const why = auth ?? limit ?? failure
  if (limit) report.usage = { limited: true, utilization: 1, resetsAt: null }
  if (why) {
    report.result = {
      ok: false, status: 'failed', summary: '', question: null, report: null,
      ...(CREDITS.test(why) ? { creditsFailed: true } : {}),
      denials: refused, error: short(why, 2000), authFailed: auth !== undefined || CREDITS.test(why),
    }
  }
  return withStderr(report, stderrOf(logPath, alive), AUTH, LIMIT)
}

/** The last of err.txt, leaving out any echo of the prompt, however long. */
function stderrOf(logPath: string, alive: boolean): string {
  const filter = echoFilter()
  let tail = ''
  eachLine(join(dirname(logPath), 'err.txt'), (line) => {
    tail = `${tail}${filter(line)}\n`.slice(-4096)
  }, alive)
  return tail
}

const INSTRUCTION = `When you are finished, end your reply with one JSON object on its own, as the very last thing in it, matching this JSON Schema:\n${JSON.stringify(resultSchema)}`

/** The prompt, unaltered, marked so that read() can tell an echo of it from an answer. */
function marked(prompt: string): string {
  const id = randomBytes(6).toString('hex')
  return `<<<windlass-prompt ${id}>>>\n${prompt}\n\n${INSTRUCTION}\n<<<end-windlass-prompt ${id}>>>`
}

export function genericAgent(name: string, spec: GenericSpec): Agent {
  return {
    name,
    ...(spec.commits === false && { commits: false as const }),
    ...(spec.commands === false && { commands: false as const }),
    signIn: spec.signIn ?? spec.command,
    launch(o) {
      const program = resolveCommand(spec.command, o.env)
      if (!program) throw new WindlassError(`${name}: command "${spec.command}" was not found on PATH`)
      const again = o.resume && !spec.resumeArgs
      const prompt = marked(again ? `# Task: ${o.task.title}\n\n${o.task.brief}\n\n${o.prompt}` : o.prompt)
      const promptFile = join(o.runDir, 'prompt.md')
      writeFileSync(promptFile, prompt)
      const values: Record<string, string> = {
        // a short sentence: Windows caps command lines, and shims mangle newlines
        prompt: spec.stdin === false
          ? `Read the file ${promptFile} and follow the instructions in it.`
          : `Follow the instructions that come after this message. If there are none, read them from ${promptFile}.`,
        promptFile,
        runDir: o.runDir,
        sessionId: o.sessionId,
        model: o.model,
      }
      const template = (o.resume && spec.resumeArgs) || spec.args
      const args = template
        .flatMap((a) => (a === '{modelArgs}' ? (o.model ? spec.modelArgs : spec.noModelArgs) ?? [] : [a]))
        .map((a) => a.replace(/\{(prompt|promptFile|runDir|sessionId|model)\}/g, (_, key: string) => values[key]))
      const env = { ...o.env, ...spec.env }
      return { command: program.command, args: [...program.args, ...args], env, stdin: spec.stdin === false ? '' : prompt }
    },
    read: readGeneric,
  }
}
