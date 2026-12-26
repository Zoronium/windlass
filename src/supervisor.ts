import { redact, summaryFence } from './safety.ts'
import { errTail as boundedErrTail, newUsage } from './claude.ts'
// The supervisor: one idempotent tick() that moves every task forward from what is on disk.
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import net from 'node:net'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentFor, parseModel } from './agents.ts'
import { ensurePr, landPr } from './forge.ts'
import * as git from './git.ts'
import { aliveAll, cleanEnv, findByCommandLine, freeMB, killTree, launch, runShell } from './proc.ts'
import { conflictPrompt, firstPrompt, fixPrompt, noResultPrompt, restartPrompt, steerPrompt } from './prompts.ts'
import type { Store } from './store.ts'
import { toast } from './toast.ts'
import { MOVES, OTHER_WINDOWS_CEILING, WindlassError } from './types.ts'
import type { Agent, NewsKind, Proc, Project, Run, RunReport, State, Task } from './types.ts'

const LINGER_MS = 30_000
const YOUNG_MS = 30_000
const UNKNOWN_RESET_MS = 15 * 60_000
// A reset time already past would otherwise relaunch a limited agent on every tick.
const MIN_PAUSE_MS = 60_000
// Longer than launch() waits for its starter, which may create the worker late.
const LAUNCH_SETTLE_MS = 35_000
const STALE_USAGE_MS = 60 * 60_000
const FIVE_HOURS_MS = 5 * 60 * 60_000
const CI_GRACE_MS = 60_000
const PR_POLL_MS = 15_000
const BACKOFF_MS = [10_000, 60_000, 300_000]
const CHECK_TIMEOUT_MS = 30 * 60_000
const MAX_LAUNCHES = 4
const EARLIER = 'An earlier attempt at this task could not be resumed. Its work may already be in the worktree: look before you start.'

interface Shell { result: { code: number | null; timedOut: boolean; tail: string } | null; kill(): void }

export interface Ctx {
  now(): number
  freeMB(): number
  env: NodeJS.ProcessEnv
  toast(title: string, body: string): unknown
  tickMs: number
  // Everything below is lost on restart, and nothing may depend on it surviving.
  checks: Map<string, { head: string; shell: Shell | null }>
  setups: Map<string, { shell: Shell; wasClean: boolean }>
  errors: Map<string, number>
  remote: Map<string, { at: number; count: number }>
  later: Map<string, number>
  /** Log size already searched for a result, by run id. */
  searched: Map<number, number>
  /** Log bytes already searched for usage, by run id. */
  usageRead: Map<number, number>
  toasting: Set<Promise<unknown>>
  /** Set while the loop sleeps: a finished check or setup cuts the sleep short. */
  wake: (() => void) | null
}

export type Overrides = Partial<Pick<Ctx, 'now' | 'freeMB' | 'env' | 'toast' | 'tickMs'>>

export function makeCtx(_store: Store, overrides: Overrides = {}): Ctx {
  return {
    now: Date.now, freeMB, env: process.env, toast, tickMs: 1000, ...overrides,
    checks: new Map(), setups: new Map(), errors: new Map(), remote: new Map(), later: new Map(),
    searched: new Map(), usageRead: new Map(), toasting: new Set(), wake: null,
  }
}

/** Network, gh or a system query: tried again with backoff, never counted against the task. */
class Retry extends WindlassError {
  giveUp: (() => void) | null
  constructor(cause: unknown, giveUp: (() => void) | null = null) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.giveUp = giveUp
  }
}

async function outside<T>(work: () => T | Promise<T>, giveUp: ((reason: string) => void) | null = null): Promise<T> {
  try {
    return await work()
  } catch (e) {
    throw new Retry(e, giveUp && (() => giveUp((e as Error).message)))
  }
}

function log(home: string, text: string): void {
  try {
    appendFileSync(join(home, 'supervisor.log'), `${new Date().toISOString()} ${text}\n`)
  } catch {
    // a log that cannot be written must not stop the work
  }
}

// ---- pauses ---------------------------------------------------------------

export function pauses(store: Store): { agent: string; reason: 'usage' | 'signin' | 'credits'; until: number | null }[] {
  return store.facts('pause:').map(({ key, value }) => ({ agent: key.slice('pause:'.length), ...JSON.parse(value) }))
}

export function resumeAgent(store: Store, agent: string): void {
  store.atomic(() => {
    store.setFact(`pause:${agent}`, null)
    store.setFact(`paused:${agent}`, null)
    store.setFact(`usage:${agent}`, null)
  })
}

const agentName = (task: Task) => parseModel(task.model).agent

/** Where a task's work is kept safe while windlass moves it. */
const savedRef = (task: Task) => `refs/windlass/${task.id}`

const signinPaused = (store: Store, agent: string) => pauses(store).some((p) => p.agent === agent && (p.reason === 'signin' || p.reason === 'credits'))

/** Whether waiting, without the captain doing anything, can still move something. */
function hasWork(store: Store): boolean {
  if (store.tasks({ states: ['working', 'checking', 'landing'] }).length) return true
  if (store.fact('paused')) return false
  return store.tasks({ states: ['queued'] }).some((t) =>
    !store.waitingOn(t.id).length && !store.fact(`paused:${agentName(t)}`) && !signinPaused(store, agentName(t)))
}

// ---- moving tasks ---------------------------------------------------------

type Fields = Parameters<Store['move']>[3]

/** The move and the news it raises are one write, so neither can be lost without the other. */
function move(store: Store, task: Task, to: State, fields: Fields = {}, news?: [NewsKind, string]): boolean {
  return store.atomic(() => {
    if (!store.move(task.id, task.state, to, fields)) return false // the captain got there first
    if (news) store.raise(task.id, news[0], news[1])
    return true
  })
}

