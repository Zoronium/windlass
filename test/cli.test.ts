// The real CLI, run as a child process against a throwaway home. States are seeded through the store.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import * as git from '../src/git.ts'
import { openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'
import type { NewTask, Project, State, Task } from '../src/types.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.join(here, '..', 'bin', 'windlass.mjs')

interface Result { code: number; out: string; err: string }

function sandbox(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windlass-cli-'))
  const home = path.join(dir, 'home')
  const store = openStore(home)
  store.setSetting('toasts', 'false')
  store.setSetting('reserveMB', '0')
  store.setSetting('workerMB', '0')
  t.after(() => {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const env: NodeJS.ProcessEnv = {
    ...process.env, WINDLASS_HOME: home, WINDLASS_NO_SUPERVISOR: '1',
    WINDLASS_CLAUDE: path.join(here, 'fake-claude.ts'), WINDLASS_CODEX: path.join(dir, 'no-codex.exe'),
  }
  delete env.WINDLASS_WORKER

  function start(args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
    let done!: (r: Result) => void
    const result = new Promise<Result>((r) => (done = r))
    const child = execFile(process.execPath, [BIN, ...args], { env: { ...env, ...opts.env }, cwd: dir, timeout: 30_000 },
      (error, out, err) => done({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, out, err }))
    child.stdin!.on('error', () => {})
    child.stdin!.end(opts.input ?? '')
    return { child, result }
  }
  const run = (args: string[], opts?: Parameters<typeof start>[1]) => start(args, opts).result
  /** Runs a command that must succeed and returns what it printed. */
  async function ok(args: string[], opts?: Parameters<typeof start>[1]): Promise<string> {
    const r = await run(args, opts)
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}${r.out}`)
    assert.equal(r.err, '')
    return r.out
  }
  /** Runs a command that must be refused with one plain line. */
  async function refused(args: string[], expected: RegExp, opts?: Parameters<typeof start>[1]): Promise<void> {
    const r = await run(args, opts)
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.out}`)
    assert.match(r.err, expected)
    assert.equal(r.err.trimEnd().split('\n').length, 1, r.err)
  }
  return { dir, home, store, start, run, ok, refused }
}

const project = (over: Partial<Project> = {}): Project => ({
  name: 'app', path: os.tmpdir(), base: 'main', check: 'npm test', setup: null,
  delivery: 'local', autoLand: false, fullProfile: false, ...over,
})

const PATHS: Record<State, State[]> = {
  queued: [], working: ['working'], checking: ['working', 'checking'], asking: ['working', 'asking'],
  ready: ['working', 'checking', 'ready'], landing: ['working', 'checking', 'landing'],
  landed: ['working', 'checking', 'landing', 'landed'], reported: ['working', 'reported'],
  failed: ['failed'], cancelled: ['cancelled'],
}

function seed(store: Store, id: string, state: State = 'queued', over: Partial<NewTask> = {}, fields: Parameters<Store['update']>[1] = {}): Task {
  if (!store.project('app')) store.saveProject(project())
  store.addTasks([{ project: 'app', id, title: `Task ${id}`, brief: 'Do it.', ...over }])
  let from: State = 'queued'
  for (const to of PATHS[state]) {
    assert.ok(store.move(id, from, to))
    from = to
  }
  return store.update(id, fields)
}

function gitRepo(dir: string): string {
  const repo = path.join(dir, 'My Repo')
  fs.mkdirSync(repo)
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  run('init', '-b', 'main')
  run('config', 'user.email', 'test@example.test')
  run('config', 'user.name', 'Test')
  run('config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  run('add', '.')
  run('commit', '-m', 'first')
  return repo
}

/** A task with a real worktree holding one commit and one uncommitted file. */
function worktreeTask(store: Store, dir: string, state: State) {
  const repo = gitRepo(dir)
  store.saveProject(project({ path: repo }))
  seed(store, 'wt', state)
  const worktree = path.join(dir, 'wt')
  git.addWorktree(repo, worktree, 'windlass/wt', 'main')
  fs.writeFileSync(path.join(worktree, 'a.txt'), 'two\n')
  execFileSync('git', ['commit', '-am', 'change a'], { cwd: worktree, stdio: 'pipe' })
  fs.writeFileSync(path.join(worktree, 'scratch.txt'), 'x\n')
  store.update('wt', { worktree })
  return { repo, worktree }
}

const logFile = (dir: string, lines: object[]) => {
  const file = path.join(dir, 'run.jsonl')
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}
const said = (words: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text: words }] } })
const NASTY = '\u001b[31mred\u001b[0m\u0007 \u001b]0;title\u0007alert\u202e'
const assertClean = (out: string) => assert.doesNotMatch(out, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/)

