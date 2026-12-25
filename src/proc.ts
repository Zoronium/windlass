import { executable, system32, redact } from './safety.ts'
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { type Launch, type Proc, WindlassError } from './types.ts'

const powershell = executable('powershell')

function exists(pid: number): boolean {
  if (!(pid > 0)) return false // kill(0) would mean our own process group
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Creation time (ms) of each running PID, from one PowerShell. A PID that is gone, or belongs to
 * someone we may not inspect (so not ours), is left out. A failed query throws: it must never
 * read as "dead", or a second worker would be started.
 */
function startTimes(pids: number[]): Map<number, number> {
  const times = new Map<number, number>()
  const wanted = [...new Set(pids)].filter(exists)
  if (wanted.length === 0) return times
  // .NET rather than Get-Process: an inherited PSModulePath can stop cmdlets from loading.
  const script = `foreach ($i in @(${wanted.map(Number).join(',')})) {
    try { $t = [Diagnostics.Process]::GetProcessById($i).StartTime.ToUniversalTime()
      [string]$i + ' ' + ([DateTimeOffset]$t).ToUnixTimeMilliseconds() }
    catch { [string]$i + ' -' } }`
  let out: string
  try {
    out = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 60_000 })
  } catch (e) {
    throw new WindlassError(`Could not query running processes: ${(e as Error).message}`)
  }
  const answers = new Map(out.trim().split(/\r?\n/).map(line => line.split(' ') as [string, string]))
  for (const pid of wanted) {
    const answer = answers.get(String(pid))
    if (!answer) throw new WindlassError(`Could not query process ${pid}: ${out}`)
    if (answer !== '-') times.set(pid, Number(answer))
  }
  return times
}

export function aliveAll(ps: Proc[]): boolean[] {
  const times = startTimes(ps.map(p => p.pid))
  return ps.map(p => {
    const start = times.get(p.pid)
    return start !== undefined && Math.abs(start - p.pidStart) <= 2000
  })
}

export function alive(p: Proc): boolean {
  return aliveAll([p])[0]!
}

const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