function fail(store: Store, task: Task, reason: string): void {
  const now = store.task(task.id)
  if (now && MOVES[now.state].includes('failed')) move(store, now, 'failed', {}, ['failed', reason])
}

/** Sends the task back for another try, or gives up when its attempts are spent. */
function sendBack(store: Store, ctx: Ctx, task: Task, o: {
  evidence: string; prompt: string | null; backoff?: boolean; fields?: Fields
}): void {
  const attempts = task.attempts + 1
  const fields = { ...o.fields, attempts, nextPrompt: o.prompt, approved: false }
  if (attempts >= store.settings().maxAttempts) {
    move(store, task, 'failed', fields, ['failed', `Gave up after ${attempts} attempts. ${o.evidence}`])
  } else {
    const notBefore = o.backoff ? ctx.now() + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]! : 0
    move(store, task, 'queued', { ...fields, notBefore })
  }
}

/** Puts `lead` in front of the text the last run was given, without stacking it on itself. */
function again(lead: string, old: string | null): string {
  let rest = old ?? ''
  for (const prefix of [restartPrompt(), noResultPrompt()]) {
    if (rest.startsWith(prefix)) rest = rest.slice(prefix.length).trimStart()
  }
  return rest ? `${lead}\n\n${rest}` : lead
}

/** git's lock left by a killed command: facts() and rebase() clear it once it is old enough. */
const locked = (e: unknown) => (e as Error).message.includes('index.lock')

/** Restores a worktree after windlass's own commands. */
function clean(worktree: git.Registered, base: string): void {
  try {
    git.discardLeftovers(worktree)
  } catch (e) {
    if (!locked(e)) throw e
    git.facts(worktree, base) // clears the lock once it is old enough
    git.discardLeftovers(worktree)
  }
}

/** Runs one task's step so that its failure cannot stop the others. */
async function guard(store: Store, ctx: Ctx, listed: Task, step: (task: Task) => unknown): Promise<void> {
  // Read again: earlier steps of this tick may have waited long enough for the captain to act.
  const task = store.task(listed.id)
  if (!task || task.state !== listed.state || (ctx.remote.get(task.id)?.at ?? 0) > ctx.now()) return
  try {
    await step(task)
    ctx.errors.delete(task.id)
    ctx.remote.delete(task.id)
  } catch (e) {
    log(store.home, `${task.id}: ${(e as Error).stack}`)
    if (locked(e)) return
    if (e instanceof Retry) {
      const count = (ctx.remote.get(task.id)?.count ?? 0) + 1
      ctx.remote.set(task.id, { count, at: ctx.now() + BACKOFF_MS[Math.min(count, BACKOFF_MS.length) - 1]! })
      if (count >= 5 && e.giveUp) {
        ctx.remote.delete(task.id)
        e.giveUp()
      }
      return
    }
    const count = (ctx.errors.get(task.id) ?? 0) + 1
    ctx.errors.set(task.id, count)
    if (count >= 3) {
      ctx.errors.delete(task.id)
      fail(store, task, `windlass could not handle this task: ${(e as Error).message}`)
    }
  }
}

function projectOf(store: Store, task: Task): Project {
  const project = store.project(task.project)
  if (!project) throw new WindlassError(`project "${task.project}" is no longer registered`)
  return project
}

const baseRef = (project: Project) => (project.delivery === 'pr' ? `origin/${project.base}` : project.base)

/** The base to compare against, fetched first when it is origin's. */
async function freshBase(project: Project): Promise<string> {
  if (project.delivery === 'pr') await outside(() => git.fetch(project.path, project.base))
  return baseRef(project)
}

function shell(ctx: Ctx, command: string, cwd: string, logPath: string): Shell {
  const running = runShell(command, cwd, { timeoutMs: CHECK_TIMEOUT_MS, logPath, env: cleanEnv(ctx.env) })
  const job: Shell = { result: null, kill: running.kill }
  const finish = (result: NonNullable<Shell['result']>) => {
    job.result = { ...result, tail: redact(result.tail, ctx.env) }
    ctx.wake?.()
  }
  running.promise.then(finish, (e: Error) => finish({ code: null, timedOut: false, tail: e.message }))
  return job
}

const runDir = (store: Store, id: string, n: number) => join(store.home, 'runs', id, String(n))

// ---- A. settle workers ----------------------------------------------------

/** Kills and closes runs whose task moved on, and jobs nobody wants any more. */
function sweep(store: Store, ctx: Ctx, runs: Run[], alive: boolean[]): void {
  const latest = new Map(runs.map((r) => [r.taskId, r.id]))
  runs.forEach((run, i) => {
    const task = store.task(run.taskId)!
    if (task.state === 'working' && latest.get(run.taskId) === run.id) return
    try {
      if (alive[i]) killTree(run)
      store.endRun(run.id, task.state, ctx.now())
    } catch (e) {
      log(store.home, `${task.id}: ${(e as Error).message}`)
    }
  })
  for (const [jobs, state] of [[ctx.checks, 'checking'], [ctx.setups, 'working']] as const) {
    for (const [id, job] of jobs) {
      if (store.task(id)?.state === state) continue
      job.shell?.kill()
      jobs.delete(id)
    }
  }
}

/** The session to resume next time, or null when the agent cannot be assumed to have one. */
function sessionAfter(agent: Agent, task: Task, report: RunReport, resumed: boolean, cutShort: boolean): string | null {
  const acted = report.activity.length > 0
  if (resumed) {
    const empty = !report.sessionId && !acted && !report.result
    const refused = !acted && report.result?.ok === false && !report.result.authFailed && !report.usage?.limited
    if (!cutShort && (empty || refused)) return null
    return report.sessionId ?? task.sessionId
  }
  // Only Claude is known to use the id windlass chose.
  return report.sessionId ?? (agent.name === 'claude' && (acted || report.result) ? task.sessionId : null)
}

