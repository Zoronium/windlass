import { sessionId, CREDITS } from './safety.ts'
// Everything windlass knows about Claude Code: how to start it and how to read its log.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resultSchema } from './prompts.ts'
import type { Helper, Launch, Project, RunReport, Step, Task } from './types.ts'

// Set by a parent Claude session; a worker that inherits them thinks it is part of that session.
const PARENT_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SIMPLE',
  'CLAUDE_EFFORT', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
]

// A trailing " *" also matches the bare command, and keeps `git merge-base` allowed.
const DENIED = ['git push', 'git merge', 'git worktree', 'gh pr create', 'gh pr merge']

export function workerLaunch(o: {
  task: Task; project: Project; model: string; prompt: string; sessionId: string; resume: boolean; budgetUsd: number; env: NodeJS.ProcessEnv
}): Launch {
  const scout = o.task.kind === 'scout'
  const denied = scout ? [...DENIED, 'git commit'] : DENIED
  const env = { ...o.env }
  for (const key of PARENT_ENV) delete env[key]
  // Puts what helper agents say in the log. A variable, because older versions would refuse the flag.
  env.CLAUDE_CODE_FORWARD_SUBAGENT_TEXT = '1'

  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    ...(o.model ? ['--model', o.model] : []),
    '--permission-mode', 'auto',
    // without it the log holds almost none of the worker's thinking
    '--settings', '{"showThinkingSummaries":true}',
    '--json-schema', JSON.stringify(resultSchema),
    o.resume ? '--resume' : '--session-id', o.sessionId,
    ...(o.budgetUsd > 0 ? ['--max-budget-usd', String(o.budgetUsd)] : []),
    ...(o.project.fullProfile ? [] : ['--setting-sources', 'project,local', '--strict-mcp-config']),
    // variadic: must stay last
    '--disallowedTools',
    ...['Bash', 'PowerShell'].flatMap((shell) => denied.map((cmd) => `${shell}(${cmd} *)`)),
    ...(scout ? ['Edit', 'Write', 'NotebookEdit'] : []),
  ]

  const command = env.WINDLASS_CLAUDE || 'claude'
  const script = /\.(ts|mjs|js)$/i.test(command)
  return { command: script ? process.execPath : command, args: script ? [command, ...args] : args, env, stdin: o.prompt }
}

const MAX_ACTIVITY = 200
const ALLOWED = new Set(['allowed', 'allowed_warning'])
// Matched against the error text of errored runs only.
const USAGE_LIMIT = /usage limit|rate[ _-]?limit|(usage|session|weekly|hour) limit reached|hit your .{0,40}limit/i
const AUTH_FAILED = /not logged in|please run \/login|authentication_error|failed to authenticate|invalid api key|(oauth token|login|session token)( has)? expired/i