/** One argument quoted by the rules Windows programs use to split their command line. */
const quote = (a: string) => (a && !/[\s"]/.test(a) ? a : '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"')

const getEnv = (env: NodeJS.ProcessEnv, name: string) =>
  Object.entries(env).find(([k]) => k.toUpperCase() === name.toUpperCase())?.[1]

/** Only real programs: a .cmd shim would hand the arguments to cmd.exe, which reads them differently. */
function findProgram(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
  const dirs = /[\\/]/.test(command) ? [cwd] : (getEnv(env, 'PATH') ?? '').split(';').filter(isAbsolute)
  const names = /\.(exe|com)$/i.test(command) ? [command] : [command + '.exe', command + '.com']
  for (const dir of dirs) {
    for (const name of names) {
      const file = resolve(cwd, dir, name)
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file
    }
  }
  throw new WindlassError(`Cannot start ${command}: no such program`)
}

/*
 * A detached child has no console, so each console program it starts opens a visible window. The
 * worker therefore gets a hidden console of its own, from a PowerShell that exits right away (which
 * also leaves no parent chain back to us). CreateProcess is called directly because Start-Process
 * cannot redirect to a path containing [ or ]. Everything arrives in variables, never as script text.
 */
const starter = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class Windlass {
  [StructLayout(LayoutKind.Sequential)] struct Startup {
    public int cb; public IntPtr reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
    public short show, reserved2; public IntPtr reserved3, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] struct Started { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder line, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref Startup s, out Started p);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
    public long processTime, jobTime; public uint flags; public UIntPtr min, max;
    public uint active; public UIntPtr affinity; public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
    public BasicLimit basic; public IoCounters io; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  static IntPtr waiting;
  public static uint Finish() {
    try { WaitForSingleObject(waiting, 0xffffffff); uint code; GetExitCodeProcess(waiting, out code); return code; }
    finally { CloseHandle(waiting); }
  }
  public static string Start(string app, string line, string cwd, IntPtr input, IntPtr output, IntPtr error, bool wait, bool useJob) {
    var s = new Startup();
    s.cb = Marshal.SizeOf(s);
    s.flags = 0x101; // use these handles, and show the window as told: hidden
    s.input = input; s.output = output; s.error = error;
    Started p;
    if (!CreateProcessW(app, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x14 /* new console, suspended */, IntPtr.Zero, cwd, ref s, out p)) throw new Win32Exception();
    IntPtr job = IntPtr.Zero;
    bool started = false;
    try {
      if (useJob) {
        job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimit(); limits.basic.flags = 0x2000; // KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) || !AssignProcessToJobObject(job, p.process)) throw new Win32Exception();
        IntPtr copy;
        // The worker owns the last job handle; descendants must not inherit it.
        if (!DuplicateHandle(GetCurrentProcess(), job, p.process, out copy, 0, false, 2)) throw new Win32Exception();
      }
      long created, exited, kernel, user;
      if (!GetProcessTimes(p.process, out created, out exited, out kernel, out user)) throw new Win32Exception();
      if (ResumeThread(p.thread) == 0xffffffff) throw new Win32Exception();
      started = true;
      if (wait) waiting = p.process;
      return p.pid + " " + (created / 10000 - 11644473600000L);
    } finally {
      if (!started) TerminateProcess(p.process, 1);
      if (job != IntPtr.Zero) CloseHandle(job);
      CloseHandle(p.thread);
      if (!started || !wait) CloseHandle(p.process);
    }
  }
}
'@
  $share = [IO.FileShare]'ReadWrite, Delete, Inheritable'
  $in = New-Object IO.FileStream($env:WL_IN, 'Open', 'Read', $share)
  $out = New-Object IO.FileStream($env:WL_OUT, 'Create', 'Write', $share)
  if ($env:WL_ERR -eq $env:WL_OUT) { $err = $out } else { $err = New-Object IO.FileStream($env:WL_ERR, 'Create', 'Write', $share) }
  $app = $env:WL_APP; $line = $env:WL_LINE; $cwd = $env:WL_CWD; $answer = $env:WL_ANSWER; $exitFile = $env:WL_EXIT; $useJob = $env:WL_SUPERVISOR -ne "1"
  # PowerShell rewrites PSModulePath for itself; give the worker the one it was meant to have.
  [Environment]::SetEnvironmentVariable('PSModulePath', $null) # drop it first: its spelling would stick
  $env:PSModulePath = $env:WL_MODULES
  foreach ($name in 'APP', 'LINE', 'CWD', 'IN', 'OUT', 'ERR', 'MODULES', 'ANSWER', 'EXIT', 'SUPERVISOR') { [Environment]::SetEnvironmentVariable("WL_$name", $null) }
  $result = [Windlass]::Start($app, $line, $cwd, $in.SafeFileHandle.DangerousGetHandle(), $out.SafeFileHandle.DangerousGetHandle(), $err.SafeFileHandle.DangerousGetHandle(), [bool]$exitFile, $useJob)
} catch { $result = "error $_"; if (-not $answer) { $answer = $env:WL_ANSWER } }
[IO.File]::WriteAllText($answer, $result)
if ($exitFile -and $result -notlike 'error *') { [IO.File]::WriteAllText($exitFile, [string][Windlass]::Finish()) }
`

export async function launch(l: Launch, cwd: string, files: { stdin: string; stdout: string; stderr: string }, opts: { supervisor?: boolean } = {}): Promise<Proc> {
  if (!isDirectory(cwd)) throw new WindlassError(`Cannot start ${l.command}: no such directory ${cwd}`)
  const program = findProgram(l.command, cwd, l.env)
  writeFileSync(files.stdin, l.stdin)
  const answer = resolve(`${files.stdin}.launch`)
  rmSync(answer, { force: true })
  // Ours would break PowerShell 5.1 if it came from PowerShell 7, so it starts without one.
  const env = Object.fromEntries(Object.entries(l.env).filter(([k]) => !['PSMODULEPATH', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'].includes(k.toUpperCase())))
  Object.assign(env, {
    WL_SUPERVISOR: opts.supervisor ? '1' : '0', WL_EXIT: '',
    WL_APP: program, WL_LINE: [program, ...l.args].map(quote).join(' '), WL_CWD: resolve(cwd), WL_ANSWER: answer,
    WL_IN: resolve(files.stdin), WL_OUT: resolve(files.stdout), WL_ERR: resolve(files.stderr),
    NoDefaultCurrentDirectoryInExePath: '1',
    WL_MODULES: getEnv(l.env, 'PSModulePath') ?? '',
  })
  // Wait for exit only, with no pipes: the worker inherits PowerShell's handles and would hold them open.
  const shell = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', starter],
    { cwd: system32, env, stdio: 'ignore', windowsHide: true, timeout: 30_000 })
  let problem = ''
  await new Promise<void>(done => {
    shell.once('exit', () => done()).once('error', e => {
      problem = e.message
      done()
    })
  })
  const result = existsSync(answer) ? readFileSync(answer, 'utf8') : ''
  rmSync(answer, { force: true })
  const match = /^(\d+) (\d+)$/.exec(result)
  if (!match) throw new WindlassError(`Cannot start ${l.command}: ${result || problem || 'PowerShell did not answer in 30 s'}`)
  return { pid: Number(match[1]), pidStart: Number(match[2]) }
}

/** Closing the worker's job handle kills its descendants, including detached ones. */
export function killTree(p: Proc): void {
  if (!alive(p)) return
  try {
    process.kill(p.pid, 'SIGKILL')
  } catch (e) {
    if (alive(p)) throw new WindlassError('Could not kill process ' + p.pid + ': ' + (e as Error).message)
  }
  for (let i = 0; i < 3; i++) if (!alive(p)) return
  throw new WindlassError('Could not kill process ' + p.pid)
}

function readTail(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length)
    return stripVTControlCharacters(buffer.toString('utf8', 0, read))
  } finally {
    closeSync(fd)
  }
}

export function runShell(command: string, cwd: string, opts: { timeoutMs: number; logPath: string; env?: NodeJS.ProcessEnv }): { promise: Promise<{ code: number | null; timedOut: boolean; tail: string }>; kill(): void } {
  let killed = false
  let timedOut = false
  let worker: Proc | null = null
  const kill = () => { killed = true; if (worker) killTree(worker) }
  const promise = new Promise<{ code: number | null; timedOut: boolean; tail: string }>((done, fail) => {
    if (!isDirectory(cwd)) return fail(new WindlassError(`Cannot run "${command}" in ${cwd}: no such directory`))
    const input = `${opts.logPath}.in`
    const answer = `${opts.logPath}.launch`
    const exitFile = `${opts.logPath}.exit`
    for (const file of [answer, exitFile]) rmSync(file, { force: true })
    writeFileSync(input, '')
    const app = resolve(system32, 'cmd.exe')
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? cleanEnv()) }
    for (const key of Object.keys(env)) {
      if (['PSMODULEPATH', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'].includes(key.toUpperCase())) delete env[key]
    }
    env.NoDefaultCurrentDirectoryInExePath = '1'
    Object.assign(env, {
      WINDLASS_WORKER: env.WINDLASS_WORKER || 'check', WL_SUPERVISOR: '0',
      WL_APP: app, WL_LINE: `${quote(app)} /d /s /c "${command}"`, WL_CWD: resolve(cwd),
      WL_IN: resolve(input), WL_OUT: resolve(opts.logPath), WL_ERR: resolve(opts.logPath),
      WL_ANSWER: resolve(answer), WL_EXIT: resolve(exitFile), WL_MODULES: getEnv(opts.env ?? process.env, 'PSModulePath') ?? '',
    })
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', starter],
      { cwd: system32, env, windowsHide: true, stdio: 'ignore' })
    const poll = setInterval(() => {
      if (worker || !existsSync(answer)) return
      const match = /^(\d+) (\d+)$/.exec(readFileSync(answer, 'utf8'))
      if (match) {
        worker = { pid: Number(match[1]), pidStart: Number(match[2]) }
        if (killed) killTree(worker)
      }
    }, 50)
    const timer = setTimeout(() => { if (!killed) { timedOut = true; kill() } }, opts.timeoutMs)
    const cleanup = () => {
      clearInterval(poll); clearTimeout(timer)
      for (const file of [input, answer, exitFile]) rmSync(file, { force: true })
    }
    child.once('error', e => { cleanup(); fail(new WindlassError(`Cannot run "${command}": ${e.message}`)) })
    child.once('exit', () => {
      const code = existsSync(exitFile) ? Number(readFileSync(exitFile, 'utf8')) : null
      const result = existsSync(answer) ? readFileSync(answer, 'utf8') : 'launcher did not answer'
      const tail = existsSync(opts.logPath) ? redact(readTail(opts.logPath), opts.env).slice(-4000) : ''
      cleanup()
      if (code === null && !killed) fail(new WindlassError(`Cannot run "${command}": ${result}`))
      else done({ code: killed ? null : code, timedOut, tail })
    })
  })
  return { promise, kill }
}

export function freeMB(): number {
  return Math.round(freemem() / 1024 / 1024)
}

const SESSION_VARS = new Set([
  // Where the captain's shell was. Some agents believe these over their real working directory.
  'PWD', 'OLDPWD', 'INIT_CWD',
  'CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_AGENT_SDK_MCP_NO_PREFIX', 'CLAUDE_AGENT_SDK_VERSION',
  ...[
    'ENTRYPOINT', 'EXECPATH', 'SESSION_ID', 'SESSION_ATTENDED', 'CHILD_SESSION', 'CHILD_NOTES_DIR', 'SIMPLE',
    'HOST_SESSION_ID', 'HOST_SHORT_SCRATCHPAD', 'HOST_SHORT_TEMP_DIRS', 'MESSAGING_SOCKET', 'MESSAGING_TOKEN',
    'SDK_HAS_HOST_AUTH_REFRESH', 'DESKTOP_APP_VERSION', 'DISABLE_CRON', 'DISABLE_TERMINAL_TITLE', 'EAGER_FLUSH',
    'EMIT_STARTUP_TIMING', 'EMIT_TOOL_USE_SUMMARIES', 'ENABLE_ASK_USER_QUESTION_TOOL',
    'ENABLE_SDK_FILE_CHECKPOINTING', 'REPORT_FINDINGS', 'STARTER_READS_FOLDER_SETTINGS',
    'STARTUP_FAILURE_RESULTS', 'TERMINAL_MCP_TOOLS',
  ].map(name => `CLAUDE_CODE_${name}`),
])

export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_VARS.has(name.toUpperCase()) && name.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH')), NoDefaultCurrentDirectoryInExePath: '1' }
}

const finder = `$needles = $env:WL_NEEDLES -split [char]10
foreach ($p in ([wmisearcher]'SELECT ProcessId, CommandLine, CreationDate FROM Win32_Process').Get()) {
  if ($p.ProcessId -eq $PID -or -not $p.CommandLine) { continue }
  foreach ($n in $needles) {
    if ($p.CommandLine.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    $t = [Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToUniversalTime()
    [string]$p.ProcessId + ' ' + ([DateTimeOffset]$t).ToUnixTimeMilliseconds()
    break
  }
}`

/** Processes whose command line contains any needle: how a worker nobody recorded is found. */
export function findByCommandLine(needles: string[]): Proc[] {
  const wanted = needles.filter(n => n.length >= 16 && !/\p{Cc}/u.test(n))
  if (!wanted.length) return []
  let out: string
  try {
    // by environment variable, so the query's own command line can never match
    out = execFileSync(`${system32}\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-Command', finder],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 60_000, env: { ...process.env, WL_NEEDLES: wanted.join('\n') } })
  } catch (e) {
    throw new WindlassError(`Could not search running processes: ${(e as Error).message}`)
  }
  return out.split(/\r?\n/).filter(Boolean)
    .map(line => line.split(' ').map(Number) as [number, number])
    .filter(([pid]) => pid !== process.pid)
    .map(([pid, pidStart]) => ({ pid, pidStart }))
}