const established = (store: Store, task: Task) => !!task.sessionId && store.fact(`session:${task.id}`) === task.sessionId

function errTail(logPath: string): string {
  try {
    return boundedErrTail(logPath).trim().slice(-1000)
  } catch {
    return ''
  }
}

/** Records what a finished run amounted to and moves its task, all in one write. */
function settle(store: Store, ctx: Ctx, task: Task, run: Run, cause: 'stuck' | 'urgent' | null): void {
  const agent = agentFor(task.model, store.home)
  const report = agent.read(run.logPath)
  const { result, usage } = report
  const sessionId = sessionAfter(agent, task, report, established(store, task), cause !== null)
  const denied = result?.denials.length ? `\nRefused: ${result.denials.slice(0, 3).join('; ')}` : ''
  const fields = { sessionId, costUsd: task.costUsd + report.costUsd }
  const resend = sessionId && task.nextPrompt ? again(restartPrompt(), task.nextPrompt) : task.nextPrompt
  const outcome = cause
    ?? (result?.ok ? result.status : result?.creditsFailed ? 'out of credits' : result?.authFailed ? 'signed out' : usage?.limited ? 'rate limited' : result ? 'error' : 'crashed')

  store.atomic(() => {
    const now = store.task(task.id)!
    if (now.state !== 'working') return
    store.setFact(`session:${task.id}`, sessionId)
    store.setFact(`urgent:${task.id}`, null)
    store.setFact(`denials:${task.id}`, denied.trim() || null)
    if (usage?.limited) {
      const until = Math.max(usage.resetsAt ?? ctx.now() + UNKNOWN_RESET_MS, ctx.now() + MIN_PAUSE_MS)
      if (!signinPaused(store, agent.name)) {
        store.setFact(`pause:${agent.name}`, JSON.stringify({ reason: 'usage', until }))
      }
    }

    // A finished result counts even when the usage window closed behind it.
    if (result?.ok) {
      const done = { ...fields, nextPrompt: null, summary: result.summary }
      if (store.hasMessages(task.id)) move(store, now, 'queued', { ...done, report: result.report ?? now.report })
      else if (result.status === 'blocked') {
        const question = result.question ?? result.summary
        move(store, now, 'asking', { ...done, question }, ['question', question + denied])
      } else if (result.status === 'failed') move(store, now, 'failed', done, ['failed', result.summary + denied])
      else if (now.kind === 'scout') {
        move(store, now, 'reported', { ...done, report: result.report ?? result.summary }, ['report', result.summary + denied])
      } else move(store, now, 'checking', done)
    } else if (result?.authFailed) {
      const alreadyPaused = signinPaused(store, agent.name)
      store.setFact(`pause:${agent.name}`, JSON.stringify({ reason: result.creditsFailed ? 'credits' : 'signin', until: null }))
      move(store, now, 'failed', { ...fields, nextPrompt: resend }, alreadyPaused ? undefined : ['failed',
        result.creditsFailed ? `${agent.name} is out of credits. Restore credits, then retry ${task.id} or resume ${agent.name}.` : `${agent.name} is not signed in. Sign in by running \`${agent.signIn}\` in a terminal, then run "node bin/windlass.mjs retry ${task.id}" (or "resume ${agent.name}" to start its other tasks).`])
    } else if (usage?.limited || cause === 'urgent') {
      move(store, now, 'queued', { ...fields, nextPrompt: resend })
    } else {
      const why = cause === 'stuck' ? `The worker was silent for ${store.settings().stuckMinutes} minutes.`
        : result?.error ?? 'The worker died without a result.'
      const evidence = [why, errTail(run.logPath), report.activity.slice(-3).join('\n')].filter(Boolean).join('\n')
      const lead = result?.error?.startsWith('no structured output') ? noResultPrompt() : restartPrompt()
      sendBack(store, ctx, now, {
        evidence: evidence + denied, prompt: sessionId ? again(lead, now.nextPrompt) : now.nextPrompt, backoff: true, fields,
      })
    }
    store.endRun(run.id, outcome, ctx.now())
  })
}

/** Claimed, with no run recorded and nothing of ours in memory: we died around the launch. */
async function reclaim(store: Store, ctx: Ctx, task: Task): Promise<void> {
  const dir = runDir(store, task.id, store.runCount(task.id) + 1)
  // launch() writes this just before it starts the worker.
  const handedOver = statSync(join(dir, 'prompt.txt'), { throwIfNoEntry: false })
  if (handedOver && ctx.now() - handedOver.mtimeMs < LAUNCH_SETTLE_MS) return
  await outside(() => {
    for (const orphan of findByCommandLine([dir + sep, task.sessionId ?? ''])) killTree(orphan)
  })
  const out = join(dir, 'out.jsonl')
  const agent = agentFor(task.model, store.home)
  const sessionId = established(store, task) ? task.sessionId
    : existsSync(out) ? sessionAfter(agent, task, agent.read(out), false, true) : null
  store.atomic(() => {
    const now = store.task(task.id)!
    if (now.state !== 'working') return
    store.setFact(`session:${task.id}`, sessionId)
    move(store, now, 'queued', {
      sessionId, nextPrompt: sessionId && now.nextPrompt ? again(restartPrompt(), now.nextPrompt) : now.nextPrompt,
    })
  })
}

/**
 * Stores usage as soon as a worker's log shows it, not when the run ends: admission waits for it.
 * A limit that was hit pauses the agent when the run is settled.
 */
function watchUsage(store: Store, ctx: Ctx, task: Task, run: Run): void {
  const agent = agentFor(task.model, store.home)
  if (agent.name !== 'claude') return
  const { usage, next } = newUsage(run.logPath, ctx.usageRead.get(run.id) ?? 0)
  ctx.usageRead.set(run.id, next)
  if (usage && !usage.limited) store.setFact(`usage:${agent.name}`, JSON.stringify({ ...usage, at: ctx.now() }))
}

