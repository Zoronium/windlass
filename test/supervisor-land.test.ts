import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pauses, runSupervisor } from '../src/supervisor.ts'
import { eventually, fakeGh, fk, root, running, unique, world } from './world.ts'

const lines = (first: string, last: string) => `${first}\n2\n3\n4\n5\n6\n7\n8\n9\n${last}\n`

describe('supervisor: landing and limits', { concurrency: 5 }, () => {
  test('a signed-out agent fails its task with directions and leaves its queue alone', async (t) => {
    const w = world(t)
    const script = join(w.dir, 'signed-out.js')
    writeFileSync(script, 'console.log("Not logged in. Please run login.")\nprocess.exit(1)\n')
    writeFileSync(join(w.home, 'agents.json'), JSON.stringify({ locked: { command: script, args: ['{promptFile}'] } }))
    w.add('a', {}, { model: 'locked' })
    await w.reach('a', 'failed')
    w.add('b', {}, { model: 'locked' })
    assert.equal(await runSupervisor(w.store, { untilIdle: true, overrides: w.overrides }), 'idle')
    assert.equal(w.task('b').state, 'queued')
    assert.deepEqual(pauses(w.store), [{ agent: 'locked', reason: 'signin', until: null }])
    assert.match(w.store.openNews()[0]!.text, /locked is not signed in[\s\S]*retry a/)
  })

  test('only one Claude worker starts until usage is known, and again when it is stale', async (t) => {
    const w = world(t)
    for (const id of ['a', 'b', 'c']) w.add(id, { files: { [id]: id } })
    await w.tick()
    assert.equal(w.store.liveRuns().length, 1)
    await eventually(() => w.calls().length === 1 && w.store.liveRuns().every(r => !running(r.pid)), 'first worker to finish')
    await w.tick()
    assert.equal(w.store.liveRuns().length, 2)
    await w.until(() => w.store.tasks({ states: ['ready'] }).length === 3, 'all ready')
    w.later(5 * 60 * 60_000)
    for (const id of ['d', 'e']) w.add(id, { files: { [id]: id } })
    await w.tick()
    assert.equal(w.store.liveRuns().length, 1)
    await w.reach('e', 'ready')
  })

  test('maxWorkers and memory limit the crew, but a busy PC still gets one worker', async (t) => {
    const w = world(t)
    w.knownUsage()
    for (const id of ['a', 'b', 'c', 'd']) w.add(id, { sleepMs: 40_000 })
    const working = () => w.store.tasks({ states: ['working'] }).length
    w.setFree(599)
    await w.tick()
    assert.equal(working(), 0)
    w.setFree(600)
    await w.tick()
    await w.tick()
    assert.equal(working(), 1)
    w.setFree(2300)
    await w.tick()
    assert.equal(working(), 2, 'the young worker still counts as memory to be claimed')
    w.setFree(100_000)
    w.store.setSetting('maxWorkers', '3')
    await w.tick()
    assert.equal(working(), 3)
  })

  test('dependencies run in order and a scout\'s report reaches its dependent', async (t) => {
    const w = world(t)
    w.add('look', { report: 'THE-FINDINGS' }, { kind: 'scout' })
    w.add('do', { files: { 'a.txt': 'a' } }, { after: ['look'] })
    await w.tick()
    assert.equal(w.task('do').state, 'queued')
    await w.reach('do', 'ready')
    assert.equal(w.task('look').state, 'reported')
    assert.match(w.prompt('do', 1), /THE-FINDINGS/)
  })

  test('two tasks on different lines both land, the second rebased and rechecked', async (t) => {
    const log = join(root, `checks${unique()}`)
    const w = world(t, { check: 'node check.cjs' }, {
      'f.txt': lines('1', '10'), 'check.cjs': `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x')`,
    })
    w.knownUsage()
    w.add('a', { files: { 'f.txt': lines('A', '10') } })
    w.add('b', { files: { 'f.txt': lines('1', 'B') } })
    // both verified on the same base, then both approved
    await w.until(() => ['a', 'b'].every((id) => w.task(id).state === 'ready'), 'both ready')
    for (const id of ['a', 'b']) w.approve(id)
    await w.until(() => ['a', 'b'].every((id) => w.task(id).state === 'landed'), 'both to land')
    assert.equal(w.git('show', 'main:f.txt'), lines('A', 'B').trim())
    assert.equal(readFileSync(log, 'utf8'), 'xxx')
  })

  test('several landings in one project take turns instead of rechecking each other', async (t) => {
    const log = join(root, `checks${unique()}`)
    const w = world(t, { check: 'node check.cjs' }, { 'check.cjs': `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x')` })
    w.knownUsage()
    const ids = ['a', 'b', 'c', 'd']
    for (const id of ids) w.add(id, { files: { [`${id}.txt`]: id } })
    await w.until(() => ids.every((id) => w.task(id).state === 'ready'), 'all ready')
    for (const id of ids) w.approve(id)
    await w.until(() => ids.every((id) => w.task(id).state === 'landed'), 'all landed')
    assert.ok(readFileSync(log, 'utf8').length <= 2 * ids.length, `${readFileSync(log, 'utf8').length} checks`)
  })

  test('autoLand tasks in one project are each checked exactly once', async (t) => {
    const log = join(root, `checks${unique()}`)
    const w = world(t, { autoLand: true, check: 'node check.cjs' }, { 'check.cjs': `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x')` })
    w.knownUsage()
    const ids = ['a', 'b', 'c', 'd']
    for (const id of ids) w.add(id, { files: { [`${id}.txt`]: id } })
    await w.until(() => ids.every((id) => w.task(id).state === 'landed'), 'all landed')
    assert.equal(readFileSync(log, 'utf8'), 'xxxx')
  })

  test('a task waiting its turn to land takes no worker slot', async (t) => {
    const w = world(t, { autoLand: true, check: 'node -e "setTimeout(() => {}, 40000)"' })
    w.knownUsage()
    const other = join(w.dir, 'other')
    execFileSync('git', ['clone', '-q', w.repo, other])
    w.store.saveProject({ ...w.store.project('p')!, name: 'q', path: other, check: null })
    w.store.setSetting('maxWorkers', '2')
    w.add('a', { files: { 'a.txt': 'a' } })
    w.add('b', { files: { 'b.txt': 'b' } })
    w.add('c', { sleepMs: 30_000 }, { project: 'q' })
    await w.tick()
    assert.equal(w.task('c').state, 'queued', 'both slots are taken')
    await eventually(async () => {
      await w.tick()
      return w.task('c').state === 'working'
    }, 'c to start')
    assert.deepEqual(['a', 'b'].map((id) => w.task(id).state), ['checking', 'checking'])
  })

  test('a reported scout gives up its worktree unless it committed, and can still be steered', async (t) => {
    const w = world(t)
    w.knownUsage()
    w.add('look', { report: 'first', files: { 'scratch.txt': 'x' }, commit: false }, { kind: 'scout' })
    w.add('wrote', { report: 'r', files: { 'kept.txt': 'x' } }, { kind: 'scout' })
    await w.until(() => ['look', 'wrote'].every((id) => w.task(id).state === 'reported'), 'both reports')
    await w.tick()
    const worktree = join(w.home, 'wt', 'look')
    assert.equal(w.task('look').worktree, null)
    assert.equal(existsSync(worktree), false)
    assert.equal(w.git('branch', '--list', 'windlass/look'), '')
    assert.equal(existsSync(join(w.task('wrote').worktree!, 'kept.txt')), true)

    // died after removing the worktree and branch, before recording it
    w.store.update('look', { worktree })
    await w.tick()
    assert.equal(w.task('look').worktree, null)

    w.store.move('look', 'reported', 'queued', { nextPrompt: fk({ report: 'second' }) })
    await w.until(() => w.task('look').report === 'second' && w.task('look').state === 'reported', 'the second report')
    assert.deepEqual(w.calls().filter((c) => c.sessionId === w.task('look').sessionId).map((c) => c.resume), [false, true])
  })

  test('conflicting edits are sent back to the worker, never landed', async (t) => {
    const w = world(t, { autoLand: true }, { 'f.txt': 'base\n' })
    w.knownUsage()
    w.store.setSetting('maxAttempts', '2')
    w.add('a', { files: { 'f.txt': 'from a\n' } })
    w.add('b', { files: { 'f.txt': 'from b\n' } })
    await w.tick()
    assert.equal(w.task('a').state, 'working')
    assert.equal(w.task('b').state, 'working')
    assert.equal(w.task('a').baseSha, w.task('b').baseSha)
    await w.until(() => w.task('a').state === 'landed' && w.task('b').state === 'failed', 'a to land and b to give up')
    assert.equal(w.git('show', 'main:f.txt'), 'from a')
    assert.match(w.prompt('b', 2), /conflicts in:[\s\S]*f\.txt/)
  })

  test('the captain\'s uncommitted edit survives a landing', async (t) => {
    const w = world(t)
    w.add('a', { files: { 'readme.txt': 'from the worker\n' } })
    await w.reach('a', 'ready')
    writeFileSync(join(w.repo, 'readme.txt'), 'captain was here\n')
    const base = w.git('rev-parse', 'main')
    w.approve('a')
    await w.tick()
    assert.equal(w.task('a').state, 'ready')
    assert.equal(w.task('a').approved, false)
    assert.equal(readFileSync(join(w.repo, 'readme.txt'), 'utf8'), 'captain was here\n')
    assert.equal(w.git('rev-parse', 'main'), base)
    assert.match(w.store.openNews()[0]!.text, /Not landed: .*checkout/)
  })

  test('news is toasted once, in one batch, and quiet keeps to questions and failures', async (t) => {
    const w = world(t)
    w.knownUsage()
    w.store.setSetting('quiet', 'true')
    w.store.setFact('paused', '1')
    for (const id of ['x', 'y', 'z']) w.add(id, {})
    w.store.raise('x', 'question', 'Which one?')
    w.store.raise('y', 'failed', 'It broke\nlong evidence')
    w.store.raise('z', 'ready', 'Done')
    await w.tick()
    w.restart()
    await w.tick()
    assert.deepEqual(w.toasts, ['windlass: 2 items\nQuestion: Title x. Which one?\nFailed: Title y. It broke'])
    w.store.setSetting('toasts', 'false')
    w.store.raise('x', 'failed', 'again')
    await w.tick()
    assert.equal(w.toasts.length, 1)
  })

  test('setup runs once per worktree, and its failure costs an attempt', async (t) => {
    const log = join(root, `setups${unique()}`)
    const w = world(t, { setup: 'node setup.cjs' }, {
      'setup.cjs': `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, 'x'); fs.writeFileSync('installed.txt', 'y')`,
    })
    w.add('a', { files: { 'a.txt': 'a' }, crashOnce: true })
    await w.until(() => w.task('a').attempts === 1, 'the crash')
    w.later(11_000)
    await w.reach('a', 'ready')
    assert.equal(readFileSync(log, 'utf8'), 'x')

    w.store.saveProject({ ...w.store.project('p')!, setup: 'exit 3' })
    w.store.setSetting('maxAttempts', '1')
    w.add('b', {})
    await w.reach('b', 'failed')
    assert.match(w.store.openNews().at(-1)!.text, /setup command failed/)
    assert.equal(w.calls().length, 2)
  })

  test('a PR is opened, waits for green checks, merges and cleans up', async (t) => {
    const w = world(t, { delivery: 'pr' })
    const remote = join(w.dir, 'remote.git')
    execFileSync('git', ['clone', '-q', '--bare', w.repo, remote])
    w.git('remote', 'add', 'origin', remote)
    const file = join(w.dir, 'gh.json')
    writeFileSync(file, JSON.stringify({ remote, calls: [], checks: [{ name: 'ci', status: 'QUEUED' }] }))
    const gh = () => JSON.parse(readFileSync(file, 'utf8'))
    Object.assign(w.env, { FAKE_GH: file, WINDLASS_GH: fakeGh })

    w.add('a', { files: { 'a.txt': 'a' }, summary: 'added a' })
    await w.reach('a', 'ready')
    assert.equal(w.task('a').prUrl, 'https://example.invalid/pr/1')
    assert.match(w.store.openNews()[0]!.text, /example\.invalid\/pr\/1/)
    const worktree = w.task('a').worktree!
    w.approve('a')
    await w.tick()
    assert.equal(w.task('a').state, 'landing')
    writeFileSync(file, JSON.stringify({ ...gh(), checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }] }))
    w.later(20_000)
    await w.reach('a', 'landed')
    assert.equal(gh().calls.filter((c: string) => c === 'create').length, 1)
    assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:a.txt'], { encoding: 'utf8' }), 'a')
    assert.equal(existsSync(worktree), false)
    assert.equal(w.task('a').worktree, null)
  })
})
