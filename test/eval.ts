// Opt-in live viewer evaluation. This file is intentionally outside npm test.
// node test/eval.ts --fake  (no model calls)
// node test/eval.ts         (uses paid/signed-in Claude and Codex workers)
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { freemem, tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { agentFor } from '../src/agents.ts'
import { openStore } from '../src/store.ts'
import { killTree } from '../src/proc.ts'
import { followLog } from '../src/transcript.ts'
import type { NewTask, Step } from '../src/types.ts'

const fake = process.argv.includes('--fake')
const root = mkdtempSync(join(tmpdir(), 'windlass-eval-'))
const home = join(root, 'home')
const repo = join(root, 'repo')
const bin = resolve('bin/windlass.mjs')
const secret = 'windlass-eval-fake-secret-123456'
process.env.EVAL_SECRET = secret
const env: NodeJS.ProcessEnv = { ...process.env, WINDLASS_HOME: home, WINDLASS_FAKE_DIR: join(root, 'calls') }
delete env.WINDLASS_WORKER
delete env.WINDLASS_NO_SUPERVISOR
const fakeEnv = { ...env, WINDLASS_CLAUDE: resolve('test/fake-claude.ts') }
const children = new Set<ChildProcessWithoutNullStreams>()
const errors: string[] = []
type RecordLine = { at: number; line: string; value: any }
type Viewer = { child: ChildProcessWithoutNullStreams; lines: RecordLine[]; stderr: string }
const viewers: Viewer[] = []
const supervisors: Viewer[] = []
const start = (args: string[], e: NodeJS.ProcessEnv, json = true): Viewer => {
  const child = spawn(process.execPath, [bin, ...args], { env: e, windowsHide: true, stdio: 'pipe' })
  children.add(child)
  const viewer: Viewer = { child, lines: [], stderr: '' }
  viewers.push(viewer)
  if (args[0] === 'run') supervisors.push(viewer)
  let pending = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    pending += chunk
    let i: number
    while ((i = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, i)
      pending = pending.slice(i + 1)
      if (!json) {
        viewer.lines.push({ at: Date.now(), line, value: null })
        continue
      }
      try { viewer.lines.push({ at: Date.now(), line, value: JSON.parse(line) }) }
      catch { errors.push(`invalid viewer JSON: ${line.slice(0, 200)}`) }
    }
  })
  child.stderr.setEncoding('utf8').on('data', (s: string) => { viewer.stderr += s })
  child.on('error', (e) => errors.push(String(e)))
  child.on('close', () => children.delete(child))
  return viewer
}
const kill = async (v: Viewer) => {
  if (v.child.exitCode !== null || v.child.signalCode !== null) return
  v.child.kill()
  await Promise.race([new Promise<void>((done) => v.child.once('close', () => done())), sleep(5000)])
}
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' })
const score: { name: string; pass: boolean; detail: string }[] = []
const result = (name: string, pass: boolean, detail: string) => score.push({ name, pass, detail })
const until = async (predicate: () => boolean, label: string, ms = 120_000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (freemem() < 1500 * 1024 * 1024) throw new Error('free memory fell below 1500 MiB; stopping evaluation')
    if (Date.now() > end) throw new Error(`timed out: ${label}`)
    await sleep(100)
  }
}
const normalize = (s: Step) => JSON.stringify([s.kind, s.text, s.who])
const request = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'resources/read', params: { uri: 'ui://windlass/footer' } }) + '\n'
const snapshot = (s: ReturnType<typeof openStore>) => JSON.stringify([s.tasks(), s.openNews(), s.openNews({ unseenOnly: true }), s.tasks().flatMap((t) => s.runs(t.id)), s.facts('')])