/** null while the file does not exist. */
function openToRead(path: string): number | null {
  try {
    return openSync(path, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

/** Read bounded head/tail windows; never interpret a line cut by a window boundary. */
export function eachLine(path: string, onLine: (line: string) => void, alive = false): void {
  const fd = openToRead(path)
  if (fd === null) return
  try {
    const size = fstatSync(fd).size
    const head = alive ? 64 * 1024 : 1024 * 1024
    const tail = alive ? 1024 * 1024 : 16 * 1024 * 1024
    const ranges = size <= head + tail ? [[0, size]] : [[0, head], [size - tail, tail]]
    for (const [start, length] of ranges) {
      const buffer = Buffer.alloc(length!)
      const count = readSync(fd, buffer, 0, buffer.length, start!)
      let text = buffer.toString('utf8', 0, count)
      if (start! > 0) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : ''
      if (start! + count < size || alive) text = text.slice(0, text.lastIndexOf('\n') + 1)
      for (const line of text.split('\n')) if (line) onLine(line)
    }
  } finally { closeSync(fd) }
}

const TAIL = 4096

/** The end of err.txt beside a log, where a CLI says why it could not start. */
export function errTail(logPath: string): string {
  const fd = openToRead(join(dirname(logPath), 'err.txt'))
  if (fd === null) return ''
  try {
    const buffer = Buffer.alloc(TAIL)
    const size = readSync(fd, buffer, 0, TAIL, Math.max(0, fstatSync(fd).size - TAIL))
    return buffer.toString('utf8', 0, size)
  } finally {
    closeSync(fd)
  }
}

/**
 * Lets stderr explain a run that failed or has no result; a good result is never touched.
 * A missing result is only filled in for a sign-in or usage problem: stderr is full of warnings.
 * The caller decides whether this run is one stderr may speak for.
 */
export function withStderr(report: RunReport, stderr: string, auth: RegExp, limit: RegExp): RunReport {
  const said = stderr.trim()
  if (!said || report.result?.ok) return report
  const authFailed = auth.test(said) || CREDITS.test(said)
  const limited = !CREDITS.test(said) && limit.test(said)
  if (!report.result && !authFailed && !limited) return report
  if (limited) {
    const known = report.usage
    report.usage = { limited: true, utilization: known?.utilization ?? 0, resetsAt: known?.limited ? known.resetsAt : null }
  }
  const before = report.result ?? {
    ok: false, status: 'failed' as const, summary: '', question: null, report: null, denials: [], error: null, authFailed: false,
  }
  const error = [before.error, `stderr: ${said.slice(-1000)}`].filter(Boolean).join('\n')
  report.result = { ...before, error, authFailed: before.authFailed || authFailed,
    ...(CREDITS.test(said) ? { creditsFailed: true } : {}) }
  return report
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function short(v: unknown, max = 120): string {
  const line = text(v).trim().split('\n', 1)[0].trim()
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

function relative(path: unknown, cwd: string): string {
  const p = text(path).replaceAll('\\', '/')
  const root = `${cwd.replaceAll('\\', '/')}/`
  return cwd && p.toLowerCase().startsWith(root.toLowerCase()) ? p.slice(root.length) : p
}

function describe(block: any, cwd: string): string {
  if (block?.type === 'text') return short(block.text)
  if (block?.type !== 'tool_use') return ''
  const input = block.input ?? {}
  const file = () => relative(input.file_path ?? input.notebook_path, cwd)
  switch (block.name) {
    case 'Bash':
    case 'PowerShell': return `ran ${short(input.command)}`
    case 'Read': return `read ${file()}`
    case 'Edit':
    case 'NotebookEdit': return `edited ${file()}`
    case 'Write': return `wrote ${file()}`
    case 'Grep':
    case 'Glob': return `searched for ${short(input.pattern)}`
    case 'StructuredOutput': return `reported ${short(input.status)}`
    default: return `used ${short(block.name)}`
  }
}

function readUsage(info: any): RunReport['usage'] {
  const windows: any[] = Object.values(info.unifiedWindows ?? {}).filter(Boolean)
  const bad = (w: any) => typeof w.status === 'string' && !ALLOWED.has(w.status)
  const used = (w: any) => (typeof w.utilization === 'number' ? w.utilization : 0)
  const blocked = windows.filter(bad)
  // only the overall status: a rejected window can still be covered, e.g. by overage
  const limited = bad(info)
  // when limited, the blocked window that resets last; otherwise the fullest
  const pick = (limited
    ? blocked.sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0]
    : windows.sort((a, b) => used(b) - used(a))[0]) ?? info
  const resets = pick.resetsAt ?? info.resetsAt
  const ms = (s: unknown) => (typeof s === 'number' ? s * 1000 : null)
  const named = Object.entries<any>(info.unifiedWindows ?? {}).filter(([, w]) => w)
  return {
    // an event without the list speaks for one window; unnamed, assume the strictest
    windows: (named.length ? named : [[info.rateLimitType ?? 'five_hour', info] as const])
      .map(([name, w]) => ({ name: String(name), utilization: used(w), resetsAt: ms(w.resetsAt) })),
    limited,
    utilization: Math.max(used(info), ...windows.map(used)),
    resetsAt: typeof resets === 'number' ? resets * 1000 : null,
  }
}

function readResult(event: any): NonNullable<RunReport['result']> {
  const out = event.structured_output
  const usable = ['done', 'blocked', 'failed'].includes(out?.status) && typeof out.summary === 'string'
  const errored = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
  const ok = usable && !errored
  const said = [text(event.result), ...(Array.isArray(event.errors) ? event.errors.map(text) : [])].filter(Boolean).join('; ')
  const why = !errored ? 'no structured output' : event.subtype === 'success' ? 'error' : text(event.subtype) || 'error'
  const denials: any[] = Array.isArray(event.permission_denials) ? event.permission_denials : []
  return {
    ok,
    status: ok ? out.status : 'failed',
    summary: text(out?.summary),
    question: text(out?.question) || null,
    report: text(out?.report) || null,
    denials: denials.map((d) => {
      const input = d?.tool_input ?? {}
      return `${text(d?.tool_name) || 'tool'}: ${short(input.command ?? input.file_path ?? JSON.stringify(input))}`
    }),
    error: ok ? null : `${why}${said ? `: ${said.slice(0, 2000)}` : ''}`,
    ...(errored && (event.api_error_status === 402 || CREDITS.test(said)) ? { creditsFailed: true } : {}),
    authFailed: errored && (event.api_error_status === 401 || event.api_error_status === 402 || AUTH_FAILED.test(said) || CREDITS.test(said)),
  }
}

const USAGE_BYTES = 1024 * 1024

/**
 * The newest usage among the lines a log gained since byte `from`, reading at most 1 MB.
 * `next` is where to start the next time: after the last complete line.
 */
export function newUsage(path: string, from: number): { usage: RunReport['usage']; next: number } {
  let usage: RunReport['usage'] = null
  const fd = openToRead(path)
  if (fd === null) return { usage, next: from }
  try {
    const size = fstatSync(fd).size
    const start = Math.max(from, size - USAGE_BYTES)
    const buffer = Buffer.alloc(Math.max(0, size - start))
    const bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start))
    const end = bytes.lastIndexOf(10) + 1
    // a skip ahead lands inside a line, which then fails to parse
    for (const line of bytes.toString('utf8', 0, end).split('\n')) {
      if (!line.includes('rate_limit_event')) continue
      try {
        const event = JSON.parse(line)
        if (event?.type === 'rate_limit_event' && event.rate_limit_info) usage = readUsage(event.rate_limit_info)
      } catch {}
    }
    // a single line longer than the window is given up on
    return { usage, next: end ? start + end : bytes.length >= USAGE_BYTES ? size : from }
  } finally { closeSync(fd) }
}

export function readRun(logPath: string, alive = false): RunReport {
  const report: RunReport = { sessionId: null, costUsd: 0, result: null, usage: null, activity: [] }
  let cwd = ''
  let last: any = null
  let events = false

  eachLine(logPath, (line) => {
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (!event || typeof event !== 'object') return
    events = true
    if (typeof event.session_id === 'string') report.sessionId = sessionId(event.session_id)
    if (event.type === 'system' && event.subtype === 'init') cwd = text(event.cwd)
    else if (event.type === 'rate_limit_event' && event.rate_limit_info) report.usage = readUsage(event.rate_limit_info)
    else if (event.type === 'result') last = event
    else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        const said = describe(block, cwd)
        if (said) report.activity.push(said)
      }
      report.activity.splice(0, report.activity.length - MAX_ACTIVITY)
    }
  }, alive)

  const explain = () => withStderr(report, errTail(logPath), AUTH_FAILED, USAGE_LIMIT)
  // once there are events, only a result event ends the run
  if (!last) return events ? report : explain()
  report.costUsd = typeof last.total_cost_usd === 'number' ? last.total_cost_usd : 0
  const result = readResult(last)
  report.result = result
  const errored = last.is_error === true && last.subtype !== 'error_max_budget_usd'
  if (errored && !result.creditsFailed && (last.api_error_status === 429 || USAGE_LIMIT.test(result.error ?? ''))) {
    // an allowed event's reset time is the fullest window's, not this limit's
    const known = report.usage
    report.usage = { limited: true, utilization: known?.utilization ?? 0, resetsAt: known?.limited ? known.resetsAt : null }
  }
  // a run that finished its turn was signed in, whatever stderr holds
  return errored ? explain() : report
}

