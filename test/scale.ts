// Scale and crash proof with fake agents: node test/scale.ts [tasks] [kills]
// Real supervisor, git, worktrees, checks and landing. Only the model is fake.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openStore } from '../src/store.ts'
import type { NewTask, State } from '../src/types.ts'

const total = Number(process.argv[2] ?? 120)
const kills = Number(process.argv[3] ?? 2)
const PROJECTS = 4
const root = mkdtempSync(join(tmpdir(), 'windlass-scale-'))
const home = join(root, 'home')
const fakeDir = join(root, 'fake')
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()

const store = openStore(home)
store.setSetting('toasts', 'false')
store.setSetting('workerMB', '80') // a fake worker is a bare node process
store.setSetting('reserveMB', '500')
for (let p = 0; p < PROJECTS; p++) {
  const path = join(root, `repo ${p}`)
  mkdirSync(path)
  git(path, 'init', '-q', '-b', 'main')
  git(path, 'config', 'user.name', 'scale')
  git(path, 'config', 'user.email', 'scale@example.invalid')
  writeFileSync(join(path, 'README.md'), 'scale\n')
  git(path, 'add', '.')
  git(path, 'commit', '-qm', 'init')
  store.saveProject({ name: `p${p}`, path, base: 'main', check: 'git log -1 --oneline', setup: null, delivery: 'local', autoLand: true, fullProfile: false })
}
// Every fifth task waits for the one before it in the same project.
const tasks: NewTask[] = Array.from({ length: total }, (_, i) => ({
  project: `p${i % PROJECTS}`, id: `t${i}`, title: `Task ${i}`,
  brief: `Write a file.\nFAKE: ${JSON.stringify({ files: { [`f${i}.txt`]: `${i}\n` }, sleepMs: 1500 })}`,
  after: i % 5 === 4 && i >= PROJECTS ? [`t${i - PROJECTS}`] : [],
}))
store.addTasks(tasks)

const env = { ...process.env, WINDLASS_HOME: home, WINDLASS_CLAUDE: resolve('test/fake-claude.ts'), WINDLASS_FAKE_DIR: fakeDir }
const start = () => spawn(process.execPath, ['bin/windlass.mjs', 'run', '--until-idle'], { env, windowsHide: true, stdio: 'ignore' })
const began = Date.now()
const count = (...states: State[]) => store.tasks({ states }).length
let supervisor = start()
let killed = 0
let peak = 0
while (count('landed') < total) {
  await new Promise((done) => setTimeout(done, 250))
  peak = Math.max(peak, count('working'))
  if (killed < kills && count('landed') >= (total * (killed + 1)) / (kills + 2) && count('working') > 0) {
    execFileSync('taskkill', ['/PID', String(supervisor.pid), '/F'], { windowsHide: true, stdio: 'ignore' })
    killed++
    supervisor = start()
  }
  assert.equal(count('failed', 'asking', 'ready'), 0, JSON.stringify(store.openNews().slice(0, 3)))
  if (supervisor.exitCode !== null && count('landed') < total) assert.fail(`supervisor left with ${count('landed')} of ${total} landed`)
  if (Date.now() - began > 480_000) assert.fail(`too slow: ${count('landed')} of ${total}; ${JSON.stringify(store.tasks().filter((t) => t.state !== 'landed').slice(0, 3))}`)
}
const seconds = (Date.now() - began) / 1000
if (supervisor.exitCode === null) await new Promise((done) => supervisor.once('exit', done))

const launches = new Map<string, number>()
for (const line of readFileSync(join(fakeDir, 'calls.jsonl'), 'utf8').trim().split('\n')) {
  const { cwd } = JSON.parse(line)
  launches.set(cwd, (launches.get(cwd) ?? 0) + 1)
}
const repeated = [...launches.values()].filter((n) => n > 1).length
for (let i = 0; i < total; i++) assert.ok(existsSync(join(root, `repo ${i % PROJECTS}`, `f${i}.txt`)), `f${i}.txt did not land`)
assert.equal(launches.size, total, 'every task ran')
assert.equal(store.liveRuns().length, 0, 'no run left open')
assert.deepEqual(existsSync(join(home, 'wt')) ? readdirSync(join(home, 'wt')) : [], [], 'no worktree left behind')
store.close()
console.log(`${total} fake tasks landed in ${seconds.toFixed(0)} s; at most ${peak} at once; supervisor killed ${killed} times; tasks launched more than once: ${repeated}`)
assert.equal(repeated, 0, 'a task ran twice')
rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
