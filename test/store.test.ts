import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { homeDir, openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'
import { DEFAULTS, WindlassError } from '../src/types.ts'
import type { NewTask, Project } from '../src/types.ts'

const project = (name = 'app', over: Partial<Project> = {}): Project => ({
  name, path: 'C:\\code\\app', base: 'main', check: null, setup: null,
  delivery: 'local', autoLand: false, fullProfile: false, ...over,
})

/** A fresh home on disk; `open` may be called again for a second handle or a reopen. */
function sandbox(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'windlass-store-'))
  const opened: Store[] = []
  t.after(() => {
    for (const s of opened) s.close()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const open = () => {
    const s = openStore(home)
    opened.push(s)
    return s
  }
  return { home, open }
}

test('homeDir follows WINDLASS_HOME, else the user profile', (t) => {
  const before = process.env.WINDLASS_HOME
  t.after(() => {
    if (before === undefined) delete process.env.WINDLASS_HOME
    else process.env.WINDLASS_HOME = before
  })
  process.env.WINDLASS_HOME = 'some/where'
  assert.equal(homeDir(), path.resolve('some/where'))
  process.env.WINDLASS_HOME = ''
  assert.equal(homeDir(), path.join(os.homedir(), '.windlass'))
})

test('openStore creates the folder', (t) => {
  const { home } = sandbox(t)
  const nested = path.join(home, 'a', 'b')
  const s = openStore(nested)
  s.close()
  assert.equal(s.home, nested)
  assert.ok(fs.statSync(nested).isDirectory())
})

test('saveProject inserts or replaces by name', (t) => {
  const s = sandbox(t).open()
  assert.equal(s.project('app'), null)
  s.saveProject(project('app'))
  const changed = project('app', { base: 'dev', check: 'npm test', autoLand: true, delivery: 'pr' })
  s.saveProject(changed)
  assert.deepEqual(s.project('app'), changed)
  assert.deepEqual(s.projects(), [changed])
  s.removeProject('app')
  s.removeProject('app')
  assert.deepEqual(s.projects(), [])
})

const task = (title: string, over: Partial<NewTask> = {}): NewTask => ({ project: 'app', title, brief: 'do it', ...over })

/** A store that already knows the project "app". */
function ready(t: TestContext) {
  const box = sandbox(t)
  const s = box.open()
  s.saveProject(project())
  return { ...box, s }
}

const refuses = (fn: () => unknown, message: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof WindlassError && message.test(e.message))

test('addTasks fills in the defaults', (t) => {
  const { s } = ready(t)
  const before = Date.now()
  const [a] = s.addTasks([task('Fix the Login bug!')])
  const { createdAt, updatedAt, ...rest } = a
  assert.ok(createdAt >= before && updatedAt === createdAt)
  assert.deepEqual(rest, {
    id: 'fix-the-login-bug', project: 'app', kind: 'code', title: 'Fix the Login bug!', brief: 'do it',
    model: 'claude:sonnet', priority: 0, after: [], state: 'queued', branch: 'windlass/fix-the-login-bug',
    baseSha: null, worktree: null, sessionId: null, attempts: 0, notBefore: 0, nextPrompt: null,
    approved: false, headSha: null, prUrl: null, costUsd: 0, summary: null, question: null, report: null,
  })
  assert.deepEqual(s.task(a.id), a)
  assert.equal(s.task('nope'), null)
})

test('the model defaults by kind from settings', (t) => {
  const { s } = ready(t)
  s.setSetting('modelScout', 'opus')
  const made = s.addTasks([task('a', { kind: 'docs' }), task('b', { kind: 'scout' }), task('c', { model: 'x' })])
  assert.deepEqual(made.map((x) => x.model), ['claude:haiku', 'opus', 'x'])
})

test('generated ids are slugs, unique, short and never Windows names', (t) => {
  const { s } = ready(t)
  const ids = (...titles: string[]) => s.addTasks(titles.map((x) => task(x))).map((x) => x.id)
  assert.deepEqual(ids('Same', 'same', '!!!', 'CON', 'lpt1'), ['same', 'same-2', 'task', 'con-2', 'lpt1-2'])
  assert.deepEqual(ids('same'), ['same-3'])
  const long = 'a'.repeat(39) + ' tail'
  assert.deepEqual(ids(long, long), ['a'.repeat(39), 'a'.repeat(38) + '-2'])
})

test('a generated id does not steal an explicit id from later in the batch', (t) => {
  const { s } = ready(t)
  const made = s.addTasks([task('Deploy'), task('other', { id: 'deploy' })])
  assert.deepEqual(made.map((x) => x.id), ['deploy-2', 'deploy'])
})

test('addTasks is all or nothing and names the culprit', (t) => {
  const { s } = ready(t)
  s.addTasks([task('taken')])
  const bad: [NewTask[], RegExp][] = [
    [[task('x', { id: 'Bad_Id' })], /Bad_Id/],
    [[task('x', { id: 'a'.repeat(49) })], /aaaa/],
    [[task('x', { id: 'nul' })], /nul/],
    [[task('x', { id: 'com0' })], /com0/],
    [[task('x', { id: 'taken' })], /taken/],
    [[task('x', { id: 'dup' }), task('y', { id: 'dup' })], /dup/],
    [[task('x', { project: 'ghost' })], /ghost/],
    [[task('  ')], /title/],
    [[task('blank', { brief: ' \n' })], /blank/],
    [[task('x', { after: ['missing'] })], /missing/],
    [[task('x', { id: 'self', after: ['self'] })], /self/],
    [[task('d', { id: 'down', after: ['p'] }), task('p', { id: 'p', after: ['q'] }), task('q', { id: 'q', after: ['p'] })], /cycle.*\b[pq]\b/],
  ]
  for (const [batch, message] of bad) refuses(() => s.addTasks([task('good one'), ...batch]), message)
  assert.deepEqual(s.tasks().map((x) => x.id), ['taken'])
})

test('after may name existing tasks or later ones in the batch', (t) => {
  const { s } = ready(t)
  s.addTasks([task('old')])
  const [first] = s.addTasks([task('first', { after: ['second', 'old'] }), task('second')])
  assert.deepEqual(first.after, ['second', 'old'])
  assert.deepEqual(s.waitingOn('first'), ['second', 'old'])
})

test('tasks() lists oldest first and filters by state and project', (t) => {
  const { s } = ready(t)
  s.saveProject(project('web'))
  s.addTasks([task('z'), task('y', { project: 'web' }), task('x', { priority: 9 })])
  s.move('x', 'queued', 'cancelled')
  const ids = (f?: Parameters<Store['tasks']>[0]) => s.tasks(f).map((x) => x.id)
  assert.deepEqual(ids(), ['z', 'y', 'x'])
  assert.deepEqual(ids({ states: ['queued'] }), ['z', 'y'])
  assert.deepEqual(ids({ project: 'web' }), ['y'])
  assert.deepEqual(ids({ states: ['cancelled'], project: 'app' }), ['x'])
  assert.deepEqual(ids({ states: [] }), [])
})

test('removeProject refuses while tasks are unfinished and keeps history', (t) => {
  const { s } = ready(t)
  s.addTasks([task('one')])
  refuses(() => s.removeProject('app'), /one/)
  assert.ok(s.project('app'))
  s.move('one', 'queued', 'cancelled')
  s.removeProject('app')
  assert.equal(s.project('app'), null)
  assert.equal(s.task('one')?.state, 'cancelled')
})

test('update changes fields, not state', (t) => {
  const { s } = ready(t)
  const [a] = s.addTasks([task('a')])
  const out = s.update('a', { approved: true, costUsd: 1.5, after: [], summary: 's', worktree: undefined })
  assert.equal(out.approved, true)
  assert.equal(out.costUsd, 1.5)
  assert.equal(out.summary, 's')
  assert.equal(out.state, 'queued')
  assert.ok(out.updatedAt >= a.updatedAt)
  assert.deepEqual(s.task('a'), out)
  assert.equal(s.update('a', { summary: null }).summary, null)
  refuses(() => s.update('ghost', {}), /ghost/)
})

test('update refuses dependencies that are unknown or would loop', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a'), task('b', { after: ['a'] })])
  refuses(() => s.update('a', { after: ['ghost'] }), /ghost/)
  refuses(() => s.update('a', { after: ['b'] }), /cycle/)
  assert.deepEqual(s.task('a')?.after, [])
})

