import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensurePr, landPr } from '../src/forge.ts'

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'windlass forge '))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'base')
  git('checkout', '-q', '-b', 'work')
  git('commit', '-q', '--allow-empty', '-m', 'work')
  const file = join(root, 'gh.json')
  writeFileSync(file, JSON.stringify({ remote: join(root, '.git'), calls: [] }))
  const state = () => JSON.parse(readFileSync(file, 'utf8'))
  const set = (change: object) => writeFileSync(file, JSON.stringify({ ...state(), ...change }))
  const env = { ...process.env, FAKE_GH: file, WINDLASS_GH: fileURLToPath(new URL('./fake-gh.ts', import.meta.url)) }
  const where = { cwd: root, env }
  const open = () => ensurePr({ ...where, branch: 'work', base: 'main', title: 'A "quoted" title', body: 'line 1\nline 2', bodyFile: join(root, 'body.md') })
  return { where, state, set, open, git, root }
}

test('opening a PR twice gives the same one, and the body travels by file', async (t) => {
  const { open, state, root } = setup(t)
  const url = await open()
  assert.equal(await open(), url)
  assert.deepEqual(state().calls, ['list', 'create', 'list'])
  assert.equal(state().pr.body, 'line 1\nline 2')
  assert.equal(state().pr.title, 'A "quoted" title')
  assert.equal(existsSync(join(root, 'body.md')), false)
})

test('a PR merges only when green and still at the verified commit', async (t) => {
  const { open, where, set, state, git } = setup(t)
  const url = await open()
  const head = git('rev-parse', 'work')
  const land = (headSha = head) => landPr({ ...where, url, headSha, allowUnchecked: false })

  assert.deepEqual(await land(), { state: 'pending', unchecked: true })
  set({ checks: [{ name: 'ci', status: 'IN_PROGRESS' }] })
  assert.deepEqual(await land(), { state: 'pending' })
  set({ checks: [{ context: 'lint', state: 'PENDING' }] })
  assert.deepEqual(await land(), { state: 'pending' })
  set({ checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] })
  assert.deepEqual(await land(), { state: 'refused', reason: 'checks failed: ci.' })
  set({ checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'lint', state: 'SUCCESS' }] })
  assert.equal((await land('0'.repeat(40))).state, 'refused')
  assert.ok(!state().calls.includes('merge'), 'nothing was merged so far')
  assert.deepEqual(await land(), { state: 'merged' })
  assert.deepEqual(await land(), { state: 'merged' }, 'already merged')
  assert.equal(state().calls.filter((c: string) => c === 'merge').length, 1)
})