/** Returns true when the task's setup has finished and its worker is due to start. */
async function settleWorker(store: Store, ctx: Ctx, task: Task, run: Run | undefined, alive: boolean): Promise<boolean> {
  if (!run) {
    const setup = ctx.setups.get(task.id)
    if (!setup) {
      await reclaim(store, ctx, task)
      return false
    }
    const { result } = setup.shell
    if (!result) return false
    if (result.code !== 0) {
      ctx.setups.delete(task.id)
      const why = `The setup command failed${result.timedOut ? ' (timed out)' : ''}:\n${result.tail}`
      sendBack(store, ctx, task, { evidence: why, prompt: task.nextPrompt, backoff: true })
      return false
    }
    // Only a tree that was clean before setup can lose nothing but what setup wrote.
    if (setup.wasClean) {
      const project = projectOf(store, task)
      clean(git.trustWorktree(project.path, task.worktree!), baseRef(project))
    }
    store.setFact(`setup:${task.id}`, task.worktree)
    store.setFact(`setup-clean:${task.id}`, null)
    ctx.setups.delete(task.id)
    return true
  }

  const oversized = [run.logPath, join(run.logPath, '..', 'err.txt')].find(path => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 512 * 1024 * 1024)
  if (oversized) {
    if (alive) await outside(() => killTree(run))
    fail(store, task, 'The worker exceeded the 512 MB log limit (out.jsonl or err.txt).')
    store.endRun(run.id, 'log exceeded 512 MB', ctx.now())
    return false
  }
  watchUsage(store, ctx, task, run)
  if (!alive) {
    settle(store, ctx, task, run, null)
    return false
  }

  const stat = statSync(run.logPath, { throwIfNoEntry: false })
  const quiet = ctx.now() - Math.max(stat?.mtimeMs ?? 0, run.startedAt)
  const agent = agentFor(task.model, store.home)
  let cause: 'stuck' | 'urgent' | null | undefined
  if (store.fact(`urgent:${task.id}`) && store.hasMessages(task.id)) cause = 'urgent'
  else if (agent.endEvent && quiet > LINGER_MS && stat && ctx.searched.get(run.id) !== stat.size) {
    ctx.searched.set(run.id, stat.size)
    // Only success: a CLI's startup complaints can read as a failed result while it is still healthy.
    if (agent.read(run.logPath, true).result?.ok) cause = null
  }
  if (cause === undefined && quiet > store.settings().stuckMinutes * 60_000) cause = 'stuck'
  if (cause === undefined) return false
  await outside(() => killTree(run))
  settle(store, ctx, task, run, cause)
  return false
}

// ---- the landing queue ----------------------------------------------------

/**
 * Local landings of one project go one at a time, or each would move the base under the others
 * and have them all checked again. Only the head is rebased, checked and landed; this says whether
 * `task` has to wait behind it. A head stays the head until it lands or leaves.
 */
function waitsItsTurn(store: Store, ctx: Ctx, project: Project, task: Task): boolean {
  const wanted = (t: Task) => project.autoLand || t.approved
  if (project.delivery !== 'local' || !wanted(task)) return false
  const queue = store.tasks({ states: ['checking', 'landing'], project: project.name }).filter(wanted)
  let base: string | null = null
  const head = queue.find((t) => t.state === 'checking' && ctx.checks.has(t.id))
    // sent back from landing because the base moved
    ?? queue.find((t) => t.state === 'checking' && t.headSha)
    // one verified on the current base lands as it is, however old the others are
    ?? queue.find((t) => t.state === 'landing' && t.baseSha === (base ??= git.tip(project.path, `refs/heads/${project.base}`)))
    ?? queue.find((t) => t.state === 'landing')
    ?? queue[0]
  return head?.id !== task.id
}

// ---- B. verify ------------------------------------------------------------

const diffstat = (worktree: git.Registered, base: string, head: string) => git.diff(worktree, base, true, head).trim().split('\n').at(-1)!.trim()