test('move is compare-and-swap', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a')])
  const news = s.raise('a', 'failed', 'boom')
  assert.equal(s.move('a', 'working', 'checking', { summary: 'no' }), null)
  assert.equal(s.task('a')?.summary, null)
  assert.deepEqual(s.openNews(), [news])
  const moved = s.move('a', ['working', 'queued'], 'cancelled', { sessionId: 's1', attempts: 1 })
  assert.equal(moved?.state, 'cancelled')
  assert.equal(moved?.sessionId, 's1')
  assert.equal(moved?.attempts, 1)
  assert.deepEqual(s.task('a'), moved)
  assert.deepEqual(s.openNews(), [])
  refuses(() => s.move('ghost', 'queued', 'working'), /ghost/)
})

test('move refuses what MOVES forbids, for any state in from', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a')])
  refuses(() => s.move('a', 'queued', 'landed'), /queued.*landed/)
  refuses(() => s.move('a', ['queued', 'landed'], 'working'), /landed.*working/)
  assert.equal(s.task('a')?.state, 'queued')
})

test('two handles racing one move: exactly one wins', (t) => {
  const { s, open } = ready(t)
  const other = open()
  s.addTasks([task('a')])
  const results = [s.move('a', 'queued', 'working'), other.move('a', 'queued', 'working')]
  assert.equal(results.filter(Boolean).length, 1)
})