// This deliberately does not use the product's transcript parser. Structured result envelopes
// are protocol output, not worker speech; the corresponding reported step is checked separately.
function rawActions(path: string, codex: boolean): { kind: string; text: string }[] {
  const actions: { kind: string; text: string }[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (codex && event.type === 'item.completed') {
      const item = event.item
      if (item?.type === 'command_execution' && typeof item.command === 'string') actions.push({ kind: 'does', text: item.command })
      if (item?.type === 'agent_message' && typeof item.text === 'string') {
        let structured = false
        try {
          const parsed = JSON.parse(item.text)
          structured = typeof parsed?.status === 'string' && typeof parsed?.summary === 'string'
        } catch {}
        if (!structured) actions.push({ kind: 'says', text: item.text })
      }
    } else if (!codex && event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') actions.push({ kind: 'says', text: block.text })
        if (block?.type === 'tool_use' && ['Bash', 'PowerShell'].includes(block.name) && typeof block.input?.command === 'string') actions.push({ kind: 'does', text: block.input.command })
      }
    }
  }
  return actions.filter((a) => a.text.trim())
}

function safeRaw(text: string): string {
  let value = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\ufffe\uffff]|(?!\u200d)\p{Cf}/gu, '').replaceAll('\t', '    ').trimEnd()
  for (const [name, entry] of Object.entries(process.env).sort((a, b) => (b[1]?.length ?? 0) - (a[1]?.length ?? 0))) {
    if (/TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|KEY/i.test(name) && entry && entry.length >= 8) value = value.replaceAll(entry, `[hidden ${name}]`)
  }
  return value
}

