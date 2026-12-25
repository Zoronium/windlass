import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { freemem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { alive, aliveAll, cleanEnv, freeMB, killTree, launch, runShell } from '../src/proc.ts'
import { type Proc, WindlassError } from '../src/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'windlass proc ü '))
const started: Proc[] = []
after(() => {
  for (const p of started) killTree(p)
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

const files = (name: string) => ({ stdin: join(dir, `${name}.in`), stdout: join(dir, `${name}.out`), stderr: join(dir, `${name}.err`) })
const node = (script: string, stdin = '') => ({ command: process.execPath, args: ['-e', script], env: process.env, stdin })
const sleeper = 'setInterval(() => {}, 1000)'
const exists = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function until<T>(get: () => T): Promise<T> {
  for (let i = 0; i < 100; i++) {
    try {
      const value = get()
      if (value) return value
    } catch {}
    await sleep(100)
  }
  throw new Error('timed out waiting')
}
async function start(name: string, script: string, stdin = '') {
  const p = await launch(node(script, stdin), dir, files(name))
  started.push(p)
  return p
}
/** A script that starts a grandchild which only a tree kill can reach, and records its PID. */
const withGrandchild = (pidFile: string) => `
  const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { detached: true, stdio: 'ignore' })
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))
  ${sleeper}`
const pidIn = (file: string) => until(() => Number(readFileSync(file, 'utf8')))

test('launch feeds stdin and captures stdout and stderr in files', async () => {
  const f = files('io')
  await start('io', 'process.stdin.on("data", d => { process.stdout.write("got " + d); process.stderr.write("oops") })', 'héllo')
  assert.equal(await until(() => readFileSync(f.stdout, 'utf8')), 'got héllo')
  assert.equal(await until(() => readFileSync(f.stderr, 'utf8')), 'oops')
})

test('launch reports the real start time even for a process that exits at once', async () => {
  const before = Date.now()
  const p = await start('quick', '')
  assert.ok(p.pidStart >= before - 2000 && p.pidStart <= Date.now() + 2000)
})

test('launch rejects a missing executable or directory', async () => {
  await assert.rejects(launch({ ...node(''), command: 'no-such-program-xyz' }, dir, files('x')), WindlassError)
  await assert.rejects(launch(node(''), join(dir, 'missing'), files('y')), WindlassError)
})

test('alive needs both the PID and its start time to match', async () => {
  const p = await start('alive', sleeper)
  assert.equal(alive(p), true)
  assert.equal(alive({ pid: p.pid, pidStart: p.pidStart - 60_000 }), false)
  const dead = { pid: 2 ** 30, pidStart: p.pidStart }
  assert.deepEqual(aliveAll([p, dead, { pid: p.pid, pidStart: 0 }, p]), [true, false, false, true])
  assert.deepEqual(aliveAll([]), [])

  killTree({ pid: p.pid, pidStart: 0 }) // wrong identity: must not be touched
  assert.equal(alive(p), true)
  killTree(p)
  assert.equal(alive(p), false)
  killTree(p)
})

test('killTree kills grandchildren', async () => {
  const pidFile = join(dir, 'grandchild.pid')
  const p = await start('tree', withGrandchild(pidFile))
  const grandchild = await pidIn(pidFile)
  assert.equal(exists(grandchild), true)
  killTree(p)
  await until(() => !exists(grandchild))
})

test('a launched process outlives the process that launched it', async () => {
  const script = join(dir, 'launcher.mjs')
  writeFileSync(script, `
    import { launch } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/proc.ts')).href)}
    const l = ${JSON.stringify({ command: process.execPath, args: ['-e', sleeper], stdin: '' })}
    console.log(JSON.stringify(await launch({ ...l, env: process.env }, ${JSON.stringify(dir)}, ${JSON.stringify(files('outlive'))})))
  `)
  const p: Proc = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }))
  started.push(p)
  assert.equal(alive(p), true)
})