test('two processes competing for tasks win each exactly once', async (t) => {
  const { s, home } = ready(t)
  const ids = s.addTasks(Array.from({ length: 200 }, (_, i) => task(`n${i}`))).map((x) => x.id)
  const script = `
    const { openStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)})
    const s = openStore(process.argv[1])
    const won = s.tasks().filter((t) => s.move(t.id, 'queued', 'working')).map((t) => t.id)
    s.close()
    console.log(JSON.stringify(won))`
  const run = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, home])
    return JSON.parse(stdout) as string[]
  }
  const [a, b] = await Promise.all([run(), run()])
  assert.deepEqual([...a, ...b].sort(), [...ids].sort())
})

test('processes opening a new home at once all succeed', async (t) => {
  const { home } = sandbox(t)
  const script = `
    const { openStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)})
    for (let i = 0; i < 10; i++) {
      const s = openStore(process.argv[1] + '/' + i)
      s.setFact('pid' + process.pid, 'here')
      s.close()
    }`
  await Promise.all(Array.from({ length: 6 }, () =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, home])))
})

test('runnable: queued, due, dependencies done; priority then age', (t) => {
  const { s } = ready(t)
  s.addTasks([
    task('low'), task('high', { priority: 5 }), task('later'), task('low2'),
    task('dep'), task('scout'), task('blocked', { after: ['dep', 'scout'] }), task('dropped'),
    task('orphan', { after: ['dropped'] }),
  ])
  s.update('later', { notBefore: 1000 })
  s.move('dep', 'queued', 'working')
  s.move('scout', 'queued', 'working')
  s.move('dropped', 'queued', 'cancelled')
  const ids = (now: number) => s.runnable(now).map((x) => x.id)
  assert.deepEqual(ids(999), ['high', 'low', 'low2'])
  assert.deepEqual(ids(1000), ['high', 'low', 'later', 'low2'])
  s.move('scout', 'working', 'reported')
  assert.deepEqual(s.waitingOn('blocked'), ['dep'])
  s.move('dep', 'working', 'checking')
  s.move('dep', 'checking', 'landing')
  s.move('dep', 'landing', 'landed')
  assert.deepEqual(ids(999), ['high', 'low', 'low2', 'blocked'])
  assert.deepEqual(s.waitingOn('blocked'), [])
  assert.deepEqual(s.waitingOn('orphan'), ['dropped'])
})

