import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { agentFor, agentNames, parseModel } from '../src/agents.ts'
import { codex } from '../src/codex.ts'
import { genericAgent, resolveCommand } from '../src/generic.ts'
import { resultSchema } from '../src/prompts.ts'
import { WindlassError } from '../src/types.ts'
import type { Agent, Project, Task } from '../src/types.ts'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures-agents/${name}`, import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'windlass agents-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

let n = 0
const dir = () => {
  const path = join(tmp, `${n++}`)
  mkdirSync(path)
  return path
}
const file = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}
const log = (...lines: unknown[]) =>
  file(join(dir(), 'run.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'))

const clone = dir()
const project: Project = { name: 'demo', path: clone, base: 'main', check: null, setup: null, delivery: 'local', autoLand: false, fullProfile: false }
const task = { id: 't1', kind: 'code', title: 'Add a flag', brief: 'Add --dry-run.' } as Task
const script = file(join(tmp, 'cli.js'), '')

type Options = Parameters<Agent['launch']>[0]
const options = (over: Partial<Options> = {}): Options => ({
  task, project, model: '', prompt: 'Do the thing.', sessionId: 'sid-1', resume: false,
  budgetUsd: 10, env: { WINDLASS_CODEX: script, CODEX_HOME: tmp }, runDir: dir(), ...over,
})

const done = { status: 'done', summary: 'added it', question: null, report: null }
const DONE = JSON.stringify(done)

/** The -c settings of a codex command line. */
const config = (args: string[]) => args.filter((_, i) => args[i - 1] === '-c')

// codex launch

test('codex runs headless with the prompt on stdin and the schema in the run folder', () => {
  const o = options()
  const l = codex.launch(o)
  const schema = join(o.runDir, 'result-schema.json')
  assert.equal(l.command, process.execPath)
  assert.deepEqual(l.args.slice(0, 4), [script, 'exec', '--json', '--ignore-user-config'])
  assert.deepEqual(l.args.slice(-3), ['--output-schema', schema, '-'])
  assert.deepEqual(JSON.parse(readFileSync(schema, 'utf8')), resultSchema)
  assert.deepEqual(config(l.args), ['approval_policy="never"', 'sandbox_mode="workspace-write"', 'windows.sandbox="unelevated"'])
  assert.equal(l.stdin, 'Do the thing.')
  assert.ok(!l.args.includes('-m'))
})

test('codex resumes the reported session, passes a model and can load the user profile', () => {
  const l = codex.launch(options({ resume: true, model: 'gpt-x', project: { ...project, fullProfile: true } }))
  assert.deepEqual(l.args.slice(1, 4), ['exec', 'resume', '--json'])
  assert.deepEqual(l.args.slice(-2), ['sid-1', '-'])
  assert.equal(l.args[l.args.indexOf('-m') + 1], 'gpt-x')
  assert.ok(!l.args.includes('--ignore-user-config'))
})

test('a codex scout is read-only', () => {
  const l = codex.launch(options({ task: { ...task, kind: 'scout' } }))
  assert.deepEqual(config(l.args), ['approval_policy="never"', 'sandbox_mode="read-only"', 'windows.sandbox="unelevated"'])
})

test('codex gets the captain\'s Windows sandbox mode, and only that', () => {
  const codexHome = dir()
  const mode = (toml: string, over: Partial<Project> = {}) => {
    file(join(codexHome, 'config.toml'), toml)
    const l = codex.launch(options({ env: { WINDLASS_CODEX: script, CODEX_HOME: codexHome }, project: { ...project, ...over } }))
    return config(l.args).filter((c) => c.startsWith('windows.'))
  }
  assert.deepEqual(mode('model = "x"\r\n[windows]\r\nsandbox = "elevated"\r\n[tui]\r\n'), ['windows.sandbox="elevated"'])
  assert.deepEqual(mode('[windows]\nsandbox = "mxc"\n'), ['windows.sandbox="mxc"'])
  assert.deepEqual(mode('[other]\nsandbox = "elevated"\n[windows]\nsandbox = "off"\n'), ['windows.sandbox="unelevated"'])
  assert.deepEqual(mode('[windows]\nsandbox = "elevated"\n', { fullProfile: true }), [])
})

test('codex installed by npm is run through node, not its shim', { skip: process.platform !== 'win32' }, () => {
  const bin = dir()
  const js = file(join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '')
  file(join(bin, 'codex'), '#!/bin/sh\n')
  file(join(bin, 'codex.cmd'), [
    '@ECHO off', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
    'endLocal & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*', '',
  ].join('\r\n'))
  const l = codex.launch(options({ env: { Path: bin, CODEX_HOME: bin } }))
  assert.equal(l.command, process.execPath)
  assert.equal(l.args[0].toLowerCase(), js.toLowerCase())
  assert.equal(l.args[1], 'exec')

  const exe = file(join(dir(), 'codex.exe'), '')
  assert.equal(codex.launch(options({ env: { PATH: dirname(exe) } })).command.toLowerCase(), exe.toLowerCase())
})

test('a batch file that is not an npm shim is refused, and a missing command reported', { skip: process.platform !== 'win32' }, () => {
  const bin = dir()
  file(join(bin, 'codex.cmd'), '@echo off\r\nsomething.exe %*\r\n')
  assert.throws(() => codex.launch(options({ env: { PATH: bin } })), WindlassError)
  assert.throws(() => codex.launch(options({ env: { PATH: dir() } })), WindlassError)
})

// codex read

const started = [{ type: 'thread.started', thread_id: 'thread-1234567890' }, { type: 'turn.started' }]
const item = (fields: object) => ({ type: 'item.completed', item: { id: 'item_0', ...fields } })
const completed = { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } }
const failed = (message: string) => ({ type: 'turn.failed', error: { message } })

test('codex: the recorded sign-in failure', () => {
  const r = codex.read(fixture('codex-auth-failed.jsonl'))
  assert.equal(r.sessionId, '01a2ad32-397d-71a0-aaf7-c07f677f9c92')
  assert.equal(r.result?.ok, false)
  assert.equal(r.result?.authFailed, true)
  assert.match(r.result!.error!, /401/)
  assert.equal(r.usage, null)
  assert.equal(r.costUsd, 0)
})

test('codex: a success takes the last message of the turn', () => {
  const r = codex.read(log(
    ...started,
    item({ type: 'agent_message', text: 'Looking around.' }),
    item({ type: 'command_execution', command: 'npm test', aggregated_output: '', exit_code: 0, status: 'completed' }),
    item({ type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }], status: 'completed' }),
    item({ type: 'agent_message', text: DONE }),
    completed,
  ))
  assert.deepEqual(r.result, { ok: true, ...done, denials: [], error: null, authFailed: false })
  assert.equal(r.sessionId, 'thread-1234567890')
  assert.deepEqual(r.activity, ['Looking around.', 'ran npm test', 'edited a.ts', 'reported done'])
})

test('codex: no terminal event means no result yet', () => {
  const r = codex.read(log(...started, item({ type: 'agent_message', text: DONE }), { type: 'error', message: 'Reconnecting... 2/5' }))
  assert.equal(r.result, null)
  assert.equal(codex.read(join(tmp, 'absent.jsonl')).result, null)
})

test('codex: a missing or invalid final message is not ok', () => {
  for (const items of [[], [item({ type: 'agent_message', text: 'All done!' })], [item({ type: 'agent_message', text: '{"status":"done"}' })]]) {
    const r = codex.read(log(...started, ...items, completed))
    assert.equal(r.result?.ok, false)
    assert.equal(r.result?.authFailed, false)
    assert.ok(r.result?.error)
  }
})

test('codex: a usage limit is flagged, with a reset time only when stated in full', () => {
  const vague = codex.read(log(...started, failed("You've hit your usage limit. Try again in 3 hours.")))
  assert.deepEqual(vague.usage, { limited: true, utilization: 1, resetsAt: null })
  assert.equal(vague.result?.authFailed, false)
  const exact = codex.read(log(...started, failed('Usage limit reached, resets 2026-12-26T08:00:00Z')))
  assert.equal(exact.usage?.resetsAt, Date.UTC(2026, 11, 26, 8))
  assert.equal(codex.read(log(...started, failed('model not found'))).usage, null)
})

test('the built-ins with an end event say so', () => {
  assert.equal(agentFor('claude', dir()).endEvent, true)
  assert.equal(codex.endEvent, true)
  assert.ok(!agentFor('grok', dir()).endEvent)
})

const beside = (path: string, stderr: string) => {
  file(join(dirname(path), 'err.txt'), stderr)
  return path
}
const fixtureCopy = (name: string) => file(join(dir(), 'out.jsonl'), readFileSync(fixture(name), 'utf8'))
const recorded = readFileSync(fixture('codex-auth-failed.err'), 'utf8')

test('codex: the recorded stderr explains a run that never started', () => {
  const r = codex.read(beside(log(''), recorded))
  assert.equal(r.result?.ok, false)
  assert.equal(r.result?.authFailed, true)
  assert.match(r.result!.error!, /sign in again/)
})

test('codex: stderr adds to a failed turn, and never spoils a good one or ends a working one', () => {
  const failure = codex.read(beside(log(...started, failed('stream disconnected')), recorded))
  assert.equal(failure.result?.authFailed, true)
  assert.match(failure.result!.error!, /stream disconnected[\s\S]*sign in again/)
  const good = codex.read(beside(log(...started, item({ type: 'agent_message', text: DONE }), completed), recorded))
  assert.deepEqual(good.result, { ok: true, ...done, denials: [], error: null, authFailed: false })
  assert.equal(codex.read(beside(log(...started, item({ type: 'command_execution', command: 'ls' })), recorded)).result, null)
  assert.equal(codex.read(beside(log(''), 'warning: slow disk')).result, null)
  const retrying = readFileSync(fixture('codex-auth-failed.jsonl'), 'utf8').split('\n').slice(0, 3)
  assert.equal(codex.read(beside(log(...retrying), recorded)).result, null)
  const chatty = codex.read(beside(log(...started, item({ type: 'agent_message', text: 'All done!' }), completed), recorded))
  assert.equal(chatty.result?.ok, false)
  assert.equal(chatty.result?.authFailed, false)
})

test('codex: a long log keeps only the latest activity', () => {
  const many = Array.from({ length: 500 }, (_, i) => item({ type: 'command_execution', command: `step ${i}` }))
  const r = codex.read(log(...started, ...many))
  assert.equal(r.activity.length, 200)
  assert.equal(r.activity.at(-1), 'ran step 499')
})

// generic launch

const spec = {
  command: script,
  args: ['go', '-s', '{sessionId}', '{modelArgs}', '-f', '{promptFile}', '{prompt}'],
  resumeArgs: ['again', '{sessionId}', '{modelArgs}', '{prompt}'],
  modelArgs: ['--model', '{model}'],
  noModelArgs: ['--auto-model'],
}

test('generic: placeholders are filled and the full prompt goes to a file and stdin', () => {
  const o = options({ env: {}, prompt: 'Line one\nLine two' })
  const l = genericAgent('x', spec).launch(o)
  const promptFile = join(o.runDir, 'prompt.md')
  assert.equal(l.command, process.execPath)
  assert.deepEqual(l.args.slice(0, -1), [script, 'go', '-s', 'sid-1', '--auto-model', '-f', promptFile])
  const short = l.args.at(-1)!
  assert.ok(short.includes(promptFile) && !short.includes('\n') && !short.includes('Line one'))
  assert.equal(readFileSync(promptFile, 'utf8'), l.stdin)
  assert.ok(l.stdin.includes('Line one\nLine two'))
  assert.ok(l.stdin.includes(JSON.stringify(resultSchema)))
  assert.ok(!l.stdin.includes(task.brief))
})

test('generic: resume uses resumeArgs and the model args only with a model', () => {
  const l = genericAgent('x', spec).launch(options({ env: {}, resume: true, model: 'm1' }))
  assert.deepEqual(l.args.slice(1, -1), ['again', 'sid-1', '--model', 'm1'])
})

test('generic: a CLI that cannot resume is told the task again', () => {
  const l = genericAgent('x', { command: script, args: ['{prompt}'] }).launch(options({ env: {}, resume: true }))
  assert.ok(l.stdin.includes(task.title) && l.stdin.includes(task.brief) && l.stdin.includes('Do the thing.'))
})

// generic read

const read = genericAgent('x', spec).read
const result = (path: string) => read(path).result

test('generic: finds the result in every output shape', () => {
  const half = [DONE.slice(0, 25), DONE.slice(25)]
  const shapes: Record<string, string> = {
    'plain text': log('Working...', 'Done. Here you go:', DONE),
    'code fence': log('All good.', '```json', JSON.stringify(done, null, 2), '```'),
    'one object': log(JSON.stringify(done, null, 2)),
    'inside a string': log(JSON.stringify({ text: `Finished.\n${DONE}`, stopReason: 'end' }, null, 2)),
    'deep inside a string': log({ type: 'a', data: { messages: [{ body: JSON.stringify({ reply: DONE }) }] } }),
    'pretty object with an empty one inside': log(JSON.stringify({ items: [{}], text: DONE }, null, 2)),
    'pretty object after noise': log('warning: {not json', JSON.stringify({ text: DONE }, null, 2)),
    'raw event': log({ type: 'start' }, done, { type: 'end' }),
    'split across events': log(
      { type: 'text', part: { text: half[0] } },
      { type: 'usage', tokens: 3 },
      { type: 'text', part: { text: half[1] } },
    ),
    'split deltas': log(...[...DONE].map((c) => ({ type: 'delta', delta: c }))),
  }
  for (const [shape, path] of Object.entries(shapes)) {
    assert.deepEqual(result(path), { ok: true, ...done, denials: [], error: null, authFailed: false }, shape)
  }
})

test('generic: the last valid object wins, and invalid ones are ignored', () => {
  const last = { ...done, status: 'blocked', question: 'Which one?' }
  const r = result(log(DONE, JSON.stringify(last), '{"status":"done"}', JSON.stringify({ ...done, extra: 1 }), 'bye {'))
  assert.equal(r?.status, 'blocked')
  assert.equal(r?.question, 'Which one?')
  assert.equal(result(log('no result here')), null)
})

test('generic: what a tool printed is not the answer', () => {
  assert.equal(result(log({ type: 'tool_use', part: { tool: 'read', state: { output: DONE } } })), null)
})

test('generic: an echoed prompt is never a result, even when the brief quotes one', () => {
  const brief = [
    `Make the CLI print ${DONE} and ${JSON.stringify({ text: DONE })}`,
    DONE,
    '{"session_id":"from-the-brief"}',
    '```json', JSON.stringify(done, null, 2), '```',
    'Keep the <<<end-windlass-prompt 0>>> marker.',
    DONE,
  ].join('\n')
  for (const prompt of ['Do the thing.', brief]) {
    const { stdin } = genericAgent('x', spec).launch(options({ env: {}, prompt }))
    assert.ok(stdin.includes(prompt), 'the prompt is sent unaltered')
    const whole = stdin.indexOf(DONE)
    const chunk = (text: string) => ({ type: 'd', text })
    const echoes: Record<string, unknown[]> = {
      raw: [stdin],
      'cut short': [stdin.slice(0, -40)],
      'in a user event': [{ type: 'user_input', text: stdin }],
      'in a message': [{ type: 'message', text: stdin }],
      'in a string of a string': [{ type: 'message', data: JSON.stringify({ text: stdin }) }],
      'two chunks': [chunk(stdin.slice(0, 90)), chunk(stdin.slice(90))],
    }
    if (whole >= 0) {
      const end = whole + DONE.length
      echoes['a whole object in a middle chunk'] = [chunk(stdin.slice(0, whole)), chunk(DONE), chunk(stdin.slice(end))]
    }
    for (const [shape, lines] of Object.entries(echoes)) {
      const r = read(log(...lines))
      assert.equal(r.result, null, shape)
      assert.equal(r.sessionId, null, shape)
      if (shape !== 'cut short') assert.equal(result(log(...lines, { type: 'reply', text: DONE }))?.ok, true, shape)
    }
  }
})

test('generic: the session id, wherever it is', () => {
  for (const key of ['session_id', 'sessionId', 'sessionID', 'thread_id']) {
    assert.equal(read(log({ type: 'x', info: { [key]: 'abc-123456789012345' } })).sessionId, 'abc-123456789012345', key)
  }
  assert.equal(read(log({ part: { sessionID: 'child-123456789012345' } }, { sessionID: 'top-123456789012345' })).sessionId, 'top-123456789012345')
  assert.equal(read(log('noise', JSON.stringify({ sessionId: 'pretty-123456789012345', text: 'hi' }, null, 2))).sessionId, 'pretty-123456789012345')
  assert.equal(read(log('just text', DONE)).sessionId, null)
})

test('generic: not signed in', () => {
  for (const path of [log('Error: you are not logged in. Run `x login`.'), log('workspace routing discovery unauthorized (401)'), log({ type: 'error', error: { message: '401 Unauthorized' } })]) {
    assert.equal(result(path)?.authFailed, true)
    assert.equal(result(path)?.ok, false)
    assert.equal(read(path).usage, null)
  }
})

test('credit failures pause the agent instead of waiting for a rate limit', () => {
  for (const message of ['HTTP 402', 'run out of credits', 'spending limit', 'insufficient_quota']) {
    for (const result of [read(log({ type: 'error', message })), codex.read(log(...started, failed(message)))]) {
      assert.equal(result.result?.creditsFailed, true, message)
      assert.equal(result.usage, null, message)
    }
  }
})

test('generic: out of quota', () => {
  const r = read(log({ type: 'error', message: 'You have exceeded your current quota' }))
  assert.deepEqual(r.usage, { limited: true, utilization: 1, resetsAt: null })
  assert.equal(r.result?.authFailed, false)
})

test('generic: talk about signing in or quotas is not a failure', () => {
  const { stdin } = genericAgent('x', spec).launch(options({ env: {}, prompt: 'Fix the "not logged in" and "quota exceeded" errors.' }))
  for (const path of [log(stdin), log({ type: 'text', text: 'I handled the not logged in case.' })]) {
    assert.equal(result(path), null)
    assert.equal(read(path).usage, null)
  }
})

test('generic: stderr explains a run with no result, but not a good one', () => {
  const r = read(beside(log(''), recorded))
  assert.equal(r.result?.authFailed, true)
  assert.equal(read(beside(log(''), 'error: quota exceeded')).usage?.limited, true)
  assert.equal(result(beside(log(DONE), recorded))?.ok, true)
  assert.equal(result(beside(log(''), 'warning: slow disk')), null)
})

test('generic: an echo longer than any buffer stays ignored', () => {
  const prompt = `Fix "quota exceeded".\n${'filler line\n'.repeat(250_000)}${DONE}`
  const { stdin } = genericAgent('x', spec).launch(options({ env: {}, prompt }))
  const chunks = Array.from({ length: Math.ceil(stdin.length / 100_000) }, (_, i) => ({ type: 'd', text: stdin.slice(i * 100_000, (i + 1) * 100_000) }))
  for (const path of [log(stdin), log(...chunks), beside(log(''), stdin)]) {
    assert.equal(result(path), null)
    assert.equal(read(path).usage, null)
  }
  assert.equal(result(log(...chunks, { type: 'd', text: DONE }))?.ok, true)
  assert.equal(result(log(stdin, DONE))?.ok, true)
})

test('opencode that died before naming its session reports none', () => {
  // as recorded, except question and report added to the answer: the recorded ask did not request them
  const opencode = agentFor('opencode', dir())
  for (const path of [log(''), beside(log(''), 'crashed'), log({ type: 'step_start' })]) {
    assert.equal(opencode.read(path).sessionId, null)
  }
})

// agents

const home = (agents: unknown) => {
  const path = dir()
  file(join(path, 'agents.json'), typeof agents === 'string' ? agents : JSON.stringify(agents))
  return path
}

test('parseModel splits at the first colon', () => {
  assert.deepEqual(parseModel('codex'), { agent: 'codex', model: '' })
  assert.deepEqual(parseModel('opencode:ollama/llama3:8b'), { agent: 'opencode', model: 'ollama/llama3:8b' })
})

test('the built-in agents', () => {
  const empty = dir()
  for (const name of ['claude', 'codex', 'grok', 'opencode', 'agy', 'gemini']) assert.equal(agentFor(`${name}:m`, empty).name, name)
  const listed = agentNames(empty)
  assert.deepEqual(listed.map((a) => a.name), ['claude', 'codex', 'grok', 'opencode', 'agy', 'gemini'])
  assert.deepEqual(listed.map((a) => agentFor(a.name, empty).signIn),
    ['claude', 'codex login', 'grok login', 'opencode auth login', 'agy login', 'gemini'])
  assert.deepEqual(listed.map((a) => agentFor(a.name, empty).commits !== false), [true, false, true, true, false, false])
})

test('the preset command lines', () => {
  const bin = dir()
  for (const name of ['grok', 'opencode', 'agy', 'gemini']) file(join(bin, process.platform === 'win32' ? `${name}.exe` : name), '')
  const launch = (name: string, over: Partial<Options> = {}) => {
    const o = options({ env: { PATH: bin }, ...over })
    const l = agentFor(name, dir()).launch(o)
    const args = l.args.map((a) => (a.includes('prompt.md') ? 'PROMPT' : a === o.runDir ? 'RUNDIR' : a))
    return { ...l, args }
  }
  const grok = ['--no-auto-update', '--prompt-file', 'PROMPT', '--output-format', 'json', '--permission-mode', 'auto']
  assert.deepEqual(launch('grok', { model: 'g' }).args, ['-s', 'sid-1', ...grok, '-m', 'g'])
  assert.deepEqual(launch('grok', { resume: true }).args, ['-r', 'sid-1', ...grok])
  // The message must not name a file: opencode may not open it, and ends the run when refused.
  const say = 'Follow the instructions that come after this message.'
  const opencode = ['run', '--format', 'json', '--title', 'PROMPT']
  assert.deepEqual(launch('opencode').args, [...opencode, say])
  assert.deepEqual(launch('opencode', { resume: true, model: 'a/b:c' }).args,
    [...opencode, '--model', 'a/b:c', '-s', 'sid-1', say])
  const agy = ['--mode', 'accept-edits', '--no-server', '--output-format', 'json']
  assert.deepEqual(launch('agy').args, [...agy, '-p', 'PROMPT'])
  assert.deepEqual(launch('agy', { resume: true, model: 'm' }).args, ['--conversation', 'sid-1', ...agy, '--model', 'm', '-p', 'PROMPT'])
  const gemini = launch('gemini', { resume: true })
  assert.deepEqual(gemini.args, ['-p', 'PROMPT', '-o', 'json', '--approval-mode', 'auto_edit', '--skip-trust',
    '--include-directories', 'RUNDIR', '--resume', 'sid-1'])
  assert.equal(gemini.env.NO_BROWSER, 'true')
  assert.equal(gemini.env.PATH, bin)
  assert.equal(gemini.stdin, '')
})

test('a model may hold slashes and colons', () => {
  assert.deepEqual(parseModel('opencode:ollama/llama3:8b'), { agent: 'opencode', model: 'ollama/llama3:8b' })
})

test('the real OpenCode and Antigravity logs', () => {
  const opencode = agentFor('opencode', dir()).read(fixture('opencode-done.jsonl'))
  assert.equal(opencode.result?.ok, true)
  assert.equal(opencode.result?.summary, "Created hello.txt containing 'hi' in the current folder.")
  assert.equal(opencode.sessionId, 'ses_fixture00001')

  const agy = agentFor('agy', dir())
  const refused = agy.read(beside(fixtureCopy('agy-refused.json'), readFileSync(fixture('agy-refused.err'), 'utf8')))
  assert.equal(refused.result?.ok, false)
  assert.equal(refused.result?.authFailed, false)
  assert.match(refused.result!.error!, /^no structured output: a command was refused \(command Bash\)/)
  assert.equal(refused.sessionId, '8fdb5939-7f0e-43da-80ca-7ed26a087879')
  assert.ok(refused.activity.length > 0, 'so that the conversation is resumed')
})

test('the real Grok log: the answer follows prose, and its drafts in "thought" do not count', () => {
  const r = agentFor('grok', dir()).read(fixtureCopy('grok-done.json'))
  assert.equal(r.result?.ok, true)
  assert.match(r.result!.summary, /^Created src\/clamp\.js exporting.*886fece/)
  assert.deepEqual([r.result!.question, r.result!.report], [null, null])
  assert.equal(r.sessionId, 'grok-session-1234')
  const stopped = log({ text: DONE, stopReason: 'max_tokens', sessionId: 's', requestId: 'r' })
  assert.equal(agentFor('grok', dir()).read(stopped).result?.ok, false)
})

test('antigravity: only SUCCESS is ok, and signed out is said', () => {
  const agy = agentFor('agy', dir())
  const out = (fields: object) => agy.read(log({ conversation_id: 'c', response: DONE, status: 'SUCCESS', ...fields }))
  assert.equal(out({}).result?.ok, true)
  assert.equal(out({ status: 'CANCELED' }).result?.ok, false)
  assert.equal(out({ status: 'ERROR', response: '', error: 'authentication required' }).result?.authFailed, true)
})

test('the real words of a signed-out grok and gemini', () => {
  const grok = log({ type: 'error', message: 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code' })
  const gemini = log('', 'Opening authentication page in your browser. Do you want to continue? [Y/n]: ')
  assert.equal(agentFor('grok', dir()).read(grok).result?.authFailed, true)
  assert.equal(agentFor('gemini', dir()).read(gemini).result?.authFailed, true)
})

test('a command whose shim or package is gone is not installed', { skip: process.platform !== 'win32' }, () => {
  const stale = join(dir(), 'chocolatey')
  const stub = file(join(stale, 'bin', 'opencode.exe'), '')
  const npm = dir()
  const exe = join(npm, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')
  file(join(npm, 'opencode.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n')
  const path = [dirname(stub), npm].join(';')
  const found = () => resolveCommand('opencode', { PATH: path })?.command.toLowerCase()
  assert.equal(found(), stub.toLowerCase(), 'nothing better to offer')
  file(exe, '')
  assert.equal(found(), exe.toLowerCase())
  mkdirSync(join(stale, 'lib', 'opencode'), { recursive: true })
  assert.equal(found(), stub.toLowerCase(), 'a package that is there keeps its place')
  assert.equal(resolveCommand('opencode', { PATH: npm })?.command.toLowerCase(), exe.toLowerCase())
  rmSync(exe)
  assert.equal(resolveCommand('opencode', { PATH: npm }), null)
})

test('claude is wrapped as an agent', () => {
  const claude = agentFor('claude', dir())
  const l = claude.launch(options({ env: {}, model: 'sonnet' }))
  assert.equal(l.command, 'claude')
  assert.equal(l.stdin, 'Do the thing.')
  assert.equal(claude.read(join(tmp, 'absent.jsonl')).result, null)
})

test('an unknown agent lists the known ones', () => {
  const path = home({ mine: { command: 'mine', args: [] } })
  for (const name of ['nope', 'constructor']) {
    assert.throws(() => agentFor(name, path), (e) => e instanceof WindlassError && /claude, codex, grok, opencode, agy, gemini, mine/.test(e.message))
  }
})

test('agents.json errors name the bad field', () => {
  const cases: [unknown, RegExp][] = [
    ['{', /agents\.json/],
    [[], /object/],
    [{ a: 1 }, /"a" must be an object/],
    [{ a: { args: [] } }, /"a"\.command/],
    [{ a: { command: 'a' } }, /"a"\.args/],
    [{ a: { command: 'a', args: [1] } }, /"a"\.args/],
    [{ a: { command: 'a', args: [], resumeArgs: 'x' } }, /"a"\.resumeArgs/],
    [{ a: { command: 'a', args: [], note: 1 } }, /"a"\.note/],
    [{ a: { command: 'a', args: [], commits: 'no' } }, /"a"\.commits/],
    [{ a: { command: 'a', args: [], env: { X: 1 } } }, /"a"\.env/],
    [{ a: { command: 'a', args: [], resume: [] } }, /"a"\.resume is not/],
    [{ 'a:b': { command: 'a', args: [] } }, /a:b/],
    [{ codex: { command: 'a', args: [] } }, /"codex" is built in/],
  ]
  for (const [content, message] of cases) {
    const path = home(content)
    assert.throws(() => agentFor('a', path), (e) => e instanceof WindlassError && message.test(e.message), JSON.stringify(content))
    assert.equal(agentFor('claude', path).name, 'claude')
  }
})

test('agents.json overrides a preset', () => {
  const path = home({ grok: { command: script, args: ['mine'] } })
  assert.deepEqual(agentFor('grok', path).launch(options({ env: {} })).args, [resolve(script), 'mine'])
})

test('end to end: a CLI added only through agents.json', () => {
  const path = home({
    fake: { command: fixture('fake-cli.mjs'), args: ['{promptFile}', '{modelArgs}'], modelArgs: ['{model}'], note: 'stand-in' },
  })
  const agent = agentFor('fake:tiny', path)
  const l = agent.launch(options({ env: process.env, model: parseModel('fake:tiny').model }))
  const out = execFileSync(l.command, l.args, { env: l.env, input: l.stdin, encoding: 'utf8' })
  const r = agent.read(file(join(dir(), 'run.log'), out))
  assert.equal(r.result?.summary, 'ran with tiny')
  assert.equal(r.sessionId, 'fake-session-1234')
  assert.deepEqual(agentNames(path).at(-1), { name: 'fake', installed: true, note: 'stand-in' })
})
