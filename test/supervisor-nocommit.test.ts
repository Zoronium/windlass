// Agents that cannot write git data: windlass commits for them.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Project } from '../src/types.ts'
import { world } from './world.ts'

const script = fileURLToPath(new URL('./fake-nocommit.ts', import.meta.url))
const lines = (first: string) => `${first}\n2\n3\n4\n5\n6\n7\n8\n9\n10\n`

function crew(t: TestContext, project: Partial<Project> = {}, files: Record<string, string> = {}) {
  const w = world(t, project, files)
  const agent = { command: script, args: ['{promptFile}'], commits: false }
  writeFileSync(join(w.home, 'agents.json'), JSON.stringify({ nc: agent, blind: { ...agent, commands: false } }))
  const add = (id: string, options: object, model = 'nc') => w.add(id, options, { model })
  const inTree = (id: string, ...args: string[]) =>
    execFileSync('git', args, { cwd: w.task(id).worktree!, encoding: 'utf8', stdio: 'pipe' }).trim()
  const saved = (id: string) => w.git('for-each-ref', '--format=%(refname)', `refs/windlass/${id}`)
  return { ...w, add, inTree, saved }
}

/** Two tasks changing the same line, the first landed: the second now conflicts with main. */
async function conflicting(t: TestContext) {
  const w = crew(t, {}, { 'f.txt': lines('1') })
  w.add('a', { files: { 'f.txt': lines('A') } })
  w.add('b', { files: { 'f.txt': lines('B'), 'b.txt': 'b\n' } })
  await w.until(() => ['a', 'b'].every((id) => w.task(id).state === 'ready'), 'both ready')
  w.approve('a')
  await w.reach('a', 'landed')
  return w
}

async function landsBoth(w: Awaited<ReturnType<typeof conflicting>>) {
  await w.reach('b', 'ready')
  assert.equal(w.saved('b'), 'refs/windlass/b/before')
  w.approve('b')
  await w.reach('b', 'landed')
  assert.equal(w.git('show', 'main:f.txt'), `A\nB\n${lines('x').slice(2).trim()}`)
  assert.equal(w.git('show', 'main:b.txt'), 'b')
  assert.equal(w.saved('b'), '')
}

describe('supervisor: windlass commits', { concurrency: 4 }, () => {
  test('what a finished worker left is committed as the captain, under the task title', async (t) => {
    const w = crew(t)
    w.add('a', { files: { 'a.txt': 'a\n' }, summary: 'Added a.' })
    await w.reach('a', 'ready')
    assert.equal(w.inTree('a', 'log', '-1', '--format=%an|%s|%b'), 't|Title a|Added a.')
    assert.equal(w.inTree('a', 'status', '--porcelain'), '')
    assert.match(w.prompt('a', 1), /Don't commit, stage or switch branches/)
    assert.doesNotMatch(w.prompt('a', 1), /Commit all work/)
    w.approve('a')
    await w.reach('a', 'landed')
    assert.equal(w.git('show', 'main:a.txt'), 'a')
  })

  test('an agent that runs no commands is told windlass runs the check', async (t) => {
    const w = crew(t, { check: 'node -e 0' })
    w.add('a', { files: { 'a.txt': 'a' } }, 'blind')
    await w.reach('a', 'ready')
    assert.match(w.prompt('a', 1), /cannot run commands[\s\S]*windlass runs `node -e 0` itself/)
  })

  test('a worker hook cannot run during windlass’s commit', async (t) => {
    const w = crew(t)
    w.git('config', 'core.hooksPath', '.')
    w.add('a', { files: { 'pre-commit': '#!/bin/sh\ntouch hook-ran\nexit 1\n', 'good.txt': 'y' } })
    await w.reach('a', 'ready')
    assert.equal(existsSync(join(w.task('a').worktree!, 'hook-ran')), false)
    assert.equal(w.inTree('a', 'show', 'HEAD:good.txt'), 'y')
    assert.equal(w.store.runs('a').length, 1)
  })

  test('leftover conflict markers are never committed', async (t) => {
    const w = crew(t)
    w.add('a', { files: { 'a.txt': '<<<<<<< ours\n1\n=======\n2\n>>>>>>> theirs\n' }, fix: { 'a.txt': '12\n' } })
    await w.reach('a', 'ready')
    assert.match(w.prompt('a', 2), /Conflict markers are still in:[\s\S]*a\.txt/)
    assert.equal(w.inTree('a', 'log', '--format=%s', 'main..HEAD'), 'Title a')
    assert.equal(w.inTree('a', 'show', 'HEAD:a.txt'), '12')
  })

  test('a conflict is applied for the worker to resolve, with the old head saved until it lands', async (t) => {
    const w = await conflicting(t)
    const old = w.task('b').headSha!
    w.approve('b')
    await w.until(() => w.saved('b') !== '', 'b to be sent back')
    assert.equal(w.git('rev-parse', 'refs/windlass/b/before'), old)
    assert.match(w.task('b').nextPrompt!, /applied your work on top of[\s\S]*- f\.txt[\s\S]*Don't run git commands that write/)
    assert.doesNotMatch(w.task('b').nextPrompt!, /git rebase/)
    await landsBoth(w)
  })

  // what dying between the reset and the squash leaves behind, met on the way to a check or to a worker
  for (const next of ['checked', 'worked on'] as const) {
    test(`a reapply cut short is finished before the task is ${next}`, async (t) => {
      const w = await conflicting(t)
      const old = w.task('b').headSha!
      w.inTree('b', 'update-ref', 'refs/windlass/b/before', old)
      w.inTree('b', 'update-ref', 'refs/windlass/b/applying', old)
      w.inTree('b', 'reset', '-q', '--hard', 'main')
      writeFileSync(join(w.task('b').worktree!, 'b.txt'), 'half written')
      w.restart()
      if (next === 'checked') {
        w.approve('b')
        return landsBoth(w)
      }
      w.store.move('b', 'ready', 'queued')
      await landsBoth(w)
    })
  }
})