test('runnable stays under 100 ms with 1000 tasks', (t) => {
  const { s } = ready(t)
  s.addTasks(Array.from({ length: 1000 }, (_, i) =>
    task(`t${i}`, { id: `t${i}`, after: i % 2 ? [`t${i - 1}`] : [], priority: i === 998 ? 1 : 0 })))
  for (let i = 0; i < 100; i += 2) {
    s.move(`t${i}`, 'queued', 'working')
    s.move(`t${i}`, 'working', 'reported')
  }
  const started = performance.now()
  const found = s.runnable(Date.now())
  const ms = performance.now() - started
  const expected = ['t998']
  for (let i = 1; i < 100; i += 2) expected.push(`t${i}`)
  for (let i = 100; i < 998; i += 2) expected.push(`t${i}`)
  assert.deepEqual(found.map((x) => x.id), expected)
  assert.ok(ms < 100, `took ${ms} ms`)
})

test('runs are recorded, and ending twice keeps the first ending', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a'), task('b')])
  const base = { taskId: 'a', pid: 10, pidStart: 111, logPath: 'x.jsonl', startedAt: 5 }
  const first = s.startRun(base)
  assert.deepEqual(first, { ...base, id: first.id, endedAt: null, outcome: null })
  const second = s.startRun({ ...base, startedAt: 6 })
  const other = s.startRun({ ...base, taskId: 'b' })
  s.endRun(first.id, 'done', 9)
  s.endRun(first.id, 'crashed', 20)
  assert.deepEqual(s.runs('a'), [{ ...first, endedAt: 9, outcome: 'done' }, second])
  assert.deepEqual(s.liveRuns(), [second, other])
})

test('messages are taken once, oldest first, per task', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a'), task('b')])
  assert.equal(s.hasMessages('a'), false)
  s.queueMessage('a', 'one')
  s.queueMessage('b', 'theirs')
  s.queueMessage('a', 'two')
  assert.equal(s.hasMessages('a'), true)
  assert.deepEqual(s.takeMessages('a'), ['one', 'two'])
  assert.deepEqual(s.takeMessages('a'), [])
  assert.equal(s.hasMessages('a'), false)
  assert.equal(s.hasMessages('b'), true)
})

test('raise is idempotent while the item is open', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a'), task('b')])
  const q = s.raise('a', 'question', 'which?')
  assert.deepEqual(q, { id: q.id, taskId: 'a', kind: 'question', text: 'which?', createdAt: q.createdAt, seenAt: null, closedAt: null })
  assert.deepEqual(s.raise('a', 'question', 'which?'), q)
  const other = s.raise('a', 'question', 'why?')
  const theirs = s.raise('b', 'ready', 'ok')
  assert.deepEqual(s.openNews(), [q, other, theirs])
  s.closeNews('a')
  assert.deepEqual(s.openNews(), [theirs])
  assert.notEqual(s.raise('a', 'question', 'which?').id, q.id)
})

test('markSeen hides items from unseenOnly and keeps the first time', (t) => {
  const { s } = ready(t)
  s.addTasks([task('a')])
  const one = s.raise('a', 'report', '1')
  const two = s.raise('a', 'report', '2')
  s.markSeen([])
  s.markSeen([one.id])
  const seenAt = s.openNews()[0].seenAt
  assert.ok(seenAt)
  s.markSeen([one.id])
  assert.equal(s.openNews()[0].seenAt, seenAt)
  assert.deepEqual(s.openNews({ unseenOnly: true }), [two])
  assert.equal(s.openNews().length, 2)
})