async function verify(store: Store, ctx: Ctx, task: Task): Promise<void> {
  const project = projectOf(store, task)
  const worktree = task.worktree ?? join(store.home, 'wt', task.id)
  const tree = () => git.trustWorktree(project.path, worktree)
  const agent = agentFor(task.model, store.home)
  const requeue = () => void move(store, task, 'queued', { nextPrompt: null, approved: false })
  const back = (problem: string, prompt = fixPrompt(problem, agent)) => {
    ctx.checks.delete(task.id)
    sendBack(store, ctx, task, { evidence: problem, prompt })
  }
  const commit = () => git.commitAll(tree(), [task.title, task.summary].filter(Boolean).join('\n\n'))
  /** True when the work applied without conflicts; otherwise the worker has been sent to resolve them. */
  const reapply = (base: string) => {
    const conflicts = git.reapply(tree(), base, savedRef(task))
    if (conflicts.length) {
      back(`Applying the work onto ${base} conflicts in ${conflicts.join(', ')}.`, conflictPrompt(base, conflicts, agent))
    }
    // After the move: dying before it just repeats the reapply.
    git.finishReapply(tree(), savedRef(task))
    return !conflicts.length
  }
  let job = ctx.checks.get(task.id)

  if (!job) {
    // Finished first: nothing else may look at a tree that is half moved.
    if (existsSync(worktree) && git.reapplying(tree(), savedRef(task)) && !reapply(await freshBase(project))) return
    if (store.hasMessages(task.id)) return requeue()
    if (waitsItsTurn(store, ctx, project, task)) return
    const base = await freshBase(project)
    if (!existsSync(worktree)) git.addWorktree(project.path, worktree, task.branch, base)
    // facts() also clears a stale index.lock. It is asked again only after something changed the tree.
    let found = git.facts(tree(), base)
    // A rebase cut short leaves HEAD detached.
    if (found.branch === null) {
      git.abortRebase(tree())
      found = git.facts(tree(), base)
    }
    // A check we started on this very commit was cut off: what it left behind is not the worker's.
    if (found.dirty.length && store.fact(`check:${task.id}`) === found.head) {
      clean(tree(), base)
      found = git.facts(tree(), base)
    }
    store.setFact(`check:${task.id}`, null)
    if (found.branch !== task.branch) return back(`The worktree is on ${found.branch ?? 'a detached HEAD'}, not on ${task.branch}.`)
    if (found.dirty.length && agent.commits === false) {
      const refused = commit()
      if (refused) return back(refused)
      found = git.facts(tree(), base)
    }
    if (found.dirty.length) return back(`Uncommitted files were left behind:\n${found.dirty.slice(0, 20).join('\n')}`)
    if (!found.ahead) return back(`No commits on top of ${base}: there is nothing to deliver.`)
    let head = found.head
    if (!found.onBase) {
      const rebased = git.rebase(tree(), base)
      if (rebased.ok) head = rebased.head
      else if (agent.commits !== false) {
        return back(`Rebasing onto ${base} conflicts in ${rebased.conflicts.join(', ')}.`, conflictPrompt(base, rebased.conflicts))
      } else {
        if (!reapply(base)) return
        // taken as a whole it applies cleanly after all
        const refused = commit()
        if (refused) return back(refused)
        const now = git.facts(tree(), base)
        if (!now.ahead) return back(`No commits on top of ${base}: there is nothing to deliver.`)
        head = now.head
      }
    }
    store.update(task.id, { baseSha: git.tip(tree(), base) })
    if (head !== found.head && git.facts(tree(), base).dirty.length) return back('Uncommitted files were left behind after rebasing.')
    let running: Shell | null = null
    if (project.check) {
      store.setFact(`check:${task.id}`, head)
      const dir = runDir(store, task.id, Math.max(1, store.runCount(task.id)))
      mkdirSync(dir, { recursive: true })
      running = shell(ctx, project.check, worktree, join(dir, 'check.log'))
    }
    ctx.checks.set(task.id, job = { head, shell: running })
  }

  let tip: string | null = null
  if (job.shell) {
    const { result } = job.shell
    if (!result) return
    tip = git.tip(tree(), 'HEAD')
    const movedHead = tip !== job.head
    clean(tree(), baseRef(project))
    store.setFact(`check:${task.id}`, null)
    if (result.code !== 0 || movedHead) {
      const how = result.timedOut ? 'timed out' : movedHead ? 'moved HEAD' : `exited ${result.code}`
      return back(`The check \`${project.check}\` ${how}:\n${result.tail}`)
    }
    job.shell = null
  }

  if ((tip ?? git.tip(tree(), 'HEAD')) !== job.head) return void ctx.checks.delete(task.id)
  if (store.hasMessages(task.id)) return requeue()
  const base = baseRef(project)
  let prUrl = task.prUrl
  if (project.delivery === 'pr') {
    const giveUp = (reason: string) => {
      ctx.checks.delete(task.id)
      fail(store, task, `The work is verified, but the pull request could not be opened: ${reason}`)
    }
    prUrl = await outside(() => {
      git.push(tree(), task.branch, job!.head)
      return ensurePr({
        // not the worktree: gh would believe whatever .git a worker left there
        cwd: project.path, env: ctx.env, branch: task.branch, base: project.base, title: task.title,
        body: `${summaryFence(task.summary ?? '')}\n\nOpened by windlass.`, bodyFile: join(store.home, `pr-${task.id}.md`),
      })
    }, giveUp)
  }
  const current = store.task(task.id)!
  const landing = project.autoLand || current.approved
  const news = (): [NewsKind, string] => ['ready', [
    diffstat(tree(), base, job!.head), project.check ? 'The check passed.' : 'No check is configured.',
    prUrl,
  ].filter(Boolean).join('\n')]
  move(store, current, landing ? 'landing' : 'ready', { headSha: job.head, attempts: 0, prUrl }, landing ? undefined : news())
  ctx.checks.delete(task.id)
}

// ---- C. land --------------------------------------------------------------

async function land(store: Store, ctx: Ctx, task: Task): Promise<void> {
  const project = projectOf(store, task)
  const refuse = (reason: string) => void move(store, task, 'ready', { approved: false }, ['ready', `Not landed: ${reason}`])
  const done = () => {
    git.dropSaved(project.path, savedRef(task))
    move(store, task, 'landed')
  }
  const head = task.headSha
  if (!head || !(task.approved || project.autoLand)) return refuse('it has not been approved.')
  // Asked again right before merging: a fetch or gh can take long enough for the captain to cancel.
  const stillWanted = () => {
    const now = store.task(task.id)
    return now?.state === 'landing' && now.headSha === head && (now.approved || project.autoLand)
  }

  const worktree = task.worktree ?? join(store.home, 'wt', task.id)
  if (!existsSync(worktree)) git.addWorktree(project.path, worktree, task.branch, baseRef(project))
  const found = git.facts(git.trustWorktree(project.path, worktree), baseRef(project))
  if (found.dirty.length || found.head !== head) return void move(store, task, 'checking', { approved: false })
  if (project.delivery === 'pr') {
    const base = await freshBase(project)
    if (git.isLanded(project.path, base, head)) return done()
    if (!task.prUrl) return refuse('it has no pull request.')
    const since = ctx.later.get(`unchecked:${task.id}`)
    const answer = await outside(() => landPr({
      cwd: project.path, env: ctx.env, url: task.prUrl!, headSha: head, stillWanted,
      allowUnchecked: since !== undefined && ctx.now() - since >= CI_GRACE_MS,
    }), refuse)
    if (answer.state === 'pending') {
      ctx.later.set(`pr:${task.id}`, ctx.now() + PR_POLL_MS)
      if (answer.unchecked && since === undefined) ctx.later.set(`unchecked:${task.id}`, ctx.now())
      return
    }
    ctx.later.delete(`unchecked:${task.id}`)
    if (answer.state === 'refused') return refuse(answer.reason)
    store.setFact(`merged:${task.id}`, head)
    return done()
  }

  if (git.isLanded(project.path, project.base, head)) return done()
  // The base moved: checking rebases and verifies again, and the approval stands if that is clean.
  if (!found.onBase) {
    // Started now rather than on the next tick.
    if (move(store, task, 'checking')) await verify(store, ctx, store.task(task.id)!)
    return
  }
  if (!stillWanted()) return
  try {
    git.landLocal(project.path, project.base, head)
  } catch (e) {
    return refuse((e as Error).message)
  }
  done()
}