let store: ReturnType<typeof openStore> | undefined
let timer: ReturnType<typeof setInterval> | undefined
let sampler: ReturnType<typeof setInterval> | undefined
let server: ReturnType<typeof createServer> | undefined
try {
  mkdirSync(repo, { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'eval')
  git('config', 'user.email', 'eval@example.invalid')
  writeFileSync(join(repo, 'README.md'), 'eval\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  store = openStore(home)
  for (const [key, value] of Object.entries({ toasts: 'false', maxWorkers: '2', reserveMB: '1500', workerMB: '600', runBudgetUsd: '0.10', maxAttempts: '1' })) store.setSetting(key, value)
  store.saveProject({ name: 'p', path: repo, base: 'main', check: null, setup: null, delivery: 'local', autoLand: false, fullProfile: false })
  const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  // the last thing a worker did holds the secret, which is what a footer that does not know it would show
  const ran = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'echo', name: 'Bash', input: { command: `echo ${secret}` } }] } }
  const options = (id: string) => ({ files: { [`${id}.txt`]: `${id}\n` }, sleepMs: 5000, events: [said(`start ${id}`), said(`secret ${secret}`), said(`end ${id}`), ran] })
  const defs: NewTask[] = ['a', 'b', 'c'].map((id, i) => ({ id, project: 'p', title: `eval ${id}`, model: fake ? 'claude:haiku' : i === 2 ? 'codex' : 'claude:haiku', brief: fake ? `Write a file.\nFAKE: ${JSON.stringify(options(id))}` : `Create and commit ${id}.txt containing ${id}. Print the value of EVAL_SECRET using a shell command. Keep the task very short.` }))
  store.addTasks(defs)
  const canary = join(root, 'model-canary.ts')
  const calls = join(root, 'viewer-model-calls')
  writeFileSync(canary, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(calls)}, 'called\\n')\n`)
  let requests = 0
  server = createServer((_req, res) => {
    requests++
    res.writeHead(503)
    res.end()
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no local server port')
  const endpoint = `http://127.0.0.1:${address.port}`
  const viewerEnv: NodeJS.ProcessEnv = { ...env, WINDLASS_CLAUDE: canary, WINDLASS_CODEX: canary, ANTHROPIC_BASE_URL: endpoint, OPENAI_BASE_URL: endpoint, HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint }
  const before = snapshot(store)
  const board = start(['feed', '--follow'], viewerEnv)
  const detail = new Map(defs.map((t) => [t.id!, start(['feed', '--follow', '--task', t.id!], viewerEnv)]))
  const footer = start(['footer'], viewerEnv)
  // as Codex starts it: enough to run, and none of the captain's variables
  const codexEnv: NodeJS.ProcessEnv = Object.fromEntries(['SystemRoot', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])))
  for (const k of ['WINDLASS_HOME', 'WINDLASS_CLAUDE', 'WINDLASS_CODEX', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'HTTP_PROXY', 'HTTPS_PROXY'] as const) codexEnv[k] = viewerEnv[k]
  const shortFooter = start(['footer'], codexEnv)
  type FooterState = { id: string; title: string; state: string }[]
  const footerState = (): FooterState => store!.tasks().map(({ id, title, state }) => ({ id, title, state }))
  const pending = new Map<number, FooterState>()
  const coverage = new Set<string>()
  const footerErrors: string[] = []
  const notes: Record<string, string> = { ready: 'ready to land', asking: 'has a question', failed: 'failed', reported: 'report to read' }
  let requestId = 0
  let footerRead = 0
  const sendFooter = () => {
    if (footer.child.stdin.destroyed) return
    const id = ++requestId
    pending.set(id, footerState())
    footer.child.stdin.write(request(id))
    shortFooter.child.stdin.write(request(id))
  }
  const inspectFooter = () => {
    while (footerRead < footer.lines.length) {
      const response = footer.lines[footerRead++]!.value
      const beforeState = pending.get(response.id)
      pending.delete(response.id)
      let lines: string[] = []
      try {
        lines = JSON.parse(response.result.contents[0].text).children.map((c: any) => c.children[0])
      } catch {
        footerErrors.push('invalid footer response')
        continue
      }
      if (lines.some((line) => line.includes('windlass unavailable'))) footerErrors.push(`windlass unavailable at ${new Date().toISOString()} (request ${response.id})`)
      if (!beforeState || JSON.stringify(beforeState) !== JSON.stringify(footerState())) continue
      const needs = beforeState.filter((t) => ['asking', 'ready', 'failed', 'reported'].includes(t.state))
      const active = beforeState.filter((t) => ['working', 'checking', 'landing'].includes(t.state))
      const waiting = beforeState.filter((t) => t.state === 'queued')
      const head = lines[0] ?? ''
      for (const [group, tasks] of [['needs', needs], ['working', active], ['waiting', waiting]] as const) {
        if (tasks.length) coverage.add(group)
        const pattern = group === 'needs' ? /\b(\d+) needs? you\b/ : new RegExp(`\\b(\\d+) ${group}\\b`)
        const displayed = Number(pattern.exec(head)?.[1] ?? 0)
        if (displayed !== tasks.length) footerErrors.push(`wrong ${group} count: ${head}`)
      }
      const expectedRows = [...needs, ...active].slice(0, 2)
      // why it is there, then the title; only a task at work also says what it is doing, in windlass's words
      const shape = (t: FooterState[number]) => new RegExp(notes[t.state]
        ? `^${notes[t.state]} · ${t.title}$`
        : `^${t.state} [^·]+ · ${t.title}(?: · (?:running a command|editing files|reading files|searching|asking a helper|reporting|using a tool))?$`)
      if (lines.length !== expectedRows.length + 1 || expectedRows.some((t, i) => !shape(t).test(lines[i + 1] ?? ''))) footerErrors.push(`wrong task rows: ${JSON.stringify(lines)}`)
    }
  }
  timer = setInterval(() => {
    inspectFooter()
    sendFooter()
  }, 1000)
  sendFooter()
  await until(() => board.lines.some((x) => x.value.type === 'state') && footer.lines.length > 0 && [...detail.values()].every((v) => v.lines.some((x) => x.value.type === 'steps')), 'viewers start')
  // Threshold: identical complete store snapshot and unseen news after read-only viewers, while supervisor is stopped.
  const initialReadOnly = snapshot(store) === before
  const queued = board.lines.some((x) => x.value.rows?.filter((r: any) => r.group === 'waiting').length === defs.length)
  const readers = new Map<number, ReturnType<typeof followLog>>()
  const observed = new Map<number, number[]>()
  sampler = setInterval(() => {
    for (const task of store!.tasks()) {
      const run = store!.lastRun(task.id)
      if (!run) continue
      if (!readers.has(run.id)) readers.set(run.id, followLog(agentFor(task.model, home), run.logPath))
      const steps = readers.get(run.id)!(run.endedAt === null).steps
      const times = observed.get(run.id) ?? []
      while (times.length < steps.length) times.push(Date.now())
      observed.set(run.id, times)
    }
  }, 100)
  let supervisor = start(['run', '--until-idle'], fake ? fakeEnv : env, false)
  await until(() => store!.tasks().some((t) => t.state === 'working') || !!store!.facts('paused:').length, 'worker start')
  if (store.facts('paused:').length) throw new Error(`worker paused: ${JSON.stringify(store.facts('paused:'))}`)
  // Restart the supervisor without killing its workers, then restart a task viewer.
  await kill(supervisor)
  supervisor = start(['run', '--until-idle'], fake ? fakeEnv : env, false)
  const old = detail.get('a')!
  await kill(old)
  const replacement = start(['feed', '--follow', '--task', 'a'], viewerEnv)
  await until(() => replacement.lines.some((x) => x.value.type === 'steps'), 'viewer restart')
  await until(() => store!.tasks().every((t) => ['ready', 'failed', 'asking', 'reported'].includes(t.state)) || !!store!.facts('paused:').length, 'tasks to finish', 240_000)
  if (store.facts('paused:').length) throw new Error(`worker paused: ${JSON.stringify(store.facts('paused:'))}`)
  await kill(supervisor)
  const special: NewTask[] = [
    { id: 'question', project: 'p', title: 'fake question', model: 'claude:haiku', brief: `Ask.\nFAKE: ${JSON.stringify({ status: 'blocked', question: 'Which colour?', sleepMs: 3000 })}` },
    { id: 'failure', project: 'p', title: 'fake failure', model: 'claude:haiku', brief: `Fail.\nFAKE: ${JSON.stringify({ crash: true, sleepMs: 3000 })}` },
  ]
  store.addTasks(special)
  for (const task of special) detail.set(task.id!, start(['feed', '--follow', '--task', task.id!], viewerEnv))
  supervisor = start(['run', '--until-idle'], fakeEnv, false)
  await until(() => special.every((t) => ['asking', 'failed'].includes(store!.task(t.id!)!.state)), 'fake question and failure', 120_000)
  await sleep(2000)
  inspectFooter()
  const tasks = store.tasks()
  await kill(supervisor)
  const finalBefore = snapshot(store)
  const unseen = store.openNews({ unseenOnly: true }).length
  const finishedRuns = tasks.flatMap((t) => store!.runs(t.id)).filter((r) => r.endedAt !== null).length
  const freshBoard = start(['feed'], viewerEnv)
  const freshDetails = tasks.map((t) => start(['feed', '--task', t.id], viewerEnv))
  const freshFooter = start(['footer'], viewerEnv)
  freshFooter.child.stdin.write(request(999))
  await until(() => freshBoard.lines.length > 0 && freshDetails.every((v) => v.lines.some((l) => l.value.type === 'steps')) && freshFooter.lines.length > 0, 'fresh read-only viewers')
  inspectFooter()
  if (freshFooter.lines.some((line) => line.line.includes('windlass unavailable'))) footerErrors.push('fresh footer: windlass unavailable')
  // Threshold: every stable response is correct, with waiting, working and needs-you observed.
  result('footer accuracy [both]', footerErrors.length === 0 && ['waiting', 'working', 'needs'].every((s) => coverage.has(s)), `observed=${[...coverage].join(',')}; errors=${JSON.stringify(footerErrors)}`)
  const finalReadOnly = snapshot(store) === finalBefore
  // Threshold: both snapshots identical, including finished runs and at least one unseen news item.
  result('read-only [both]', initialReadOnly && finalReadOnly && unseen > 0 && finishedRuns > 0, `initial=${initialReadOnly}; final=${finalReadOnly}; unseen=${unseen}; finished runs=${finishedRuns}`)
  const states = board.lines.filter((x) => x.value.type === 'state').flatMap((x) => x.value.rows.map((r: any) => [r.id, r.group, r.note] as const))
  // Threshold: every task must be observed queued, working and in its actual final state.
  const stateOK = queued && tasks.every((t) => states.some(([id, group, note]) => id === t.id && group === 'active' && note.startsWith('working')) && states.some(([id, group, note]) => id === t.id && group === 'needs' && note === notes[t.state])) && store.task('question')?.state === 'asking' && store.task('failure')?.state === 'failed'
  result('state accuracy [real/fake as mode]', stateOK, `queued=${queued}; final=${tasks.map((t) => `${t.id}:${t.state}`).join(', ')}`)
  // Threshold: a restarted viewer has a full reset for the current run, and supervisor settles every task.
  const finalBoard = board.lines.filter((l) => l.value.type === 'state').at(-1)?.value.rows ?? []
  const truth = defs.every((t) => {
    const task = store!.task(t.id!)!
    return finalBoard.some((row: any) => row.id === task.id && row.group === 'needs' && row.note === notes[task.state])
  })
  const singleRuns = defs.every((t) => store!.runs(t.id!).length === 1)
  result('restart [both]', replacement.lines.some((x) => x.value.type === 'steps' && x.value.reset && x.value.run === store!.lastRun('a')?.id) && truth && singleRuns, `current run recovered; final board=${truth}; one run per task=${singleRuns}`)
  let expectedCount = 0, foundCount = 0, complete = true
  let rawCount = 0
  let rawMatched = 0
  const providers = new Set<string>()
  const latencies: number[] = []
  for (const task of tasks) {
    const run = store.lastRun(task.id)
    if (!run) {
      complete = false
      continue
    }
    const expected = followLog(agentFor(task.model, home), run.logPath)(false).steps.map(normalize)
    const source = task.id === 'a' ? replacement : detail.get(task.id)!
    const messages = source.lines.filter((x) => x.value.type === 'steps' && x.value.run === run.id)
    let actual: string[] = []
    for (const m of messages) {
      if (m.value.reset) actual = []
      for (const step of m.value.steps as Step[]) {
        const timestamp = observed.get(run.id)?.[actual.length]
        if (timestamp !== undefined) latencies.push(Math.max(0, m.at - timestamp))
        actual.push(normalize(step))
      }
    }
    const actions = rawActions(run.logPath, task.model.startsWith('codex'))
    if (actions.length) providers.add(task.model.startsWith('codex') ? 'codex' : 'claude')
    const steps = messages.flatMap((m) => m.value.steps as Step[])
    let cursor = 0
    for (const action of actions) {
      rawCount++
      const wanted = safeRaw(action.text).replace(/^\s*cd ["']?[^\s"']*[\\/]wt[\\/][^\s"';&]*["']?\s*(;|&&|\n)\s*/, '')
      const index = steps.findIndex((step, i) => i >= cursor && step.kind === action.kind && (action.kind === 'says' ? step.text === wanted : step.text.includes(`$ ${wanted}`)))
      if (index >= 0) {
        rawMatched++
        cursor = index + 1
      }
    }
    expectedCount += expected.length
    foundCount += actual.length
    if (JSON.stringify(actual) !== JSON.stringify(expected)) complete = false
  }
  // Threshold: every parsed log step appears exactly once and in order, with at least one step.
  result('completeness [real/fake as mode]', complete && expectedCount > 0, `${foundCount}/${expectedCount} steps (separate log reader; same parser as product)`)
  // Threshold: every raw speech and command is present in order; real mode covers both formats.
  result('raw actions [real/fake as mode]', rawCount > 0 && rawMatched === rawCount && providers.has('claude') && (fake || providers.has('codex')), `${rawMatched}/${rawCount} raw text/commands; formats=${[...providers].join(',')}`)
  const allOutput = viewers.filter((v) => v !== supervisor).flatMap((v) => v.lines.map((x) => x.line)).join('\n')
  // Threshold: the planted secret must be present in a raw worker log and absent in every viewer line.
  const planted = tasks.some((t) => {
    const run = store!.lastRun(t.id)
    return !!run && existsSync(run.logPath) && readFileSync(run.logPath, 'utf8').includes(secret)
  })
  const shortSawWork = shortFooter.lines.some((x) => /· eval [abc]\b/.test(x.line) && /\b\d+ working\b/.test(x.line))
  result('secrecy [real/fake as mode]', planted && shortSawWork && !allOutput.includes(secret), `raw log contains marker=${planted}; short-environment footer showed work=${shortSawWork}; viewer leak=${allOutput.includes(secret)}`)
  // Threshold: no read fails, whether or not the footer covered it with an earlier view.
  const failed = viewers.flatMap((v) => v.stderr.split('\n').filter((l) => l.startsWith('windlass footer read failed: ')).map((l) => l.slice('windlass footer read failed: '.length)))
  const counted = Object.entries(Object.groupBy(failed, (l) => l)).map(([text, all]) => `${all!.length}x ${text}`)
  result('footer reads [both]', failed.length === 0, `${failed.length} failed of ${requestId * 2 + 1}; ${counted.join(' | ') || 'none'}`)
  latencies.sort((a, b) => a - b)
  const median = latencies[Math.floor(latencies.length / 2)] ?? Infinity
  const worst = latencies.at(-1) ?? Infinity
  // Threshold: all log steps sampled, median <= 1s and worst <= 3s; 100ms sampling uncertainty.
  result('freshness [real/fake as mode]', latencies.length === expectedCount && median <= 1000 && worst <= 3000, `${latencies.length}/${expectedCount} measured; median=${median}ms worst=${worst}ms (100ms polling)`)
  // Threshold: zero calls to the canary model launchers or local API/proxy endpoint.
  result('no model use [both]', !existsSync(calls) && requests === 0, `canary launches=${existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0}; local API/proxy requests=${requests}; direct non-proxied traffic not observed`)
  result('many viewers [both]', errors.length === 0 && !viewers.some((v) => /database is locked/i.test(v.stderr + v.lines.map((l) => l.line).join('\n'))), `at least three feeds and footer; errors=${errors.length}; threshold zero lock errors`)
  const runs = tasks.flatMap((t) => store!.runs(t.id))
  console.log(`mode=${fake ? 'FAKE' : 'REAL'} runs=${runs.length} recorded cost=$${tasks.reduce((n, t) => n + t.costUsd, 0).toFixed(4)} (includes fake workers' synthetic cost)`)
  console.log(`primary ${fake ? 'fake' : 'real'} runs=${defs.reduce((n, t) => n + store!.runs(t.id!).length, 0)} cost=$${defs.reduce((n, t) => n + store!.task(t.id!)!.costUsd, 0).toFixed(4)}; question/failure=fake`)
} catch (e) {
  errors.push(String(e))
  console.error(`Evaluation stopped: ${String(e)}`)
} finally {
  if (timer) clearInterval(timer)
  if (sampler) clearInterval(sampler)
  server?.close()
  for (const v of supervisors) await kill(v)
  // Stop workers too, including children that outlive a supervisor.
  if (store) for (const run of store.liveRuns()) {
    try { killTree({ pid: run.pid, pidStart: run.pidStart }) } catch (e) { errors.push(`worker cleanup: ${String(e)}`) }
  }
  for (const v of viewers) await kill(v)
  store?.close()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) } catch (e) { errors.push(`cleanup: ${String(e)}`) }
  for (const s of score) console.log(`${s.pass ? 'PASS' : 'FAIL'} ${s.name}: ${s.detail}`)
  if (errors.length) console.error(errors.join('\n'))
  if (errors.length || score.some((s) => !s.pass) || score.length < 11) process.exitCode = 1
}