const marked = (mark: string, v: unknown) => text(v).split('\n').map((l) => `${mark} ${l}`).join('\n')

/** A tool call in full, where describe() is one line. */
function inFull(name: string, input: any, cwd: string): string {
  const file = relative(input.file_path ?? input.notebook_path, cwd)
  switch (name) {
    case 'Bash':
    // Workers often start by going to their own folder, which would fill the line.
    case 'PowerShell': return `${input.description ? `${text(input.description)}\n` : ''}$ ${text(input.command).replace(/^\s*cd ["']?[^\s"']*[\\/]wt[\\/][^\s"';&]*["']?\s*(;|&&|\n)\s*/, '')}`
    case 'Edit': return `edited ${file}\n${marked('-', input.old_string)}\n${marked('+', input.new_string)}`
    case 'Write': return `wrote ${file}\n${text(input.content)}`
    case 'Agent':
    case 'Task': return `asked a helper: ${text(input.description)}\n${text(input.prompt)}`
    case 'StructuredOutput': return `reported ${text(input.status)}: ${text(input.summary)}`
    case 'Read':
    case 'NotebookEdit':
    case 'Grep':
    case 'Glob': return describe({ type: 'tool_use', name, input }, cwd)
    default: return `used ${name} ${JSON.stringify(input)}`
  }
}

