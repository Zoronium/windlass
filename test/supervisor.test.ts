import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { agentFor } from '../src/agents.ts'
import { launch } from '../src/proc.ts'
import { answerPrompt } from '../src/prompts.ts'
import { pauses, runSupervisor, supervisorAlive } from '../src/supervisor.ts'
import type { Proc } from '../src/types.ts'
import { eventually, fake, fk, root, running, unique, world } from './world.ts'

describe('supervisor: workers', { concurrency: 5 }, () => {
  test('work lands only on the captain\'s word, then its worktree goes', async (t) => {
    const w = world(t)
    w.add('a', { files: { 'a.txt': 'hello\n' }, summary: 'added a' })
    const base = w.git('rev-parse', 'main')
    await w.reach('a', 'ready')
    const news = execFileSync(process.execPath, [join(import.meta.dirname, '../bin/windlass.mjs'), 'news'], {
      encoding: 'utf8', env: { ...w.env, WINDLASS_HOME: w.home, WINDLASS_NO_SUPERVISOR: '1' },
    })
    assert.match(news, /\| added a\n  1 file changed[^\n]*\n  No check is configured/)
    await w.tick()
    assert.equal(w.task('a').state, 'ready')
    assert.equal(w.git('rev-parse', 'main'), base)

    // moved to landing without approval: refused
    w.store.move('a', 'ready', 'landing')
    await w.tick()
    assert.equal(w.task('a').state, 'ready')
    assert.equal(w.git('rev-parse', 'main'), base)

    const worktree = w.task('a').worktree!
    w.approve('a')
    await w.reach('a', 'landed')
    assert.equal(w.git('rev-parse', 'main'), w.task('a').headSha)
    assert.equal(existsSync(worktree), false)
    assert.equal(w.task('a').worktree, null)
    assert.equal(w.task('a').costUsd, 0.01)
    assert.equal(w.calls().length, 1)
  })

  test('a failing check is fed back and fixed, and what the check left behind is cleaned', async (t) => {
    const outside = join(root, `outside${unique()}`)
    mkdirSync(outside)
    writeFileSync(join(outside, 'precious.txt'), 'keep')
    const good = `FAKE: ${JSON.stringify({ files: { 'a.txt': 'good' } })}`
    const check = `
      const fs = require('node:fs')
      fs.writeFileSync('leftover.txt', 'x')
      fs.writeFileSync('readme.txt', 'scribbled')
      if (!fs.existsSync('link')) fs.symlinkSync(${JSON.stringify(outside)}, 'link', 'junction')
      if (fs.readFileSync('a.txt', 'utf8') !== 'good') { console.log(${JSON.stringify(good)}); process.exit(1) }
    `
    const w = world(t, { check: 'node check.cjs' }, { 'check.cjs': check })
    w.add('a', { files: { 'a.txt': 'bad' } })
    await w.reach('a', 'ready')
    assert.deepEqual(w.calls().map((c) => c.resume), [false, true])
    assert.match(w.prompt('a', 2), /did not pass verification[\s\S]*exited 1/)
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: w.task('a').worktree!, encoding: 'utf8' }), '')
    assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep')
    assert.match(w.store.openNews()[0]!.text, /The check passed/)
  })

  test('dirty and empty results are sent back, then failed with the evidence', async (t) => {
    const w = world(t)
    w.knownUsage()
    w.store.setSetting('maxAttempts', '2')
    w.add('dirty', { files: { 'a.txt': 'a' }, leaveDirty: true })
    w.add('empty', {})
    await w.until(() => ['dirty', 'empty'].every((id) => w.task(id).state === 'failed'), 'both to fail')
    const news = Object.fromEntries(w.store.openNews().map((n) => [n.taskId, n.text]))
    assert.match(news.dirty!, /after 2 attempts[\s\S]*fake-dirty\.txt/)
    assert.match(news.empty!, /No commits/)
    assert.equal(w.calls().length, 4)
  })

  test('a question is asked and the answer resumes the same session', async (t) => {
    const w = world(t)
    w.add('a', { status: 'blocked', question: 'Red or blue?' })
    await w.reach('a', 'asking')
    assert.equal(w.store.openNews()[0]!.text, 'Red or blue?')
    assert.equal((await w.tick()).idle, true)
    w.store.move('a', 'asking', 'queued', { nextPrompt: answerPrompt('Red or blue?', fk({ files: { 'a.txt': 'red' } })) })
    await w.reach('a', 'ready')
    const [first, second] = w.calls()
    assert.equal(second!.sessionId, first!.sessionId)
    assert.equal(second!.resume, true)
  })

  test('a crashed worker is resumed in the same session after a backoff', async (t) => {
    const w = world(t)
    w.add('a', { files: { 'a.txt': 'a' }, crashOnce: true })
    await w.until(() => w.task('a').attempts === 1, 'the crash')
    assert.equal((await w.tick()).idle, false)
    assert.equal(w.calls().length, 1, 'not before the backoff')
    w.later(11_000)
    await w.reach('a', 'ready')
    const [first, second] = w.calls()
    assert.equal(second!.sessionId, first!.sessionId)
    assert.equal(second!.resume, true)
    assert.match(w.prompt('a', 2), /^A restart interrupted you/)
  })

  test('a supervisor killed mid-run leaves every task launched exactly once', async (t) => {
    const w = world(t)
    w.knownUsage()
    // long enough that the first is still running when the third has started, even on a busy PC
    for (const id of ['a', 'b', 'c']) w.add(id, { files: { [`${id}.txt`]: id }, sleepMs: 25_000 })
    const script = join(w.dir, 'run.mjs')
    const source = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src', name)).href)
    writeFileSync(script, `
      import { openStore } from ${source('store.ts')}
      import { runSupervisor } from ${source('supervisor.ts')}
      await runSupervisor(openStore(${JSON.stringify(w.home)}), { untilIdle: true, overrides: { toast() {}, freeMB: () => 100000, tickMs: 100 } })
    `)
    const first = await launch({ command: process.execPath, args: [script], env: w.env, stdin: '' }, w.dir, {
      stdin: join(w.dir, 'in'), stdout: join(w.dir, 'out'), stderr: join(w.dir, 'err'),
    }, { supervisor: true })
    t.after(() => { if (running(first.pid)) process.kill(first.pid) })
    await eventually(() => w.store.liveRuns().length === 3 && w.calls().length === 3, 'three workers')
    assert.equal(await supervisorAlive(w.home), true)
    assert.equal(await runSupervisor(w.store, { untilIdle: true, overrides: w.overrides }), 'busy')
    process.kill(first.pid, 'SIGKILL')
    await eventually(async () => !(await supervisorAlive(w.home)), 'the lock to drop')
    assert.ok(w.calls().every((c) => running(c.pid)), 'workers survive the supervisor')

    assert.equal(await runSupervisor(w.store, { untilIdle: true, overrides: w.overrides }), 'idle')
    assert.deepEqual(w.store.tasks().map((x) => [x.state, x.attempts]), [['ready', 0], ['ready', 0], ['ready', 0]])
    assert.equal(w.calls().length, 3)
    assert.equal(await supervisorAlive(w.home), false)
  })

  test('a worker launched but never recorded is found, killed and requeued for free', async (t) => {
    const w = world(t)
    w.add('a', { files: { 'a.txt': 'a' }, sleepMs: 20_000 })
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const task = w.store.move('a', 'queued', 'working', { sessionId })!
    const dir = join(w.home, 'runs', 'a', '1')
    mkdirSync(dir, { recursive: true })
    const command = agentFor(task.model, w.home).launch({
      task, project: w.store.project('p')!, model: '', prompt: task.brief, sessionId, resume: false, budgetUsd: 0, env: w.env, runDir: dir,
    })
    const orphan: Proc = await launch(command, w.repo, { stdin: join(dir, 'prompt.txt'), stdout: join(dir, 'out.jsonl'), stderr: join(dir, 'err.txt') })
    await eventually(() => w.calls().length === 1 && readFileSync(join(dir, 'out.jsonl'), 'utf8').includes('init'), 'the orphan to start')

    w.store.setFact('paused', '1')
    await w.tick()
    assert.equal(w.task('a').state, 'working', 'a launch this recent may still be in progress')
    w.later(36_000)
    await w.tick()
    assert.equal(running(orphan.pid), false)
    assert.equal(w.task('a').state, 'queued')
    assert.equal(w.task('a').attempts, 0)
    w.store.setFact('paused', null)
    w.store.update('a', { nextPrompt: fk({ files: { 'a.txt': 'a' } }) })
    await w.reach('a', 'ready')
    assert.deepEqual(w.calls().map((c) => [c.sessionId, c.resume]), [[sessionId, false], [sessionId, true]])
  })

  test('a usage limit pauses that agent only, and lifts by itself', async (t) => {
    const w = world(t)
    writeFileSync(join(w.home, 'agents.json'), JSON.stringify({ other: { command: fake, args: ['-p', '--session-id', '{sessionId}'] } }))
    // an hour, so that a slow machine cannot outlast the limit before it is read
    w.add('a', { files: { 'a.txt': 'a' }, limited: true, resetsInMs: 3_600_000 })
    await w.until(() => pauses(w.store).length === 1, 'the pause')
    assert.deepEqual(pauses(w.store).map((p) => [p.agent, p.reason]), [['claude', 'usage']])
    w.add('b', { files: { 'b.txt': 'b' } })
    w.add('c', { files: { 'c.txt': 'c' } }, { model: 'other' })
    await w.reach('c', 'ready')
    assert.equal(w.task('b').state, 'queued')
    assert.equal((await w.tick()).idle, false)
    w.later(3_700_000)
    // the fake's own clock is real, so this run is told it is no longer limited
    w.store.update('a', { nextPrompt: fk({ files: { 'a.txt': 'a' } }) })
    await w.until(() => ['a', 'b'].every((id) => w.task(id).state === 'ready'), 'claude to recover')
    assert.equal(w.task('a').attempts, 0)
    assert.deepEqual(pauses(w.store), [])
  })

  test('a silent worker is killed and retried, and an urgent message interrupts one', async (t) => {
    const w = world(t)
    w.add('a', { sleepMs: 60_000 })
    await w.tick()
    await eventually(() => w.calls().length === 1, 'the worker')
    w.later(21 * 60_000)
    await w.tick()
    assert.equal(w.task('a').attempts, 1)
    assert.equal(running(w.calls()[0]!.pid), false)

    w.later(11_000)
    await w.tick()
    await eventually(() => w.calls().length === 2, 'the retry')
    w.store.queueMessage('a', fk({ files: { 'a.txt': 'now' } }))
    w.store.setFact('urgent:a', '1')
    await w.reach('a', 'ready')
    assert.equal(running(w.calls()[1]!.pid), false)
    assert.match(w.prompt('a', 3), /New instructions/)
    assert.equal(w.store.fact('urgent:a'), null)
  })

  test('a limit whose reset time has already passed still waits before the next try', async (t) => {
    const w = world(t)
    const script = join(w.dir, 'limited.js')
    writeFileSync(script, `
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'x' }))
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached, resets 2020-01-01T00:00:00Z' } }))
    `)
    w.env.WINDLASS_CODEX = script
    w.add('a', {}, { model: 'codex' })
    await w.until(() => pauses(w.store).length === 1, 'the pause')
    assert.ok(pauses(w.store)[0]!.until! > Date.now() + 30_000)
    await w.tick()
    assert.equal(w.task('a').state, 'queued')
    assert.equal(w.store.runs('a').length, 1)
  })
})