describe('windlass cli', { concurrency: 8 }, () => {
  test('help lists every command, and explains one', async (t) => {
    const { ok, refused } = sandbox(t)
    const all = await ok(['help'])
    for (const name of ['project', 'add', 'batch', 'status', 'news', 'wait', 'land', 'answer', 'steer', 'retry', 'cancel',
      'discard', 'diff', 'log', 'ack', 'pause', 'resume', 'set', 'agents', 'run', 'doctor', 'hello', 'guard']) {
      assert.match(all, new RegExp(`^  ${name}\\b`, 'm'))
    }
    for (const line of all.split('\n')) assert.ok(line.length <= 80, line)
    assert.match(await ok(['help', 'steer']), /steer <id> \[<text> \| --file <path>\] \[--now\]/)
    assert.match(await ok(['steer', '--help']), /steer <id> \[<text> \| --file <path>\] \[--now\]/)
    await refused(['staus'], /no command "staus". Did you mean "status"\?/)
    await refused(['status', '--jsn'], /--jsn/)
  })

  test('project add, list, set and remove', async (t) => {
    const { dir, store, ok, refused } = sandbox(t)
    const repo = gitRepo(dir)
    assert.match(await ok(['project', 'add', repo]), /check: none configured/)
    assert.deepEqual(store.project('My Repo'), project({ name: 'My Repo', path: fs.realpathSync.native(repo), check: null }))
    await refused(['project', 'add', repo], /already exists/)
    await refused(['project', 'add', repo, '--name', 'p', '--delivery', 'pr'], /origin/)
    await refused(['project', 'add', path.join(dir, 'nope')], /no folder/)

    await ok(['project', 'set', 'My Repo', '--check', 'npm test', '--setup', 'npm ci', '--auto-land', 'on', '--full-profile', 'on'])
    assert.partialDeepStrictEqual(store.project('My Repo'), { check: 'npm test', setup: 'npm ci', autoLand: true, fullProfile: true })
    await ok(['project', 'set', 'My Repo', '--check', '', '--setup=', '--auto-land', 'off'])
    assert.partialDeepStrictEqual(store.project('My Repo'), { check: null, setup: null, autoLand: false })
    await refused(['project', 'set', 'My Repo', '--auto-land', 'yes'], /on or off/)
    await refused(['project', 'set', 'My Repo', '--base', 'gone'], /gone does not exist/)
    await refused(['project', 'set', 'My Rep', '--check', 'x'], /Did you mean "My Repo"/)
    assert.match(await ok(['project', 'list']), /My Repo: /)
    await ok(['project', 'remove', 'My Repo'])
    assert.match(await ok(['project', 'list']), /No projects yet/)
  })

  test('add takes the brief from a flag, a file or stdin', async (t) => {
    const { dir, store, ok, refused } = sandbox(t)
    store.saveProject(project())
    await ok(['add', 'app', 'From flag', '--brief', 'flag brief', '--kind', 'scout', '--id', 'one', '--priority', '2'])
    fs.writeFileSync(path.join(dir, 'brief.md'), 'file brief\n')
    await ok(['add', 'app', 'From file', '--brief-file', 'brief.md', '--id', 'two', '--after', 'one', '--model', 'claude:opus'])
    await ok(['add', 'app', 'From stdin', '--id', 'three'], { input: 'stdin brief\n' })
    assert.partialDeepStrictEqual(store.task('one'), { brief: 'flag brief', kind: 'scout', priority: 2 })
    assert.partialDeepStrictEqual(store.task('two'), { brief: 'file brief\n', after: ['one'], model: 'claude:opus' })
    assert.equal(store.task('three')!.brief, 'stdin brief\n')

    await refused(['add', 'ap', 'T', '--brief', 'b'], /no project "ap". Did you mean "app"\?/)
    await refused(['add', 'app', 'T'], /empty brief/)
    await refused(['add', 'app', 'T', '--brief', 'b', '--after', 'thre'], /Did you mean "three"/)
    await refused(['add', 'app', 'T', '--brief', 'b', '--model', 'codex'], /codex is not installed/)
    await refused(['add', 'app', 'T', '--brief', 'b', '--model', 'nobody'], /unknown agent "nobody"/)
    await refused(['add', 'app', 'T', '--brief', 'b', '--kind', 'poem'], /kind must be/)
    await refused(['add', 'app'], /usage: /)
    assert.equal(store.tasks().length, 3)
  })

  test('batch is all or nothing, from a file or stdin', async (t) => {
    const { dir, store, ok, refused } = sandbox(t)
    store.saveProject(project())
    const good = [
      { project: 'app', id: 'a', title: 'A', brief: 'x' },
      { project: 'app', id: 'b', title: 'B', brief: 'y', after: ['a'] },
    ]
    for (const [input, why] of [
      ['not json', /not valid JSON/], ['{}', /JSON array/],
      [JSON.stringify([good[0], { project: 'app', title: 'C' }]), /task 2: "brief" must be text/],
      [JSON.stringify([good[0], { ...good[1], afer: [] }]), /unknown field "afer"/],
      [JSON.stringify([good[0], { ...good[1], model: 'codex' }]), /not installed/],
    ] as const) await refused(['batch'], why, { input })
    assert.equal(store.tasks().length, 0)
    assert.match(await ok(['batch'], { input: JSON.stringify(good) }), /Queued b .*after a/)
    fs.writeFileSync(path.join(dir, 't.json'), JSON.stringify([{ project: 'app', id: 'c', title: 'C', brief: 'z' }]))
    await ok(['batch', 't.json'])
    assert.deepEqual(store.tasks().map((x) => x.id), ['a', 'b', 'c'])
  })

  test('status groups open work by what matters', async (t) => {
    const { dir, store, ok } = sandbox(t)
    seed(store, 'ask', 'asking')
    seed(store, 'ship', 'ready')
    seed(store, 'build', 'working', {}, { costUsd: 1.25 })
    store.startRun({
      taskId: 'build', pid: 1, pidStart: 1, startedAt: Date.now() - 3 * 60_000,
      logPath: logFile(dir, [said('reading the router')]),
    })
    seed(store, 'next', 'queued', { after: ['build'] })
    seed(store, 'old', 'landed')
    const out = await ok(['status'])
    const order = ['Needs the captain:', 'ask (app): has a question', 'ship (app): ready to land',
      'Under way:', 'build (app): working for 3m', 'last activity: "reading the router"',
      'Waiting:', 'next (app): waiting for build', 'Recently finished:', 'old (app): landed',
      'Supervisor: not running', 'Cost so far (estimate): $1.25']
    let at = 0
    for (const part of order) {
      const found = out.indexOf(part, at)
      assert.ok(found >= 0, `missing or out of order: ${part}\n${out}`)
      at = found
    }
    for (const line of out.split('\n')) assert.ok(line.length <= 80, line)
    t.diagnostic(`status:\n${out}`)

    const json = JSON.parse(await ok(['status', '--json']))
    assert.equal(json.tasks.length, 5)
    assert.equal(json.costUsdEstimate, 1.25)
  })

  test('status <id> shows everything, with worker text marked and stripped', async (t) => {
    const { dir, store, ok, refused } = sandbox(t)
    seed(store, 'look', 'reported', { kind: 'scout' }, {
      report: `line one ${NASTY}\r\nline two`, summary: 'short', question: 'why?', worktree: 'C:\\trees\\look',
    })
    store.startRun({ taskId: 'look', pid: 7, pidStart: 1, startedAt: Date.now(), logPath: path.join(dir, 'x.jsonl') })
    const out = await ok(['status', 'look'])
    assertClean(out)
    assert.match(out, /report, in the worker's words:\n {2}\| line one red alert\n {2}\| line two/)
    assert.match(out, /worktree: C:\\trees\\look/)
    assert.match(out, /pid 7/)
    assert.match(out, /x\.jsonl/)
    const json = JSON.parse(await ok(['status', 'look', '--json']))
    assert.equal(json.task.report, 'line one red alert\nline two')
    await refused(['status', 'lok'], /no task "lok". Did you mean "look"\?/)
  })

  test('status --watch redraws until stopped', async (t) => {
    const { store, start } = sandbox(t)
    seed(store, 'a')
    const { child, result } = start(['status', '--watch'])
    let out = ''
    child.stdout!.on('data', (d) => (out += d))
    for (let i = 0; i < 100 && out.split('Waiting:').length < 3; i++) await sleep(100)
    child.kill()
    await result
    assert.ok(out.split('Waiting:').length >= 3, out)
    assert.doesNotMatch(out, /\u001b/)
  })

  test('the live screen hides secrets and strips escapes in what the worker says', async (t) => {
    const { dir, store } = sandbox(t)
    seed(store, 'a', 'working')
    const logPath = path.join(dir, 'live.jsonl')
    const command = 'cd /c/x/.windlass/wt/a; echo live-secret-value \x1b]0;evil\x07 done'
    fs.writeFileSync(logPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } }) + '\n')
    store.startRun({ taskId: 'a', pid: 999999, pidStart: 1, startedAt: Date.now(), logPath })
    // a stand-in terminal: Ctrl+C after the first screen
    const script = `Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 })
      Object.assign(process.stdin, { isTTY: true, setRawMode() { return process.stdin } })
      process.argv = [process.argv[0], 'windlass', 'status', '--watch']
      setTimeout(() => process.stdin.emit('data', String.fromCharCode(3)), 1000)
      await import(${JSON.stringify(new URL('../src/cli.ts', import.meta.url).href)})`
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 20_000, env: { ...process.env, WINDLASS_HOME: store.home, WINDLASS_NO_SUPERVISOR: '1', LIVE_TOKEN: 'live-secret-value', NO_COLOR: '1' },
    })
    assert.match(out, /│ ran echo \[hidden LIVE_TOKEN\]\s+done/)
    assert.doesNotMatch(out, /live-secret-value|\x1b\]0;|evil/)
  })

  test('news prints open items with the commands that answer them', async (t) => {
    const { store, ok } = sandbox(t)
    assert.match(await ok(['news']), /No open news/)
    seed(store, 'q', 'asking')
    store.raise('q', 'question', `Which ${NASTY} colour?`)
    seed(store, 'r', 'ready')
    store.raise('r', 'ready', 'All green.')
    const out = await ok(['news'])
    assertClean(out)
    assert.match(out, /QUESTION: q \(app\)/)
    assert.match(out, /\| Which red alert colour\?/)
    assert.match(out, /node bin\/windlass\.mjs answer q "<your answer>"/)
    assert.match(out, /node bin\/windlass\.mjs land r/)
    assert.equal(store.openNews({ unseenOnly: true }).length, 0)
  })

  test('worker news leaves items unseen and keeps windlass facts outside the quote', async (t) => {
    const { store, ok } = sandbox(t)
    seed(store, 'r', 'ready', {}, { summary: '¤'.repeat(4100) })
    store.raise('r', 'ready', 'The check passed.')
    const out = await ok(['news'], { env: { WINDLASS_WORKER: 'r' } })
    assert.equal(store.openNews({ unseenOnly: true }).length, 1)
    assert.equal(out.split('¤').length - 1, 4000)
    assert.match(out, /100 characters cut.*Get-Content/)
    assert.match(out, /^  The check passed\.$/m)
    assert.ok(out.split('\n').filter(line => line.includes('¤')).every(line => line.startsWith('  | ')))
  })

  test('wait exits at once when nothing can happen', async (t) => {
    const { store, ok, refused } = sandbox(t)
    assert.match(await ok(['wait']), /nothing to wait for/i)
    seed(store, 'dead', 'failed')
    seed(store, 'stuck', 'queued', { after: ['dead'] })
    assert.match(await ok(['wait']), /nothing to wait for/i)
    await refused(['wait', '--timeout', 'soon'], /number of seconds/)
  })

  test('wait beats while blocked, wakes on news from another process, and batches it', async (t) => {
    const { store, start, ok } = sandbox(t)
    seed(store, 'a', 'working')
    seed(store, 'b', 'working')
    const { result } = start(['wait'])
    let first = 0
    for (let i = 0; i < 100 && !first; i++, await sleep(100)) first = Number(store.fact('waiter'))
    assert.ok(Date.now() - first < 5000, 'no heartbeat')
    let second = first
    for (let i = 0; i < 50 && second === first; i++, await sleep(100)) second = Number(store.fact('waiter'))
    assert.ok(second - first >= 1500 && second - first < 6000, `beat every ${second - first} ms`)

    store.move('a', 'working', 'asking')
    store.raise('a', 'question', 'first?')
    await sleep(700)
    store.move('b', 'working', 'failed')
    store.raise('b', 'failed', 'broke')
    const r = await result
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /QUESTION: a[\s\S]*answer a[\s\S]*FAILED: b[\s\S]*log b/)
    assert.equal(store.openNews({ unseenOnly: true }).length, 0)
    assert.equal(store.fact('waiter'), null)

    // Seen news does not wake it again.
    const out = await ok(['wait', '--timeout', '1'])
    assert.equal(out.trimEnd().split('\n').length, 1)
    assert.match(out, /No news after 1 seconds/)
    assert.equal(store.fact('waiter'), null)
  })

  test('land approves ready work only, all or none', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'a', 'ready')
    seed(store, 'b', 'working')
    await refused(['land', 'a', 'b'], /cannot land "b": it is working/)
    assert.equal(store.task('a')!.state, 'ready')
    await ok(['land', 'a'])
    assert.partialDeepStrictEqual(store.task('a'), { state: 'landing', approved: true })
  })

  test('answer requeues an asking task with the answer', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'a', 'asking', {}, { question: 'Tabs?', attempts: 2 })
    await ok(['answer', 'a', 'spaces', 'please'])
    const task = store.task('a')!
    assert.partialDeepStrictEqual(task, { state: 'queued', attempts: 0 })
    assert.match(task.nextPrompt!, /Tabs\?[\s\S]*spaces please/)
    await refused(['answer', 'a', 'again'], /it is queued, not asking/)
  })

  test('steer queues for running work and requeues finished work', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'run', 'working')
    seed(store, 'wait')
    seed(store, 'done', 'ready', {}, { approved: true, attempts: 2 })
    seed(store, 'gone', 'cancelled')

    await ok(['steer', 'run', 'use the other file'])
    assert.equal(store.fact('urgent:run'), null)
    await ok(['steer', 'run', 'and hurry', '--now'])
    assert.ok(store.fact('urgent:run'))
    assert.deepEqual(store.takeMessages('run'), ['use the other file', 'and hurry'])

    await ok(['steer', 'wait', 'note'])
    assert.equal(store.task('wait')!.state, 'queued')
    assert.deepEqual(store.takeMessages('wait'), ['note'])

    await ok(['steer', 'done', 'rename it'])
    assert.partialDeepStrictEqual(store.task('done'), { state: 'queued', attempts: 0, approved: false })
    assert.match(store.task('done')!.nextPrompt!, /rename it/)
    await refused(['steer', 'gone', 'x'], /cannot steer/)
  })

  test('retry requeues a failed task', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'a', 'failed', {}, { attempts: 3, notBefore: Date.now() + 60_000 })
    await ok(['retry', 'a'])
    assert.partialDeepStrictEqual(store.task('a'), { state: 'queued', attempts: 0, notBefore: 0 })
    await refused(['retry', 'a'], /not failed/)
  })

  test('cancel keeps the worktree and names what was waiting', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'a', 'working', {}, { worktree: 'C:\\trees\\a' })
    seed(store, 'b', 'queued', { after: ['a'] })
    seed(store, 'c', 'landed')
    await refused(['cancel', 'a', 'c'], /cannot cancel "c"/)
    assert.equal(store.task('a')!.state, 'working')
    const out = await ok(['cancel', 'a'])
    assert.match(out, /C:\\trees\\a/)
    assert.match(out, /will not start: b/)
    assert.equal(store.task('a')!.state, 'cancelled')
  })

  test('diff shows the changes, and discard lists the loss before doing it', async (t) => {
    const { dir, store, run, ok, refused } = sandbox(t)
    const { repo, worktree } = worktreeTask(store, dir, 'ready')
    assert.match(await ok(['diff', 'wt']), /\+two/)
    assert.match(await ok(['diff', 'wt', '--stat']), /a\.txt \|/)
    await refused(['discard', 'wt', '--yes'], /it is ready, not cancelled or failed/)
    store.move('wt', 'ready', 'cancelled')

    const listing = await run(['discard', 'wt'])
    assert.equal(listing.code, 1)
    assert.match(listing.out, /Uncommitted files \(1\):\n {2}scratch\.txt/)
    assert.match(listing.out, /Commits not in main \(1\).*\n {2}\| \w+ change a/)
    assert.ok(fs.existsSync(path.join(worktree, 'scratch.txt')))

    await ok(['discard', 'wt', '--yes'])
    assert.ok(!fs.existsSync(worktree))
    assert.equal(execFileSync('git', ['branch', '--list', 'windlass/wt'], { cwd: repo, encoding: 'utf8' }), '')
    assert.equal(store.task('wt')!.worktree, null)
    await refused(['diff', 'wt'], /no worktree/)
  })

  test('log prints the latest run, stripped and marked, and follow ends with the run', async (t) => {
    const { dir, store, start, ok } = sandbox(t)
    seed(store, 'a', 'working')
    assert.match(await ok(['log', 'a']), /has not run yet/)
    const logPath = logFile(dir, [said(`first ${NASTY}`)])
    const r = store.startRun({ taskId: 'a', pid: 1, pidStart: 1, startedAt: Date.now(), logPath })
    const out = await ok(['log', 'a'])
    assertClean(out)
    assert.match(out, /^\| first red alert/m)

    const { child, result } = start(['log', 'a', '--follow'])
    let seen = ''
    child.stdout!.on('data', (d) => (seen += d))
    for (let i = 0; i < 100 && !seen.includes('first'); i++) await sleep(100)
    fs.appendFileSync(logPath, `${JSON.stringify(said('second'))}\n`)
    store.endRun(r.id, 'done', Date.now())
    const followed = await result
    assert.equal(followed.code, 0, followed.err)
    assert.equal(followed.out.split('first').length, 2, followed.out)
    assert.match(followed.out, /\| second/)
  })

  test('ack closes news without moving the task', async (t) => {
    const { store, ok } = sandbox(t)
    seed(store, 'a', 'reported')
    store.raise('a', 'report', 'found it')
    await ok(['ack', 'a'])
    assert.equal(store.openNews().length, 0)
    assert.equal(store.task('a')!.state, 'reported')
  })

  test('pause shows in status until resume', async (t) => {
    const { store, ok, refused } = sandbox(t)
    seed(store, 'a')
    await ok(['pause'])
    assert.match(await ok(['status']), /a \(app\): waiting for .*pause/i)
    await ok(['resume'])
    assert.doesNotMatch(await ok(['status']), /pause/i)
    await ok(['pause', 'claude'])
    assert.match(await ok(['status']), /waiting for claude: .*pause/i)
    await ok(['resume', 'claude'])
    assert.doesNotMatch(await ok(['status']), /pause/i)
    await refused(['pause', 'claud'], /Did you mean "claude"/)
  })

  test('status says why queued work waits, and retry lifts a sign-in pause', async (t) => {
    const { store, ok } = sandbox(t)
    seed(store, 'a')
    store.setFact('pause:claude', JSON.stringify({ reason: 'usage', until: Date.now() + 60_000 }))
    assert.match(await ok(['status']), /a \(app\): waiting for claude usage until \d/)
    seed(store, 'b', 'failed')
    store.setFact('pause:claude', JSON.stringify({ reason: 'signin', until: null }))
    assert.match(await ok(['status']), /a \(app\): waiting for a claude sign-in/)
    await ok(['retry', 'b'])
    assert.doesNotMatch(await ok(['status']), /sign-in/)
  })

  test('set lists settings with their meaning and changes one', async (t) => {
    const { store, ok, refused } = sandbox(t)
    assert.match(await ok(['set']), /maxWorkers = 4 {2}\(most workers at once\)/)
    await ok(['set', 'maxWorkers', '3'])
    assert.equal(store.settings().maxWorkers, 3)
    await refused(['set', 'maxWorkers', 'many'], /must be/)
    await refused(['set', 'nope', '1'], /unknown setting/)
    await refused(['set', 'modelDocs', 'codex'], /not installed/)
  })

  test('agents says what is installed', async (t) => {
    const { ok } = sandbox(t)
    const out = await ok(['agents'])
    assert.match(out, /^claude: installed\. Claude Code/m)
    assert.match(out, /^codex: not installed/m)
  })

  test('run --until-idle returns when there is nothing to do', async (t) => {
    const { ok } = sandbox(t)
    assert.match(await ok(['run', '--until-idle']), /Nothing left to do/)
  })

  test('doctor passes when nothing blocks and fails with a fix when something does', async (t) => {
    const { store, home, run, ok } = sandbox(t)
    const out = await ok(['doctor'])
    assert.match(out, /ok +Node /)
    assert.ok(out.includes(path.join(home, 'captain.md').slice(-20)), out)
    store.setSetting('modelCode', 'codex')
    const bad = await run(['doctor'])
    assert.equal(bad.code, 1)
    assert.match(bad.out, /PROBLEM codex is not installed/)
  })

  test('hello greets the first mate, quickly', async (t) => {
    const { home, store, ok } = sandbox(t)
    assert.match(await ok(['hello']), /no projects registered. Add one: .*project add/)
    seed(store, 'a', 'asking')
    store.raise('a', 'question', 'Which?')
    fs.writeFileSync(path.join(home, 'captain.md'), 'Always squash.\n')
    const began = Date.now()
    const out = await ok(['hello'])
    assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms under test load`)
    assert.match(out, /app: [\s\S]*Needs the captain:[\s\S]*QUESTION: a[\s\S]*Always squash/)
    assert.equal((await ok(['hello'], { env: { WINDLASS_WORKER: '1' } })).trimEnd().split('\n').length, 1)
  })

  test('hello never fails', async (t) => {
    const { dir, ok } = sandbox(t)
    fs.writeFileSync(path.join(dir, 'file'), '')
    assert.match(await ok(['hello'], { env: { WINDLASS_HOME: path.join(dir, 'file') } }), /doctor/)
  })

  test('guard blocks only when work is running and nobody listens', async (t) => {
    const { dir, store, run, ok } = sandbox(t)
    const guard = (input = '{}', env?: NodeJS.ProcessEnv) => run(['guard'], { input, env })
    const passes = async (input?: string, env?: NodeJS.ProcessEnv) => assert.deepEqual(await guard(input, env), { code: 0, out: '', err: '' })

    await passes()
    seed(store, 'dead', 'failed')
    seed(store, 'blocked', 'queued', { after: ['dead'] })
    seed(store, 'ask', 'asking')
    await passes()

    seed(store, 'q')
    const blocked = await guard()
    assert.equal(blocked.code, 2)
    assert.match(blocked.err, /node bin\/windlass\.mjs wait.*background/)
    assert.equal((await guard('not json')).code, 2)
    await passes('{"stop_hook_active":true}')
    await passes('{}', { WINDLASS_WORKER: '1' })
    await passes('{}', brokenHome(dir))
    store.setFact('waiter', String(Date.now()))
    await passes()
    store.setFact('waiter', String(Date.now() - 11_000))
    assert.equal((await guard()).code, 2)
    await ok(['pause'])
    await passes()
    await ok(['resume'])

    store.move('q', 'queued', 'cancelled')
    for (const state of ['working', 'checking', 'landing'] as const) {
      seed(store, state, state)
      assert.equal((await guard()).code, 2, state)
      store.move(state, state, 'cancelled')
    }
  })
})

/** A home that cannot be opened, to force an internal error. */
function brokenHome(dir: string): NodeJS.ProcessEnv {
  const file = path.join(dir, 'broken')
  fs.writeFileSync(file, '')
  return { WINDLASS_HOME: file }
}

test('news and wait print 20 items at a time, unseen first, and mark only those seen', async (t) => {
  const s = sandbox(t)
  s.store.saveProject(project())
  s.store.addTasks([{ id: 'a', project: 'app', title: 'a', brief: 'b' }])
  for (let i = 1; i <= 45; i++) s.store.raise('a', 'failed', `item ${i}.`)
  const printed = (out: string) => [...out.matchAll(/item (\d+)\./g)].map((m) => Number(m[1]))
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const unseen = () => s.store.openNews({ unseenOnly: true }).length

  const greeting = await s.ok(['hello'])
  assert.deepEqual(printed(greeting), range(1, 20))
  assert.match(greeting, /25 more item/)
  assert.equal(unseen(), 45)

  const first = await s.ok(['wait', '--timeout', '0'])
  assert.deepEqual(printed(first), range(1, 20))
  assert.match(first, /25 more item\(s\) still open: .* news shows the next ones/)
  assert.equal(unseen(), 25)
  assert.deepEqual(printed(await s.ok(['news'])), range(21, 40))
  assert.equal(unseen(), 5)
  assert.deepEqual(printed(await s.ok(['news'])), [...range(41, 45), ...range(1, 15)])
  assert.equal(unseen(), 0)
})

test('hello, guard and help still work inside a worker', async (t) => {
  const s = sandbox(t)
  const env = { WINDLASS_WORKER: 'x' }
  assert.match(await s.ok(['hello'], { env }), /^You are a windlass worker/)
  assert.equal(await s.ok(['guard'], { env }), '')
  assert.match(await s.ok(['help'], { env }), /Usage:/)
  assert.match(await s.ok(['land', '--help'], { env }), /land <id/)
})