/** The worker's log as steps, with its helper agents told apart by the call that started them. */
export function follow(): { steps(event: any): Step[]; helpers(): Helper[] } {
  const running = new Map<string, Helper>()
  const names = new Map<string, string>()
  const unanswered = new Set<string>() // calls whose reply says nothing to a person
  let cwd = ''
  let thinking = 0 // tokens so far, while a thought is still going
  return {
    helpers: () => [...(thinking ? [{ name: `about ${thinking} tokens so far`, kind: 'thinking' as const, since: null }] : []), ...running.values()],
    steps(event) {
      const at = Date.parse(event.timestamp ?? event.written_at) || null
      if (event.type === 'system') {
        if (event.subtype === 'init') cwd = text(event.cwd)
        else if (event.subtype === 'task_started') running.set(event.task_id, { name: short(event.description), kind: event.task_type === 'local_agent' ? 'helper' : 'running', since: at })
        else if (event.subtype === 'thinking_tokens') thinking = Number(event.estimated_tokens) || 0
        else if (event.subtype === 'task_notification') running.delete(event.task_id)
        return []
      }
      if (!event.parent_tool_use_id) thinking = 0
      const blocks = event.message?.content
      if (!Array.isArray(blocks) || (event.type !== 'assistant' && event.type !== 'user')) return []
      const who = event.parent_tool_use_id ? names.get(event.parent_tool_use_id) ?? (short(event.task_description) || 'helper') : null
      const step = (kind: Step['kind'], said: unknown): Step => ({ kind, text: text(said), at, who })
      return blocks.flatMap((b: any): Step[] => {
        if (b?.type === 'tool_result') {
          if (unanswered.delete(b.tool_use_id)) return []
          const parts = Array.isArray(b.content) ? b.content : [{ type: 'text', text: b.content }]
          return [step(b.is_error ? 'error' : 'output', parts.map((p: any) => (p?.type === 'image' ? '[a picture]' : text(p?.text))).join('\n'))]
        }
        if (event.type === 'user') return [] // the prompts windlass and the worker wrote
        if (b?.type === 'text') return [step('says', b.text)]
        if (b?.type === 'thinking') {
          const seconds = Math.round(event.thinking_duration_ms / 1000)
          return [step('thinks', text(b.thinking).trim() || (seconds >= 3 ? `thought for ${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}` : ''))]
        }
        if (b?.type !== 'tool_use') return []
        const input = b.input ?? {}
        const name = text(b.name)
        if (name === 'Agent' || name === 'Task') names.set(b.id, short(input.description) || 'helper')
        if (['Agent', 'Task', 'SubagentHandback', 'StructuredOutput'].includes(name)) unanswered.add(b.id)
        return [name === 'SubagentHandback' ? step('says', input.message) : step('does', inFull(name, input, cwd))]
      })
    },
  }
}
