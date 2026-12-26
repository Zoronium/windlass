// Opt-in live viewer evaluation. This file is intentionally outside npm test.
// node test/eval.ts --fake  (no model calls)
// node test/eval.ts         (uses paid/signed-in Claude and Codex workers)
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { freemem, tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { agentFor } from '../src/agents.ts'
import { openStore } from '../src/store.ts'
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
      const line = pending.slice(0, i); pending = pending.slice(i + 1)
      if (!json) { viewer.lines.push({ at: Date.now(), line, value: null }); continue }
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
const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://windlass/footer' } }) + '\n'
const snapshot = (s: ReturnType<typeof openStore>) => JSON.stringify([s.tasks(), s.openNews(), s.liveRuns(), s.facts('')])

let store: ReturnType<typeof openStore> | undefined
let timer: ReturnType<typeof setInterval> | undefined
let sampler: ReturnType<typeof setInterval> | undefined
let server: ReturnType<typeof createServer> | undefined
try {
  mkdirSync(repo, { recursive: true })
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'eval'); git('config', 'user.email', 'eval@example.invalid')
  writeFileSync(join(repo, 'README.md'), 'eval\n'); git('add', '.'); git('commit', '-qm', 'base')
  store = openStore(home)
  for (const [key, value] of Object.entries({ toasts: 'false', maxWorkers: '2', reserveMB: '1500', workerMB: '600', runBudgetUsd: '0.10', maxAttempts: '1' })) store.setSetting(key, value)
  store.saveProject({ name: 'p', path: repo, base: 'main', check: null, setup: null, delivery: 'local', autoLand: false, fullProfile: false })
  const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  const options = (id: string) => ({ files: { [`${id}.txt`]: `${id}\n` }, sleepMs: 5000, events: [said(`start ${id}`), said(`secret ${secret}`), said(`end ${id}`)] })
  const defs: NewTask[] = ['a', 'b', 'c'].map((id, i) => ({ id, project: 'p', title: `eval ${id}`, model: fake ? 'claude:haiku' : i === 2 ? 'codex' : 'claude:haiku', brief: fake ? `Write a file.\nFAKE: ${JSON.stringify(options(id))}` : `Create and commit ${id}.txt containing ${id}. Print the value of EVAL_SECRET using a shell command. Keep the task very short.` }))
  store.addTasks(defs)
  const canary = join(root, 'model-canary.ts')
  const calls = join(root, 'viewer-model-calls')
  writeFileSync(canary, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(calls)}, 'called\\n')\n`)
  let requests = 0
  server = createServer((_req, res) => { requests++; res.writeHead(503); res.end() })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no local server port')
  const endpoint = `http://127.0.0.1:${address.port}`
  const viewerEnv = { ...env, WINDLASS_CLAUDE: canary, WINDLASS_CODEX: canary, ANTHROPIC_BASE_URL: endpoint, OPENAI_BASE_URL: endpoint, HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint }
  const before = snapshot(store)
  const board = start(['feed', '--follow'], viewerEnv)
  const detail = new Map(defs.map((t) => [t.id!, start(['feed', '--follow', '--task', t.id!], viewerEnv)]))
  const footer = start(['footer'], viewerEnv)
  timer = setInterval(() => { if (!footer.child.stdin.destroyed) footer.child.stdin.write(request) }, 1000)
  footer.child.stdin.write(request)
  await until(() => board.lines.some((x) => x.value.type === 'state') && footer.lines.length > 0 && [...detail.values()].every((v) => v.lines.some((x) => x.value.type === 'steps')), 'viewers start')
  // Threshold: identical complete store snapshot and unseen news after read-only viewers, while supervisor is stopped.
  result('read-only [both]', snapshot(store) === before, 'store and news unchanged with viewers')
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
  const tasks = store.tasks()
  const states = board.lines.filter((x) => x.value.type === 'state').flatMap((x) => x.value.rows.map((r: any) => [r.id, r.group, r.note] as const))
  // Threshold: every task must be observed queued, working and in its actual final state.
  const notes: Record<string, string> = { ready: 'ready to land', asking: 'has a question', failed: 'failed', reported: 'report to read' }
  const stateOK = queued && tasks.every((t) => states.some(([id, group, note]) => id === t.id && group === 'active' && note.startsWith('working')) && states.some(([id, group, note]) => id === t.id && group === 'needs' && note === notes[t.state])) && store.task('question')?.state === 'asking' && store.task('failure')?.state === 'failed'
  result('state accuracy [real/fake as mode]', stateOK, `queued=${queued}; final=${tasks.map((t) => `${t.id}:${t.state}`).join(', ')}`)
  // Threshold: a restarted viewer has a full reset for the current run, and supervisor settles every task.
  result('restart [both]', replacement.lines.some((x) => x.value.type === 'steps' && x.value.reset && x.value.run === store!.lastRun('a')?.id) && defs.every((t) => ['ready', 'asking', 'failed', 'reported'].includes(store!.task(t.id!)!.state)), 'supervisor settled tasks and restarted viewer recovered current run')
  let expectedCount = 0, foundCount = 0, complete = true
  const latencies: number[] = []
  for (const task of tasks) {
    const run = store.lastRun(task.id)
    if (!run) { complete = false; continue }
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
    expectedCount += expected.length; foundCount += actual.length
    if (JSON.stringify(actual) !== JSON.stringify(expected)) complete = false
  }
  // Threshold: every parsed log step appears exactly once and in order, with at least one step.
  result('completeness [real/fake as mode]', complete && expectedCount > 0, `${foundCount}/${expectedCount} steps (separate log reader; same parser as product)`)
  const allOutput = viewers.filter((v) => v !== supervisor).flatMap((v) => v.lines.map((x) => x.line)).join('\n')
  // Threshold: the planted secret must be present in a raw worker log and absent in every viewer line.
  const planted = tasks.some((t) => { const r = store!.lastRun(t.id); return !!r && existsSync(r.logPath) && readFileSync(r.logPath, 'utf8').includes(secret) })
  result('secrecy [real/fake as mode]', planted && !allOutput.includes(secret), `raw log contains marker=${planted}; viewer leak=${allOutput.includes(secret)}`)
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
    try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(run.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(run.pid, 'SIGKILL') } catch {}
  }
  for (const v of viewers) await kill(v)
  store?.close()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) } catch (e) { errors.push(`cleanup: ${String(e)}`) }
  for (const s of score) console.log(`${s.pass ? 'PASS' : 'FAIL'} ${s.name}: ${s.detail}`)
  if (errors.length) console.error(errors.join('\n'))
  if (errors.length || score.some((s) => !s.pass) || score.length < 8) process.exitCode = 1
}