/**
 * A landed task or a reported scout that still names a worktree still has one to remove. A scout's
 * is scratch, so it goes dirty or not, unless it holds commits.
 */
function removeFinished(store: Store, ctx: Ctx, task: Task): void {
  const project = store.project(task.project)
  const worktree = task.worktree!
  if (!project || (ctx.later.get(`rm:${task.id}`) ?? 0) > ctx.now()) return
  try {
    const tree = existsSync(worktree) ? git.trustWorktree(project.path, worktree) : null
    const scout = task.state === 'reported'
    // A squash merge leaves the commit outside base, so force, but only on exactly what was merged.
    let force = !scout && !!task.headSha && store.fact(`merged:${task.id}`) === task.headSha
    if (scout) {
      // The branch is already gone if we died between removing the worktree and recording it.
      const tips = [git.resolveRef(project.path, `refs/heads/${task.branch}`), tree ? git.tip(tree, 'HEAD') : null]
        .filter((tip) => tip !== null)
      if (!task.baseSha || !tips.every((tip) => git.isAncestor(project.path, tip, task.baseSha!))) {
        ctx.later.set(`rm:${task.id}`, Infinity)
        return log(store.home, `${task.id}: the scout committed, so its worktree is kept: ${worktree}`)
      }
      force = true
    } else if (force && tree) {
      const found = git.facts(tree, baseRef(project))
      force = found.head === task.headSha && !found.dirty.length
    }
    git.removeWorktree(project.path, worktree, { base: baseRef(project), force })
    store.atomic(() => {
      store.update(task.id, { worktree: null })
      // A scout can still be steered, so its session stays known.
      for (const key of ['setup', 'setup-clean', 'merged', ...(scout ? [] : ['session'])]) store.setFact(`${key}:${task.id}`, null)
      store.setFact(`denials:${task.id}`, null)
    })
  } catch (e) {
    ctx.later.set(`rm:${task.id}`, ctx.now() + 60_000)
    log(store.home, `${task.id}: worktree kept for now: ${(e as Error).message}`)
  }
}

// ---- D. start -------------------------------------------------------------

function overCeiling(store: Store, ctx: Ctx, agent: string): boolean {
  const seen = store.fact(`usage:${agent}`)
  if (!seen) return false
  const { utilization, resetsAt, at, windows } = JSON.parse(seen)
  const ceiling = store.settings().usageCeiling
  // A fact from before windows were kept: a reset over five hours off is not the five-hour window's.
  const list = windows ?? [{ name: resetsAt - at > FIVE_HOURS_MS ? 'other' : 'five_hour', utilization, resetsAt }]
  return list.some((w: { name: string; utilization: number; resetsAt: number | null }) =>
    w.utilization >= (w.name === 'five_hour' ? ceiling : Math.max(ceiling, OTHER_WINDOWS_CEILING))
    && (w.resetsAt ? w.resetsAt > ctx.now() : ctx.now() - at < STALE_USAGE_MS))
}

/** Claims a task and readies its worktree. Returns it when its worker can start now. */
async function claim(store: Store, ctx: Ctx, queued: Task): Promise<Task | null> {
  const id = queued.id
  const sessionId = established(store, queued) ? queued.sessionId : randomUUID()
  const claimed = store.atomic(() => {
    if (!move(store, queued, 'working', { sessionId, approved: false, headSha: null, question: null, notBefore: 0 })) return false
    store.setFact(`check:${id}`, null)
    store.setFact(`urgent:${id}`, null)
    return true
  })
  if (!claimed) return null
  try {
    const project = projectOf(store, queued)
    const base = await freshBase(project)
    const worktree = join(store.home, 'wt', id)
    if (!existsSync(worktree)) {
      store.setFact(`setup:${id}`, null)
      store.setFact(`setup-clean:${id}`, null)
    }
    store.update(id, { worktree })
    let baseSha = git.addWorktree(project.path, worktree, queued.branch, base)
    const tree = git.trustWorktree(project.path, worktree)
    // We died moving its work: finish that before a worker sees the tree.
    if (git.reapplying(tree, savedRef(queued))) {
      git.reapply(tree, base, savedRef(queued))
      git.finishReapply(tree, savedRef(queued))
      baseSha = git.tip(tree, 'HEAD')
    }
    const task = store.update(id, { baseSha })
    if (!project.setup || store.fact(`setup:${id}`) === worktree) return task
    // Remembered, because a setup that fails or is cut off leaves the tree dirty for its retry.
    const wasClean = store.fact(`setup-clean:${id}`) === worktree || !git.facts(tree, base).dirty.length
    if (wasClean) store.setFact(`setup-clean:${id}`, worktree)
    const dir = join(store.home, 'runs', id)
    mkdirSync(dir, { recursive: true })
    ctx.setups.set(id, { wasClean, shell: shell(ctx, project.setup, worktree, join(dir, 'setup.log')) })
  } catch (e) {
    log(store.home, `${id}: ${(e as Error).stack}`)
    const task = store.task(id)!
    if (task.state !== 'working') return null
    if (e instanceof Retry || locked(e)) move(store, task, 'queued', { notBefore: ctx.now() + BACKOFF_MS[0]! })
    else sendBack(store, ctx, task, { evidence: (e as Error).message, prompt: task.nextPrompt, backoff: true })
  }
  return null
}