test('usage is read from a live log, so a second worker starts while the first still runs', async (t) => {
  const w = world(t)
  w.add('a', { lingerMs: 60_000, usage: { five_hour: 0.5, seven_day: 0.75 } })
  w.add('b', { lingerMs: 60_000, usage: { five_hour: 0.5, seven_day: 0.75 } })
  await eventually(async () => (await w.tick(), w.calls().length === 2), 'both workers')
  assert.equal(w.store.liveRuns().length, 2)
  assert.equal(JSON.parse(w.store.fact('usage:claude')!).windows.length, 2)
})

test('the usage ceiling is for the five-hour window, and other windows stop at 0.9', async (t) => {
  const w = world(t)
  const at = Date.now(), resetsAt = at + 3_600_000
  const starts = async (id: string, fact: object) => {
    w.store.setFact('usage:claude', JSON.stringify({ at, ...fact }))
    w.add(id, { sleepMs: 60_000 })
    await w.tick()
    const state = w.task(id).state
    w.store.move(id, state, 'cancelled')
    await w.tick()
    return state === 'working'
  }
  const both = (five: number, seven: number) => ({ windows: [{ name: 'five_hour', utilization: five, resetsAt }, { name: 'seven_day', utilization: seven, resetsAt }] })
  assert.equal(await starts('a', both(0.5, 0.75)), true)
  assert.equal(await starts('b', both(0.72, 0.1)), false)
  assert.equal(await starts('c', both(0.1, 0.92)), false)
  // facts stored before windows were kept
  assert.equal(await starts('d', { utilization: 0.75, resetsAt }), false)
  assert.equal(await starts('e', { utilization: 0.75, resetsAt: at + 86_400_000 }), true)
})