for (const tree of [false, true]) test(`a worker survives taskkill /F${tree ? ' /T' : ''} of its supervisor`, async () => {
  const script = join(dir, `doomed-${tree}.mjs`)
  const pidFile = join(dir, `doomed-${tree}.json`)
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs'
    import { launch } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/proc.ts')).href)}
    const p = await launch({ command: process.execPath, args: ['-e', ${JSON.stringify(sleeper)}], env: process.env, stdin: '' }, ${JSON.stringify(dir)}, ${JSON.stringify(files('doomed'))})
    writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify(p))
    ${sleeper}
  `)
  const launcher = await launch({ command: process.execPath, args: [script], env: process.env, stdin: '' }, dir,
    files(`supervisor-${tree}`), { supervisor: true })
  started.push(launcher)
  const p: Proc = await until(() => JSON.parse(readFileSync(pidFile, 'utf8')))
  started.push(p)
  try {
    execFileSync('taskkill', ['/PID', String(launcher.pid), '/F', ...(tree ? ['/T'] : [])], { stdio: 'pipe' })
  } finally {
    if (alive(launcher)) process.kill(launcher.pid, 'SIGKILL')
  }
  await until(() => !exists(launcher.pid))
  assert.equal(alive(p), true)
})

test('launch passes arguments, folder and environment through untouched', async () => {
  const cwd = join(dir, "w [1] & b ü's")
  mkdirSync(cwd)
  const program = join(cwd, 'node [2].exe')
  copyFileSync(process.execPath, program)
  const f = { stdin: join(cwd, 'in [x]'), stdout: join(cwd, 'out [x]'), stderr: join(cwd, 'err [x]') }
  const args = ['', 'a b', 'say "hi"', 'C:\\end\\', 'x\\\\"y', '%PATH% & echo $env:PATH | ^', '[*]', 'héllo ü']
  const script = 'console.log(JSON.stringify([process.argv.slice(1), process.cwd(), process.env, require("fs").readFileSync(0, "utf8")]))'
  for (const modules of ['C:\\made up', undefined]) {
    const env: NodeJS.ProcessEnv = { ...cleanEnv(), WL_TEST: 'é & "q"' }
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key]
    if (modules) env.PSModulePath = modules
    const p = await launch({ command: program, args: ['-e', script, '--', ...args], env, stdin: 'ïn' }, cwd, f)
    started.push(p)
    const [gotArgs, gotCwd, gotEnv, stdin] = await until(() => JSON.parse(readFileSync(f.stdout, 'utf8')))
    assert.deepEqual(gotArgs, args)
    assert.equal(gotCwd, cwd)
    assert.equal(stdin, 'ïn')
    assert.equal(gotEnv.WL_TEST, 'é & "q"')
    assert.equal(gotEnv.PSModulePath, modules)
    assert.deepEqual(Object.keys(gotEnv).filter(k => k.startsWith('WL_')), ['WL_TEST'])
  }
})

/** Counts visible console windows, before and then repeatedly until the stop file appears. */
const countWindows = String.raw`
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Windows {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static int Count() {
    int count = 0;
    EnumWindows((h, l) => {
      var s = new StringBuilder(99); GetClassName(h, s, 99); var name = s.ToString();
      if (IsWindowVisible(h) && (name == "ConsoleWindowClass" || name.StartsWith("CASCADIA"))) count++;
      return true;
    }, IntPtr.Zero);
    return count;
  }
}
'@
$before = [Windows]::Count()
[IO.File]::WriteAllText("$env:WL_TEST_DIR\counting", '')
$peak = $before
$until = (Get-Date).AddSeconds(20)
while (-not (Test-Path -LiteralPath "$env:WL_TEST_DIR\stop") -and (Get-Date) -lt $until) { $peak = [Math]::Max($peak, [Windows]::Count()); Start-Sleep -Milliseconds 100 }
"$before $peak"
`

test('a console program started by a worker opens no visible window', async () => {
  const watcher = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', countWindows],
    { env: { ...cleanEnv(), PSModulePath: '', WL_TEST_DIR: dir }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  watcher.stdout.on('data', d => { out += d })
  const gone = new Promise(done => watcher.once('close', done))
  await until(() => existsSync(join(dir, 'counting')))
  const done = join(dir, 'console-done')
  await start('console', `
    require('node:child_process').spawnSync('cmd.exe', ['/c', 'ping -n 3 127.0.0.1 >nul'], { windowsHide: false })
    require('node:fs').writeFileSync(${JSON.stringify(done)}, 'ok')`)
  await until(() => existsSync(done))
  writeFileSync(join(dir, 'stop'), '')
  await gone
  const [before, peak] = out.trim().split(' ').map(Number)
  assert.equal(peak, before)
})

const shell = (command: string, timeoutMs = 20_000) => runShell(command, dir, { timeoutMs, logPath: join(dir, 'shell.log') })

test('a check cannot leave a detached process behind on normal exit', async () => {
  const pidFile = join(dir, 'detached.pid')
  writeFileSync(join(dir, 'detached.js'), withGrandchild(pidFile).replace(/setInterval\(\(\) => \{\}, 1000\)$/, 'c.unref()'))
  const result = await shell(`"${process.execPath}" detached.js`).promise
  assert.equal(result.code, 0)
  const pid = await pidIn(pidFile)
  await until(() => !exists(pid))
})

test('runShell returns the exit code and a tail without colour codes', async () => {
  writeFileSync(join(dir, 'out.js'), 'console.log("x".repeat(9000)); console.log("\\x1b[31mred\\x1b[0m"); process.exit(3)')
  const r = await shell(`"${process.execPath}" out.js && echo not reached`).promise
  assert.equal(r.code, 3)
  assert.equal(r.timedOut, false)
  assert.equal(r.tail.length, 4000)
  assert.match(r.tail, /x\r?\nred\r?\n$/)
  assert.equal(readFileSync(join(dir, 'shell.log'), 'utf8').includes('x'.repeat(9000)), true)
})

test('runShell kills the whole tree on timeout and on kill()', async () => {
  for (const how of ['timeout', 'kill']) {
    const pidFile = join(dir, `${how}.pid`)
    writeFileSync(join(dir, `${how}.js`), withGrandchild(pidFile))
    const run = shell(`"${process.execPath}" ${how}.js`, how === 'timeout' ? 3000 : 20_000)
    const grandchild = await pidIn(pidFile)
    if (how === 'kill') run.kill()
    const r = await run.promise
    assert.equal(r.code, null)
    assert.equal(r.timedOut, how === 'timeout')
    await until(() => !exists(grandchild))
    run.kill()
  }
})

test('runShell uses the given environment, else one without our session variables', async () => {
  const run = (env?: NodeJS.ProcessEnv) =>
    runShell('echo [%CLAUDECODE%][%WL_TEST%]', dir, { timeoutMs: 20_000, logPath: join(dir, 'env.log'), env }).promise
  const saved = process.env.CLAUDECODE
  process.env.CLAUDECODE = '1'
  try {
    assert.match((await run()).tail, /\[%CLAUDECODE%\]/)
    assert.match((await run({ ...process.env, WL_TEST: 'mine' })).tail, /\[1\]\[mine\]/)
  } finally {
    if (saved === undefined) delete process.env.CLAUDECODE
    else process.env.CLAUDECODE = saved
  }
})

test('runShell rejects a missing directory', async () => {
  await assert.rejects(runShell('echo hi', join(dir, 'missing'), { timeoutMs: 1000, logPath: join(dir, 'n.log') }).promise, WindlassError)
})

test('freeMB is in megabytes', () => {
  assert.ok(Math.abs(freeMB() - freemem() / 1048576) < 500)
})

test('cleanEnv drops only the variables tying a child to our session', () => {
  const env = {
    CLAUDECODE: '1', claude_code_session_id: 'x', CLAUDE_CODE_MESSAGING_TOKEN: 'x', Claude_Effort: 'high',
    CLAUDE_AGENT_SDK_VERSION: '1', CLAUDE_CODE_OAUTH_TOKEN: 'keep', CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe', PATH: 'p',
    // OpenCode works in PWD, not in its real working directory: it once edited the wrong project
    PWD: 'C:\\captain', OldPwd: 'C:\\captain', INIT_CWD: 'C:\\captain',
  }
  assert.deepEqual(Object.keys(cleanEnv(env)), ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_GIT_BASH_PATH', 'PATH', 'NoDefaultCurrentDirectoryInExePath'])
  assert.equal(env.CLAUDECODE, '1')
  // The copy is a plain object, so Windows' `Path` spelling is preserved as is.
  assert.equal(Object.entries(cleanEnv()).find(([k]) => k.toUpperCase() === 'PATH')?.[1], process.env.PATH)
})

test('findByCommandLine finds a process by text in its command line, with its identity', async () => {
  const { findByCommandLine } = await import('../src/proc.ts')
  const needle = `windlass-needle-${process.pid}-${Date.now()}`
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', needle], { stdio: 'ignore', windowsHide: true })
  try {
    await sleep(500)
    const found = findByCommandLine([needle.toUpperCase(), ''])
    assert.deepEqual(found.map((p) => p.pid), [child.pid])
    assert.equal(alive(found[0]!), true)
    assert.deepEqual(findByCommandLine([`${needle}-no`]), [])
  } finally {
    child.kill()
  }
})