function scoutReports(store: Store, task: Task): { title: string; text: string }[] {
  return task.after.flatMap((id) => {
    const dep = store.task(id)
    return dep?.kind === 'scout' && dep.report ? [{ title: dep.title, text: dep.report }] : []
  })
}

async function startWorker(store: Store, ctx: Ctx, id: string): Promise<void> {
  if (store.task(id)?.state !== 'working') return
  // Folding the messages in is one write, so a crash cannot drop text between the two tables.
  const task = store.atomic(() => {
    const now = store.task(id)!
    const messages = store.takeMessages(id)
    if (!messages.length) return now
    return store.update(id, { nextPrompt: [now.nextPrompt, steerPrompt(messages)].filter(Boolean).join('\n\n') })
  })
  const resume = established(store, task)
  const earlier = store.runCount(id)
  const dir = runDir(store, id, earlier + 1)
  const out = join(dir, 'out.jsonl')
  let launched: Proc
  try {
    const project = projectOf(store, task)
    const agent = agentFor(task.model, store.home)
    const prompt = resume ? task.nextPrompt ?? restartPrompt() : [
      firstPrompt({ task, project, agent, reports: scoutReports(store, task) }), earlier ? EARLIER : null, task.nextPrompt,
    ].filter(Boolean).join('\n\n')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    let command
    try {
      command = agent.launch({
        task, project, model: parseModel(task.model).model, prompt, sessionId: task.sessionId!, resume,
        budgetUsd: store.settings().runBudgetUsd, env: { ...cleanEnv(ctx.env), WINDLASS_WORKER: id }, runDir: dir,
      })
    } catch (e) {
      // A missing CLI or a bad agent spec does not fix itself.
      if (e instanceof WindlassError) return fail(store, task, `The worker cannot be started: ${e.message}`)
      throw e
    }
    // A worker nobody recorded is found by its command line, so that has to name this run.
    if (!command.args.some((a) => a.includes(dir + sep) || a.includes(task.sessionId!))) {
      return fail(store, task, `The worker cannot be started: the args of ${agentName(task)} need {prompt}, {promptFile} or {sessionId}.`)
    }
    launched = await launch(command, task.worktree!, { stdin: join(dir, 'prompt.txt'), stdout: out, stderr: join(dir, 'err.txt') })
  } catch (e) {
    log(store.home, `${id}: ${(e as Error).stack}`)
    const now = store.task(id)!
    if (now.state !== 'working') return
    // The worker may exist all the same. Left claimed with no run, the next tick looks for it.
    if ((e as Error).message.includes('did not answer')) return
    // A missing program or agent does not fix itself.
    if (e instanceof WindlassError && /no such program|unknown agent|agents\.json/.test(e.message)) return fail(store, now, e.message)
    sendBack(store, ctx, now, { evidence: (e as Error).message, prompt: now.nextPrompt, backoff: true })
    return
  }
  try {
    store.startRun({ taskId: id, ...launched, logPath: out, startedAt: ctx.now() })
  } catch (e) {
    killTree(launched)
    throw e
  }
}

/** Claims as many queued tasks as this machine and the agents have room for. */
async function admit(store: Store, ctx: Ctx, starting: Task[]): Promise<void> {
  for (const p of pauses(store)) if (p.until && p.until <= ctx.now()) store.setFact(`pause:${p.agent}`, null)
  if (store.fact('paused')) return
  const settings = store.settings()
  const working = store.tasks({ states: ['working'] })
  const busyAgents = new Set(working.map(agentName))
  const startedAt = new Map(store.liveRuns().map((r) => [r.taskId, r.startedAt]))
  // Claimed but not launched yet counts as just started.
  let young = working.filter((t) => ctx.now() - (startedAt.get(t.id) ?? ctx.now()) < YOUNG_MS).length
  // Checks actually in progress: a task waiting its turn to land takes no room from anyone.
  let active = working.length + ctx.checks.size
  let claimed = 0
  const free = ctx.freeMB()
  for (const task of store.runnable(ctx.now())) {
    if (claimed >= MAX_LAUNCHES || active >= settings.maxWorkers) break
    const agent = agentName(task)
    if (store.fact(`pause:${agent}`) || store.fact(`paused:${agent}`) || overCeiling(store, ctx, agent)) continue
    const usage = store.fact(`usage:${agent}`)
    const known = usage && ctx.now() - JSON.parse(usage).at < 5 * 60 * 60_000
    if (!known && busyAgents.has(agent) && agentFor(task.model, store.home).reportsUsage) continue
    const fits = free - settings.workerMB * (1 + young) >= settings.reserveMB
      // otherwise a busy PC would never get anything done
      || (active === 0 && free >= 1.5 * settings.workerMB)
    if (!fits) break
    await guard(store, ctx, task, async (now) => {
      const ready = await claim(store, ctx, now)
      if (ready) starting.push(ready)
    })
    busyAgents.add(agent)
    claimed++
    active++
    young++
  }
}

// ---- E. notify ------------------------------------------------------------

const LABEL: Record<NewsKind, string> = { question: 'Question', ready: 'Ready to land', report: 'Report', failed: 'Failed' }