test('settings overlay saved values on the defaults', (t) => {
  const { s } = ready(t)
  assert.deepEqual(s.settings(), DEFAULTS)
  s.setSetting('maxWorkers', '3')
  s.setSetting('quiet', 'true')
  s.setSetting('usageCeiling', '0.5')
  s.setSetting('runBudgetUsd', '0')
  const out = s.setSetting('modelCode', 'opus')
  assert.deepEqual(out, { ...DEFAULTS, maxWorkers: 3, quiet: true, usageCeiling: 0.5, runBudgetUsd: 0, modelCode: 'opus' })
  assert.deepEqual(s.settings(), out)
})

test('setSetting names the valid keys or the bad value', (t) => {
  const { s } = ready(t)
  refuses(() => s.setSetting('nope', '1'), /nope.*maxWorkers/)
  refuses(() => s.setSetting('toString', '1'), /maxWorkers/)
  const bad = [
    ['maxWorkers', '0'], ['maxWorkers', '1.5'], ['maxAttempts', '0'], ['usageCeiling', '1.1'],
    ['reserveMB', '-1'], ['workerMB', 'Infinity'], ['stuckMinutes', 'abc'], ['runBudgetUsd', ' '],
    ['quiet', 'yes'], ['modelDocs', ''],
  ]
  for (const [key, value] of bad) refuses(() => s.setSetting(key, value), new RegExp(`${key}.*"${value}"`))
  assert.deepEqual(s.settings(), DEFAULTS)
})

test('facts can be set, replaced and cleared', (t) => {
  const { s } = ready(t)
  assert.equal(s.fact('k'), null)
  s.setFact('k', 'a')
  s.setFact('k', 'b')
  assert.equal(s.fact('k'), 'b')
  s.setFact('k', null)
  assert.equal(s.fact('k'), null)
})

test('reopening the file keeps everything', (t) => {
  const { s, open } = ready(t)
  s.addTasks([task('a'), task('b', { after: ['a'] })])
  s.startRun({ taskId: 'a', pid: 1, pidStart: 2, logPath: 'l', startedAt: 3 })
  s.queueMessage('a', 'hi')
  s.raise('a', 'ready', 'r')
  s.setSetting('toasts', 'false')
  s.setFact('k', 'v')
  const snapshot = (x: Store) => [x.projects(), x.tasks(), x.runs('a'), x.openNews(), x.settings(), x.fact('k')]
  const before = snapshot(s)
  s.close()
  s.close()
  const again = open()
  assert.deepEqual(snapshot(again), before)
  assert.deepEqual(again.takeMessages('a'), ['hi'])
})

test('atomic commits everything or nothing, and facts lists by prefix', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'windlass-atomic-'))
  const store = openStore(home)
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }) })
  assert.throws(() => store.atomic(() => {
    store.setFact('pause:a', '1')
    store.atomic(() => store.setFact('pause:b', '2'))
    throw new Error('boom')
  }), /boom/)
  assert.deepEqual(store.facts('pause:'), [])
  store.atomic(() => store.setFact('pause:a', '1'))
  store.setFact('paused', '1')
  assert.deepEqual(store.facts('pause:'), [{ key: 'pause:a', value: '1' }])
})

test('a database with the old running cost total opens and sums the tasks', () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'windlass cost ')), 'home')
  let s = openStore(home)
  s.saveProject({ name: 'p', path: home, base: 'main', check: null, setup: null, delivery: 'local', autoLand: false, fullProfile: false })
  s.addTasks([{ id: 'a', project: 'p', title: 'a', brief: 'b' }])
  s.update('a', { costUsd: 2 })
  s.close()
  const db = new DatabaseSync(path.join(home, 'windlass.db'))
  db.exec(`INSERT INTO facts VALUES ('cost-total', '999');
    CREATE TRIGGER cost_total_update AFTER UPDATE OF costUsd ON tasks BEGIN UPDATE facts SET value = '999' WHERE key = 'cost-total'; END;`)
  db.close()
  s = openStore(home)
  assert.equal(s.totalCost(), 2)
  s.update('a', { costUsd: 3 })
  assert.equal(s.totalCost(), 3)
  assert.equal(s.fact('cost-total'), null)
  s.close()
  fs.rmSync(path.dirname(home), { recursive: true, force: true })
})
