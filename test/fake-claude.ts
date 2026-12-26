// Stand-in for `claude -p` in tests. Behaviour comes from a line `FAKE: {json}` in the prompt.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

interface Options {
  files?: Record<string, string>; commit?: boolean; leaveDirty?: boolean; sleepMs?: number
  status?: string; summary?: string; question?: string; report?: string
  crash?: boolean; crashOnce?: boolean; limited?: boolean; resetsInMs?: number; costUsd?: number
  /** Utilization by window name, and how long to stay alive after reporting it. */
  usage?: Record<string, number>; lingerMs?: number
  /** Transcript events to print as soon as it starts. */
  events?: object[]
}

const argv = process.argv.slice(2)
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const resume = flag('--resume') !== undefined
const sessionId = flag('--resume') ?? flag('--session-id') ?? 'fake-session'
const prompt = readFileSync(0, 'utf8')
const cwd = process.cwd()

const dir = process.env.WINDLASS_FAKE_DIR
let previous: { options: Options; resetsAt?: number } | null = null
if (dir) {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify({ sessionId, pid: process.pid, resume, cwd, start: Date.now() })}\n`)
  try {
    previous = JSON.parse(readFileSync(join(dir, `${sessionId}.json`), 'utf8'))
  } catch {}
}

const line = [...prompt.matchAll(/^(?:\| )?FAKE:\s*(\{.*\})\s*$/gm)].at(-1)?.[1]
const options: Options = line ? JSON.parse(line) : (resume && previous?.options) || {}
// A reused limit keeps its original reset time, so the session works again once that has passed.
const resetsAt = options.limited ? ((!line && previous?.resetsAt) || Date.now() + (options.resetsInMs ?? 60_000)) : undefined
// saved before sleeping or crashing, so it survives a kill
if (dir) writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify({ options, resetsAt }))

// writeSync: exiting must not lose lines
const emit = (event: object) => writeSync(1, `${JSON.stringify({ ...event, session_id: sessionId })}\n`)
emit({ type: 'system', subtype: 'init', cwd, model: flag('--model') ?? 'fake', permissionMode: 'auto', claude_code_version: '2.1.358' })

for (const event of options.events ?? []) emit(event)
await new Promise((done) => setTimeout(done, options.sleepMs ?? 0))
if (options.crash || (options.crashOnce && !previous)) process.exit(1)

const limited = resetsAt !== undefined && Date.now() < resetsAt
const seconds = Math.ceil((limited ? resetsAt! : Date.now() + 3_600_000) / 1000)
const window = { utilization: limited ? 1 : 0.1, resetsAt: seconds, status: limited ? 'rejected' : 'allowed' }
emit({ type: 'rate_limit_event', rate_limit_info: { status: window.status, resetsAt: seconds, rateLimitType: 'five_hour', unifiedWindows: options.usage
  ? Object.fromEntries(Object.entries(options.usage).map(([name, utilization]) => [name, { ...window, utilization }]))
  : { five_hour: window } } })
await new Promise((done) => setTimeout(done, options.lingerMs ?? 0))

const result = (fields: object) =>
  emit({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: options.costUsd ?? 0.01, permission_denials: [], ...fields })

if (limited) {
  result({ is_error: true, api_error_status: 429, result: 'Claude AI usage limit reached' })
  process.exit(1)
}

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@example.invalid', ...args], { encoding: 'utf8', windowsHide: true })
const write = (name: string, content: string) => {
  mkdirSync(dirname(join(cwd, name)), { recursive: true })
  writeFileSync(join(cwd, name), content)
}

const files = Object.entries(options.files ?? {})
for (const [name, content] of files) write(name, content)
if (files.length && options.commit !== false) {
  const names = files.map(([name]) => name)
  git('add', '--', ...names)
  // a resumed session rewrites the same content: nothing to commit then
  if (git('diff', '--cached', '--name-only').trim()) git('commit', '-q', '-m', `fake: ${names.join(', ')}`)
}
if (options.leaveDirty) write('fake-dirty.txt', 'left behind\n')

const output = {
  status: options.status ?? 'done',
  summary: options.summary ?? 'fake done',
  question: options.question ?? null,
  report: options.report ?? null,
}
result({ result: JSON.stringify(output), structured_output: output })