function notify(store: Store, ctx: Ctx): void {
  const sent = Number(store.fact('toasted') ?? 0)
  const fresh = store.openNews().filter((n) => n.id > sent)
  if (!fresh.length) return
  // Recorded first: a lost toast is still in the news, a repeated one is noise.
  store.setFact('toasted', String(fresh.at(-1)!.id))
  const { quiet, toasts } = store.settings()
  const shown = toasts ? fresh.filter((n) => !quiet || n.kind === 'question' || n.kind === 'failed') : []
  if (!shown.length) return
  const lines = shown.map((n) => `${LABEL[n.kind]}: ${store.task(n.taskId)!.title}. ${n.text.split('\n')[0]}`)
  const sending: Promise<unknown> = Promise.resolve(ctx.toast(shown.length > 1 ? `windlass: ${shown.length} items` : 'windlass', lines.join('\n')))
    .catch(() => {})
    .finally(() => ctx.toasting.delete(sending))
  ctx.toasting.add(sending)
}

// ---- the tick and the loop ------------------------------------------------

export async function tick(store: Store, ctx: Ctx): Promise<{ active: number; idle: boolean }> {
  const runs = store.liveRuns()
  const alive = aliveAll(runs)
  sweep(store, ctx, runs, alive)

  const starting: Task[] = []
  for (const task of store.tasks({ states: ['working'] })) {
    const i = runs.findLastIndex((r) => r.taskId === task.id)
    await guard(store, ctx, task, async (now) => {
      if (await settleWorker(store, ctx, now, runs[i], alive[i] ?? false)) starting.push(store.task(now.id)!)
    })
  }
  for (const task of store.tasks({ states: ['checking'] })) await guard(store, ctx, task, (now) => verify(store, ctx, now))

  const busy = new Set<string>()
  for (const task of store.tasks({ states: ['landing'] })) {
    if (busy.has(task.project) || (ctx.remote.get(task.id)?.at ?? 0) > ctx.now()) continue
    if ((ctx.later.get(`pr:${task.id}`) ?? 0) > ctx.now()) continue
    const project = store.project(task.project)
    if (project && waitsItsTurn(store, ctx, project, task)) continue
    busy.add(task.project)
    await guard(store, ctx, task, (now) => land(store, ctx, now))
  }
  for (const task of store.tasks({ states: ['landed', 'reported'], worktree: true })) {
    if (task.worktree && (task.state === 'landed' || task.kind === 'scout')) removeFinished(store, ctx, task)
  }

  await admit(store, ctx, starting)
  // Together: each launch takes about half a second, nearly all of it waiting.
  await Promise.all(starting.map((task) => guard(store, ctx, task, () => startWorker(store, ctx, task.id))))
  notify(store, ctx)
  return { active: store.tasks({ states: ['working', 'checking'] }).length, idle: !hasWork(store) }
}

const pipeName = (home: string) =>
  `\\\\.\\pipe\\windlass-${createHash('sha256').update(resolve(home).toLowerCase()).digest('hex').slice(0, 24)}`

/** The lock is a listening pipe: Windows drops it when its owner dies, however it dies. */
function acquire(home: string): Promise<net.Server | null> {
  return new Promise((done, failed) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.destroy()
    })
    server.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? done(null) : failed(e)))
    server.listen(pipeName(home), () => done(server))
  })
}

const release = (server: net.Server) => new Promise<void>((done) => server.close(() => done()))

export function supervisorAlive(home: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect(pipeName(home))
    const answer = (alive: boolean) => { clearTimeout(timer); socket.destroy(); done(alive) }
    // A busy supervisor leaves a connect queued until it is free; only one that exists can do that.
    // With none, the error comes at once, and setImmediate lets an error already waiting win.
    const timer = setTimeout(() => setImmediate(answer, true), 500)
    socket.once('connect', () => answer(true))
    socket.once('error', () => answer(false))
  })
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  const finish = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', finish)
    done()
  }
  const timer = setTimeout(finish, ms)
  signal?.addEventListener('abort', finish)
})

export async function runSupervisor(
  store: Store,
  opts: { untilIdle: boolean; signal?: AbortSignal; overrides?: Overrides },
): Promise<'busy' | 'idle' | 'stopped'> {
  let lock = await acquire(store.home)
  if (!lock) return 'busy'
  const ctx = makeCtx(store, opts.overrides)
  try {
    while (!opts.signal?.aborted) {
      let idle = false
      try {
        idle = (await tick(store, ctx)).idle
      } catch (e) {
        log(store.home, (e as Error).stack ?? String(e))
      }
      if (idle && opts.untilIdle) {
        await release(lock)
        lock = null
        // Work added while we still held the lock found a supervisor "running", so look once more.
        if (!hasWork(store) || !(lock = await acquire(store.home))) return 'idle'
      }
      const woken = new AbortController()
      ctx.wake = () => woken.abort()
      await sleep(ctx.tickMs, opts.signal ? AbortSignal.any([opts.signal, woken.signal]) : woken.signal)
      ctx.wake = null
    }
    return 'stopped'
  } finally {
    for (const job of [...ctx.checks.values(), ...ctx.setups.values()]) job.shell?.kill()
    await Promise.all(ctx.toasting)
    if (lock) await release(lock)
  }
}

/** Starts a supervisor in the background unless one is running. Safe to call and forget. */
export function ensureSupervisor(home: string): void {
  const start = async () => {
    if (await supervisorAlive(home)) return
    mkdirSync(home, { recursive: true })
    // Named per caller: several commands may start one at the same moment, and only one wins the lock.
    const stdin = join(home, `supervisor-${process.pid}-${randomUUID().slice(0, 8)}.in`)
    const bin = fileURLToPath(new URL('../bin/windlass.mjs', import.meta.url))
    try {
      await launch(
        { command: process.execPath, args: [bin, 'run', '--until-idle'], env: { ...cleanEnv(), WINDLASS_HOME: home }, stdin: '' },
        home,
        { stdin, stdout: join(home, 'supervisor.out'), stderr: join(home, 'supervisor.err') },
        // A supervisor's job would also contain every worker it starts.
        { supervisor: true },
      )
    } finally {
      rmSync(stdin, { force: true })
    }
  }
  start().catch((e: Error) => log(home, `could not start a supervisor: ${e.message}`))
}
