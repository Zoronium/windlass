// Shared by the supervisor tests: a throwaway repo, home and fake agent per test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store.ts'
import { makeCtx, tick } from '../src/supervisor.ts'
import type { Overrides } from '../src/supervisor.ts'
import type { NewTask, Project, State } from '../src/types.ts'

export const root = mkdtempSync(join(tmpdir(), 'windlass sup '))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }))
export const fake = fileURLToPath(new URL('./fake-claude.ts', import.meta.url))
export const fakeGh = fileURLToPath(new URL('./fake-gh.ts', import.meta.url))
let count = 0
/** A number no other test in this file gets. */
export const unique = () => ++count

export const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
export const fk = (options: object) => `Do the thing.\nFAKE: ${JSON.stringify(options)}`

export async function eventually(what: () => unknown, label: string, ms = 30_000): Promise<void> {
  for (const end = Date.now() + ms; !(await what()); await sleep(50)) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${label}`)
  }
}

export function world(t: TestContext, project: Partial<Project> = {}, files: Record<string, string> = {}) {
  const dir = join(root, `w${++count}`)
  const repo = join(dir, 'repo')
  const home = join(dir, 'home')
  const calls = join(dir, 'fake')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 't')
  git('config', 'user.email', 't@example.invalid')
  git('config', 'core.autocrlf', 'false')
  for (const [name, content] of Object.entries({ 'readme.txt': 'base\n', ...files })) writeFileSync(join(repo, name), content)
  git('add', '-A')
  git('commit', '-q', '-m', 'base')

  const store = openStore(home)
  store.saveProject({ name: 'p', path: repo, base: 'main', check: null, setup: null, delivery: 'local', autoLand: false, fullProfile: false, ...project })
  const toasts: string[] = []
  let offset = 0
  let free = 100_000
  const env: NodeJS.ProcessEnv = { ...process.env, WINDLASS_CLAUDE: fake, WINDLASS_FAKE_DIR: calls }
  const overrides: Overrides = {
    env, now: () => Date.now() + offset, freeMB: () => free, tickMs: 100,
    toast: (title, body) => void toasts.push(`${title}\n${body}`),
  }
  let ctx = makeCtx(store, overrides)

  const w = {
    dir, repo, home, store, git, env, overrides, toasts,
    knownUsage: () => store.setFact('usage:claude', JSON.stringify({ utilization: 0.1, at: Date.now(), resetsAt: null })),
    restart: () => { ctx = makeCtx(store, overrides) },
    later: (ms: number) => { offset += ms },
    setFree: (mb: number) => { free = mb },
    add: (id: string, options: object, more: Partial<NewTask> = {}) =>
      store.addTasks([{ id, project: 'p', title: `Title ${id}`, brief: fk(options), ...more }])[0]!,
    task: (id: string) => store.task(id)!,
    calls: (): { sessionId: string; resume: boolean; pid: number }[] =>
      existsSync(join(calls, 'calls.jsonl')) ? readFileSync(join(calls, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
    prompt: (id: string, n: number) => readFileSync(join(home, 'runs', id, String(n), 'prompt.txt'), 'utf8'),
    tick: () => tick(store, ctx),
    /** Ticks until `done`, waiting for workers to exit in between so ticks stay cheap. */
    async until(done: () => boolean, label: string): Promise<void> {
      // Alone these take under 30 s; with the whole file at once on a busy PC, several times that.
      for (const end = Date.now() + 240_000; ;) {
        await w.tick()
        if (done()) return
        if (Date.now() > end) {
          assert.fail(`timed out waiting for ${label}: ${JSON.stringify(store.tasks().map((x) => [x.id, x.state, x.attempts, x.summary]))}`)
        }
        await eventually(() => store.liveRuns().every((r) => !running(r.pid)), 'workers to exit')
        await sleep(50)
      }
    },
    reach: (id: string, state: State) => w.until(() => w.task(id).state === state, `${id} to be ${state}`),
    approve: (id: string) => store.move(id, 'ready', 'landing', { approved: true }),
  }
  t.after(async () => {
    for (const x of store.tasks({ states: ['queued', 'working', 'checking'] })) store.move(x.id, x.state, 'cancelled')
    await w.tick()
    store.close()
  })
  return w
}
