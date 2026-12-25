import { sessionId, CREDITS } from './safety.ts'
// Everything windlass knows about the Codex CLI: how to start it and how to read its log.
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { eachLine, errTail, withStderr } from './claude.ts'
import { isObject, isResult, MAX_ACTIVITY, resolveCommand, short } from './generic.ts'
import { resultSchema } from './prompts.ts'
import { WindlassError } from './types.ts'
import type { Agent, Helper, RunReport, Step } from './types.ts'

const AUTH_FAILED = /unauthorized|\(401\)|not (?:logged|signed) in|(?:log|sign) ?out and sign in|token could not be refreshed|please (?:log|sign) ?in|(?:invalid|incorrect) api key/i
const USAGE_LIMIT = /usage limit|rate[ _-]?limit|too many requests|\b429\b|insufficient_quota|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota/i
const ZONED_TIME = /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/

/**
 * The captain's Windows sandbox mode. --ignore-user-config drops it, and without one Codex is
 * read-only on Windows. Nothing else is read from their config.
 */
function windowsSandbox(env: NodeJS.ProcessEnv): string {
  let config = ''
  try {
    config = readFileSync(join(env.CODEX_HOME || join(env.USERPROFILE || homedir(), '.codex'), 'config.toml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let table = ''
  for (const line of config.split('\n')) {
    table = /^\s*\[([^\]]*)\]/.exec(line)?.[1].trim() ?? table
    const mode = table === 'windows' && /^\s*sandbox\s*=\s*["'](elevated|unelevated|mxc)["']/.exec(line)?.[1]
    if (mode) return mode
  }
  return 'unelevated'
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function describe(item: any): string {
  switch (item.type) {
    case 'command_execution': return `ran ${short(item.command)}`
    case 'file_change': return short(`edited ${(item.changes ?? []).map((c: any) => c.path).join(', ')}`)
    case 'mcp_tool_call': return `used ${short(`${item.server}.${item.tool}`)}`
    case 'web_search': return `searched for ${short(item.query)}`
    case 'agent_message': {
      const said = parseJson(item.text)
      return isResult(said) ? `reported ${said.status}` : short(item.text)
    }
    default: return ''
  }
}

function finish(message: string | null, failure: string | null): NonNullable<RunReport['result']> {
  const out = failure === null && message !== null ? parseJson(message) : null
  if (isResult(out)) {
    return { ok: true, ...out, question: out.question ?? null, report: out.report ?? null, denials: [], error: null, authFailed: false }
  }
  const error = failure
    ?? (message === null ? 'the turn completed without a final message' : `the final message is not the result object: ${message.slice(0, 2000)}`)
  return {
    ok: false, status: 'failed', summary: '', question: null, report: null,
    ...(failure !== null && CREDITS.test(failure) ? { creditsFailed: true } : {}),
    denials: [], error, authFailed: failure !== null && (AUTH_FAILED.test(failure) || CREDITS.test(failure)),
  }
}

function read(logPath: string, alive = false): RunReport {
  const report: RunReport = { sessionId: null, costUsd: 0, result: null, usage: null, activity: [] }
  let message: string | null = null
  let events = false
  let turnFailed = false

  eachLine(logPath, (line) => {
    const event = parseJson(line)
    if (!isObject(event)) return
    events = true
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') report.sessionId = sessionId(event.thread_id)
    else if (event.type === 'turn.started') {
      message = null
      report.result = null
      turnFailed = false
    } else if (event.type === 'item.completed' && isObject(event.item)) {
      if (event.item.type === 'agent_message' && typeof event.item.text === 'string') message = event.item.text
      const said = describe(event.item)
      if (said) report.activity.push(said)
      if (report.activity.length > MAX_ACTIVITY) report.activity.shift()
    } else if (event.type === 'turn.completed') {
      report.result = finish(message, null)
      turnFailed = false
    }
    // top-level "error" events include retries that may still succeed: only turn.failed is final
    else if (event.type === 'turn.failed') {
      const failure = event.error?.status === 402 ? 'HTTP 402' : String(event.error?.message ?? 'turn failed')
      report.result = finish(message, failure)
      turnFailed = true
      if (!CREDITS.test(failure) && USAGE_LIMIT.test(failure)) {
        const time = Date.parse(ZONED_TIME.exec(failure)?.[0] ?? '')
        report.usage = { limited: true, utilization: 1, resetsAt: Number.isNaN(time) ? null : time }
      }
    }
  }, alive)
  // Once there are events only a failed turn lets stderr in: until then the turn may still be retrying,
  // and one that completed was signed in.
  return !events || turnFailed ? withStderr(report, errTail(logPath), AUTH_FAILED, USAGE_LIMIT) : report
}

function follow(): { steps(event: any): Step[]; helpers(): Helper[] } {
  const running = new Map<string, Helper>()
  return {
    helpers: () => [...running.values()],
    steps({ type, item }) {
      if (!isObject(item)) return []
      if (type === 'item.started' && item.type === 'command_execution') running.set(item.id, { name: short(item.command), kind: 'running', since: null })
      if (type !== 'item.completed') return []
      running.delete(item.id)
      const step = (kind: Step['kind'], text: unknown): Step => ({ kind, text: typeof text === 'string' ? text : '', at: null, who: null })
      if (item.type === 'reasoning') return [step('thinks', item.text)]
      if (item.type === 'command_execution') return [step('does', `$ ${item.command}`), step(item.exit_code ? 'error' : 'output', item.aggregated_output)]
      if (item.type !== 'agent_message') return [step('does', describe(item))]
      const said = parseJson(item.text)
      return [isResult(said) ? step('does', `reported ${said.status}: ${said.summary}`) : step('says', item.text)]
    },
  }
}

export const codex: Agent = {
  name: 'codex',
  launch(o) {
    const program = resolveCommand(o.env.WINDLASS_CODEX || 'codex', o.env)
    if (!program) throw new WindlassError('codex was not found: install it, or set WINDLASS_CODEX to its .exe or .js file')
    const scout = o.task.kind === 'scout'
    const schema = join(o.runDir, 'result-schema.json')
    writeFileSync(schema, JSON.stringify(resultSchema))
    // through -c because `exec resume` has no --sandbox flag
    const config = [
      'approval_policy="never"',
      `sandbox_mode="${scout ? 'read-only' : 'workspace-write'}"`,
      ...(o.project.fullProfile ? [] : [`windows.sandbox="${windowsSandbox(o.env)}"`]),
    ]
    const args = [
      ...program.args,
      'exec', ...(o.resume ? ['resume'] : []), '--json',
      ...(o.project.fullProfile ? [] : ['--ignore-user-config']),
      ...config.flatMap((c) => ['-c', c]),
      ...(o.model ? ['-m', o.model] : []),
      '--output-schema', schema,
      ...(o.resume ? [o.sessionId] : []),
      '-',
    ]
    return { command: program.command, args, env: o.env, stdin: o.prompt }
  },
  read,
  follow,
  endEvent: true,
  // its sandbox denies every write to .git
  commits: false,
  signIn: 'codex login',
}
