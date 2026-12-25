import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readRun, workerLaunch } from '../src/claude.ts'
import { conflictPrompt, firstPrompt, resultSchema, steerPrompt } from '../src/prompts.ts'
import type { Project, Task } from '../src/types.ts'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}.jsonl`, import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'windlass-claude-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

let n = 0
// Events built here are constructed from the Agent SDK types, not recorded.
function log(...events: unknown[]): string {
  const path = join(tmp, `${n++}.jsonl`)
  writeFileSync(path, events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'))
  return path
}
const good = { type: 'result', subtype: 'success', is_error: false, structured_output: { status: 'done', summary: 's' } }

const project: Project = { name: 'demo', path: 'C:\\demo', base: 'main', check: 'npm test', setup: null, delivery: 'local', autoLand: false, fullProfile: false }
const task = { id: 't1', kind: 'code', title: 'Add a flag', brief: 'Add --dry-run.', model: 'claude:sonnet' } as Task
const launch = (over: Partial<Parameters<typeof workerLaunch>[0]> = {}) =>
  workerLaunch({ task, project, model: 'sonnet', prompt: 'SECRET-PROMPT', sessionId: 'sid-1', resume: false, budgetUsd: 10, env: { PATH: 'p' }, ...over })

/** Value following a flag. */
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]
const denied = (args: string[]) => args.slice(args.indexOf('--disallowedTools') + 1)

test('launches headless claude with the prompt on stdin only', () => {
  const l = launch()
  assert.equal(l.command, 'claude')
  assert.equal(l.stdin, 'SECRET-PROMPT')
  assert.ok(!l.args.some((a) => a.includes('SECRET-PROMPT')))
  assert.ok(l.args.includes('-p') && l.args.includes('--verbose'))
  assert.equal(flag(l.args, '--output-format'), 'stream-json')
  assert.equal(flag(l.args, '--model'), 'sonnet')
  assert.equal(flag(l.args, '--permission-mode'), 'auto')
  assert.deepEqual(JSON.parse(flag(l.args, '--settings')!), { showThinkingSummaries: true })
  assert.equal(flag(l.args, '--session-id'), 'sid-1')
  assert.equal(flag(l.args, '--max-budget-usd'), '10')
  assert.equal(flag(l.args, '--setting-sources'), 'project,local')
  assert.ok(l.args.includes('--strict-mcp-config'))
  assert.deepEqual(JSON.parse(flag(l.args, '--json-schema')), resultSchema)
  assert.ok(!launch({ model: '' }).args.includes('--model'))
})

test('the result schema is strict enough for every agent', () => {
  assert.deepEqual(resultSchema, {
    type: 'object',
    additionalProperties: false,
    properties: {
      status: { type: 'string', enum: ['done', 'blocked', 'failed'] },
      summary: { type: 'string' },
      question: { type: ['string', 'null'] },
      report: { type: ['string', 'null'] },
    },
    required: ['status', 'summary', 'question', 'report'],
  })
})

test('null and empty question or report are absent', () => {
  for (const blank of [null, '']) {
    const r = readRun(log({ ...good, structured_output: { status: 'done', summary: 's', question: blank, report: blank } }))
    assert.deepEqual([r.result?.ok, r.result?.question, r.result?.report], [true, null, null])
  }
})

test('a numeric 402 without an error message is a credits failure', () => {
  const report = readRun(log({ type: 'result', is_error: true, api_error_status: 402 }))
  assert.equal(report.result?.creditsFailed, true)
  assert.equal(report.usage, null)
})

test('a sign-in failure is flagged', () => {
  const failed = (result: string) => readRun(log({ type: 'result', subtype: 'success', is_error: true, result })).result?.authFailed
  assert.equal(failed('Not logged in \u00b7 Please run /login'), true)
  assert.equal(failed('API Error: 401 authentication_error: OAuth token has expired'), true)
  assert.equal(failed('API Error: 500'), false)
  assert.equal(readRun(log({ ...good, structured_output: { status: 'done', summary: 'fixed the login expired banner' } })).result?.authFailed, false)
})

test('resume, no budget and full profile change the flags', () => {
  const l = launch({ resume: true, budgetUsd: 0, project: { ...project, fullProfile: true } })
  assert.equal(flag(l.args, '--resume'), 'sid-1')
  for (const f of ['--session-id', '--max-budget-usd', '--setting-sources', '--strict-mcp-config']) assert.ok(!l.args.includes(f), f)
})

test('denies publishing commands in both shells; scouts cannot edit or commit', () => {
  const code = denied(launch().args)
  for (const shell of ['Bash', 'PowerShell'])
    for (const cmd of ['git push', 'git merge', 'git worktree', 'gh pr create', 'gh pr merge']) assert.ok(code.includes(`${shell}(${cmd} *)`), `${shell} ${cmd}`)
  assert.ok(!code.some((p) => p.includes('rebase') || p.includes('commit') || p === 'Edit'))
  const scout = denied(launch({ task: { ...task, kind: 'scout' } }).args)
  for (const p of ['Edit', 'Write', 'NotebookEdit', 'Bash(git commit *)', 'PowerShell(git commit *)']) assert.ok(scout.includes(p), p)
})

test('WINDLASS_CLAUDE overrides the command; scripts run under node', () => {
  assert.equal(launch({ env: { WINDLASS_CLAUDE: 'C:\\x\\claude.exe' } }).command, 'C:\\x\\claude.exe')
  const l = launch({ env: { WINDLASS_CLAUDE: 'C:\\x\\fake.ts' } })
  assert.equal(l.command, process.execPath)
  assert.deepEqual(l.args.slice(0, 2), ['C:\\x\\fake.ts', '-p'])
})

test('a parent Claude session does not leak into the worker', () => {
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CONFIG_DIR: 'keep' }
  assert.deepEqual(launch({ env }).env, { CLAUDE_CONFIG_DIR: 'keep', CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: '1' })
  assert.equal(env.CLAUDECODE, '1')
})

const overall = ({ windows, ...rest }: any) => rest

test('reads a finished run', () => {
  const r = readRun(fixture('done'))
  assert.equal(r.sessionId, '00000000-0000-4000-8000-000000000001')
  assert.equal(r.costUsd, 0.0986003)
  assert.equal(r.result?.ok, true)
  assert.equal(r.result?.status, 'done')
  assert.match(r.result!.summary, /^Created hello\.txt containing "hi"/)
  assert.deepEqual(r.result?.denials, [])
  assert.equal(r.result?.error, null)
  // seven_day is the fullest window; the top-level resetsAt belongs to five_hour
  assert.deepEqual(overall(r.usage), { limited: false, utilization: 0.23, resetsAt: 1798520400000 })
  assert.equal(r.activity.length, 2)
  assert.match(r.activity[0], /^ran echo hi > hello\.txt && git add/)
  assert.equal(r.activity[1], 'reported done')
})

test('a killed run with a half-written last line has no result', () => {
  const r = readRun(fixture('killed'))
  assert.equal(r.result, null)
  assert.equal(r.costUsd, 0)
  assert.equal(r.usage?.utilization, 0.23)
  assert.deepEqual(r.activity, ['ran echo 1 > one.txt', 'ran sleep 12'])
})

test('reads a resumed run, including what the worker said', () => {
  const r = readRun(fixture('resumed'))
  assert.equal(r.costUsd, 0.023518700000000003)
  assert.equal(r.result?.ok, true)
  assert.ok(r.activity.some((a) => a.startsWith('`one.txt` is in place')))
})

test('a missing file is an empty report', () => {
  assert.deepEqual(readRun(join(tmp, 'nope')), { sessionId: null, costUsd: 0, result: null, usage: null, activity: [] })
})

test('junk, unknown events and missing fields are tolerated', () => {
  const r = readRun(log('not json', 'null', '7', { type: 'mystery' }, { type: 'assistant' }, { type: 'assistant', message: { content: 'x' } }, { type: 'rate_limit_event' }, { type: 'result' }))
  assert.equal(r.result?.ok, false)
  assert.ok(r.result?.error)
})

test('the last result event wins', () => {
  const r = readRun(log({ ...good, total_cost_usd: 1 }, { ...good, total_cost_usd: 2, structured_output: { status: 'blocked', summary: 'b', question: 'q?', report: 'r' } }))
  assert.equal(r.costUsd, 2)
  assert.equal(r.result?.status, 'blocked')
  assert.equal(r.result?.question, 'q?')
  assert.equal(r.result?.report, 'r')
})

test('errored and unusable results are not ok and say why', () => {
  const budget = readRun(log({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, errors: ['Reached maximum budget'] }))
  assert.equal(budget.result?.ok, false)
  assert.equal(budget.result?.status, 'failed')
  assert.match(budget.result!.error!, /maximum budget/)
  assert.equal(budget.usage, null)
  const bare = readRun(log({ type: 'result', subtype: 'success', is_error: false, result: 'just text' }))
  assert.equal(bare.result?.ok, false)
  assert.match(bare.result!.error!, /just text/)
  assert.equal(readRun(log({ ...good, is_error: true, result: 'API Error: 500' })).result?.ok, false)
})

test('denials become short text', () => {
  const r = readRun(log({ ...good, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, {}] }))
  assert.equal(r.result?.denials[0], 'Bash: git push origin main')
  assert.equal(r.result?.denials.length, 2)
})

test('usage limits', () => {
  const event = (rate_limit_info: object) => ({ type: 'rate_limit_event', rate_limit_info })
  assert.equal(readRun(log(event({ status: 'allowed_warning', utilization: 0.91, resetsAt: 50 }))).usage?.limited, false)
  const hit = readRun(log(event({ status: 'rejected', resetsAt: 100, unifiedWindows: { five_hour: { utilization: 1, resetsAt: 100, status: 'rejected' }, seven_day: { utilization: 0.4, resetsAt: 900, status: 'allowed' } } })))
  assert.deepEqual(overall(hit.usage), { limited: true, utilization: 1, resetsAt: 100000 })
  const silent = readRun(log({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit" }))
  assert.deepEqual(overall(silent.usage), { limited: true, utilization: 0, resetsAt: null })
  const windows = { five_hour: { utilization: 0.04, resetsAt: 1798213800, status: 'allowed' }, seven_day: { utilization: 0.23, resetsAt: 1798520400, status: 'allowed' } }
  const limitError = (result: string) => ({ type: 'result', subtype: 'success', is_error: true, result })
  const unexplained = readRun(log(event({ status: 'allowed', unifiedWindows: windows }), limitError("You've hit your session limit")))
  assert.deepEqual(overall(unexplained.usage), { limited: true, utilization: 0.23, resetsAt: null })
  const covered = readRun(log(event({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 1, resetsAt: 100, status: 'rejected' } } })))
  assert.equal(covered.usage?.limited, false)
  assert.equal(readRun(log(limitError('Context limit reached'))).usage, null)
  // a worker writing about limits is not a limit
  assert.equal(readRun(log({ ...good, structured_output: { status: 'done', summary: 'added a rate limit' } })).usage, null)
})

test('activity names tools plainly, keeps the last 200 lines, and survives multi-byte text in a big log', () => {
  const say = (content: object[]) => ({ type: 'assistant', message: { content } })
  const events: unknown[] = [{ type: 'system', subtype: 'init', cwd: 'C:\\work\\repo' }]
  events.push({ type: 'user', message: { content: 'é€😀'.repeat(100_000) } })
  for (let i = 0; i < 250; i++) events.push(say([{ type: 'text', text: `step ${i} é€😀` }]))
  events.push(say([{ type: 'thinking', thinking: '' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'C:\\work\\repo\\src\\a.ts' } }]))
  events.push(say([{ type: 'tool_use', name: 'PowerShell', input: { command: 'npm test\nsecond line' } }]))
  const r = readRun(log(...events, good))
  assert.equal(r.activity.length, 200)
  assert.equal(r.activity[0], 'step 52 é€😀')
  assert.deepEqual(r.activity.slice(-2), ['edited src/a.ts', 'ran npm test'])
  assert.equal(r.result?.ok, true)
})

test('code prompts carry the task and delivery rules; scout prompts forbid changes', () => {
  const code = firstPrompt({ task, project, reports: [{ title: 'Survey', text: 'FINDING-42' }] })
  for (const s of ['Add a flag', '\nAdd --dry-run.', 'FINDING-42', 'npm test', 'push']) assert.ok(code.includes(s), s)
  assert.ok(code.indexOf('| FINDING-42') > code.indexOf('## Rules'))
  assert.ok(!firstPrompt({ task, project: { ...project, check: null }, reports: [] }).includes('npm test'))
  const scout = firstPrompt({ task: { ...task, kind: 'scout' }, project, reports: [] })
  assert.match(scout, /Change nothing/)
  assert.ok(!/commit|push|npm test/i.test(scout))
})

test('follow-up prompts carry their evidence', () => {
  assert.ok(steerPrompt(['first', 'second']).includes('second'))
  const c = conflictPrompt('main', ['a.ts', 'b.ts'])
  assert.ok(c.includes('git rebase main') && c.includes('b.ts'))
})

test('stderr beside the log explains a run with no result or an errored one, never a good one', () => {
  const run = (stderr: string, ...events: unknown[]) => {
    const dir = mkdtempSync(join(tmp, 'run-'))
    writeFileSync(join(dir, 'err.txt'), stderr)
    const path = join(dir, 'out.jsonl')
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join('\n'))
    return readRun(path)
  }
  const expired = `${'noise\n'.repeat(2000)}OAuth token has expired`
  assert.equal(run(expired).result?.authFailed, true)
  assert.equal(run('Claude AI usage limit reached').usage?.limited, true)
  assert.equal(run('warning: slow disk').result, null)
  const errored = run(expired, { type: 'result', subtype: 'error_during_execution', is_error: true })
  assert.equal(errored.result?.authFailed, true)
  assert.match(errored.result!.error!, /error_during_execution[\s\S]*expired/)
  const finished = run(expired, { type: 'result', subtype: 'success', is_error: false, result: 'All done!' })
  assert.equal(finished.result?.ok, false)
  assert.equal(finished.result?.authFailed, false)
  assert.equal(run('rate limit', { type: 'result', subtype: 'error_max_budget_usd', is_error: true }).usage, null)
  assert.equal(run(expired, { type: 'system', subtype: 'init' }).result, null)
  assert.equal(run(expired, good).result?.ok, true)
  assert.equal(run(expired, good).result?.error, null)
})

test('only a failed run can be out of credits, and a bare 402 is not one', () => {
  const said = 'Fixed line 402; the spending limit setting now works.'
  const fine = readRun(log({ ...good, result: said, structured_output: { status: 'done', summary: said, question: null, report: null } }))
  assert.deepEqual([fine.result?.ok, fine.result?.authFailed, fine.result?.creditsFailed], [true, false, undefined])
  const failedWith = (result: string) => readRun(log({ type: 'result', is_error: true, result })).result
  assert.equal(failedWith('TypeError at line 402')?.creditsFailed, undefined)
  for (const message of ['402 Payment Required', 'request failed with status 402', 'HTTP 402']) assert.equal(failedWith(message)?.creditsFailed, true, message)
})
