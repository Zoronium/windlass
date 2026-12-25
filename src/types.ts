// The shared contract. Every module is written against this file.
// Erasable TypeScript only: Node runs it directly, there is no build step.

/** code and docs change a project; scout only reads and returns a report. The kind picks the default model. */
export type Kind = 'code' | 'docs' | 'scout'
export type Delivery = 'local' | 'pr'

/**
 * queued    waiting for its dependencies or for room on this machine
 * working   a worker process owns it
 * checking  windlass itself is verifying the result
 * asking    the worker needs an answer only the captain can give
 * ready     verified; waiting for the captain's word to land
 * landing   approved; the supervisor is landing it
 * landed / reported / failed / cancelled   finished
 */
export type State =
  | 'queued' | 'working' | 'checking' | 'asking' | 'ready' | 'landing'
  | 'landed' | 'reported' | 'failed' | 'cancelled'

/** The only legal moves. store.move() refuses everything else. */
export const MOVES: Record<State, readonly State[]> = {
  queued: ['working', 'failed', 'cancelled'],
  working: ['queued', 'checking', 'asking', 'reported', 'failed', 'cancelled'],
  checking: ['queued', 'ready', 'landing', 'failed', 'cancelled'],
  asking: ['queued', 'cancelled'],
  ready: ['landing', 'queued', 'cancelled'],
  landing: ['checking', 'queued', 'ready', 'landed', 'failed', 'cancelled'],
  landed: [],
  reported: ['queued'],
  failed: ['queued', 'cancelled'],
  cancelled: [],
}

export interface Project {
  name: string
  /** Absolute path of the captain's own clone. Workers never run in it. */
  path: string
  base: string
  /** Shell command that must exit 0 before work counts as done. null = no check configured. */
  check: string | null
  /** Shell command run once in each fresh worktree, e.g. "npm ci". */
  setup: string | null
  delivery: Delivery
  /** Standing permission to land verified work without asking. Off unless the captain turns it on. */
  autoLand: boolean
  /** true = workers load the captain's own user settings, plugins and MCP servers. */
  fullProfile: boolean
}

export interface Task {
  id: string
  project: string
  kind: Kind
  title: string
  brief: string
  /** "agent" or "agent:model", e.g. "claude:sonnet", "codex". No model means that agent's own default. */
  model: string
  priority: number
  after: string[]
  state: State
  branch: string
  /** Commit the branch was cut from, or last rebased onto. */
  baseSha: string | null
  worktree: string | null
  sessionId: string | null
  /** Consecutive failed tries; reset when the captain answers, steers or retries. */
  attempts: number
  /** Do not start before this time (ms), used for backoff. */
  notBefore: number
  /** Text for the worker's next run. null on the first run, which uses the brief. */
  nextPrompt: string | null
  /** The captain said "land it" for headSha. Cleared whenever a worker runs again. */
  approved: boolean
  /** The commit that passed verification. */
  headSha: string | null
  prUrl: string | null
  costUsd: number
  summary: string | null
  question: string | null
  report: string | null
  createdAt: number
  updatedAt: number
}

export interface Run {
  id: number
  taskId: string
  pid: number
  /** Process creation time (ms). A PID alone is not an identity: Windows reuses them. */
  pidStart: number
  logPath: string
  startedAt: number
  endedAt: number | null
  /** Why it ended, for people: "done", "crashed", "stuck", "rate limited"... */
  outcome: string | null
}

export type NewsKind = 'question' | 'ready' | 'report' | 'failed'
/** Something the captain needs to know. Nothing else is ever raised. */
export interface News {
  id: number
  taskId: string
  kind: NewsKind
  text: string
  createdAt: number
  seenAt: number | null
  /** Set when the task moves on, so an open item is always still true. */
  closedAt: number | null
}

export interface Settings {
  maxWorkers: number
  /** Leave at least this much RAM free for the captain. */
  reserveMB: number
  /** RAM to budget for a worker that has only just started. */
  workerMB: number
  /** Stop starting work when any usage window passes this fraction (0-1). */
  usageCeiling: number
  /** A worker silent for this long is restarted. */
  stuckMinutes: number
  maxAttempts: number
  /** Per-run spend cap passed to the agent. 0 = none. */
  runBudgetUsd: number
  /** true = only questions and failures raise a desktop notification. */
  quiet: boolean
  toasts: boolean
  modelCode: string
  modelDocs: string
  modelScout: string
}
/** Usage windows other than five_hour stop new work here, or at usageCeiling if that is higher. */
export const OTHER_WINDOWS_CEILING = 0.9

export const DEFAULTS: Settings = {
  maxWorkers: 4, reserveMB: 1500, workerMB: 400, usageCeiling: 0.7, stuckMinutes: 20,
  maxAttempts: 3, runBudgetUsd: 10, quiet: false, toasts: true,
  modelCode: 'claude:sonnet', modelDocs: 'claude:haiku', modelScout: 'claude:sonnet',
}

export interface NewTask {
  project: string; title: string; brief: string; kind?: Kind; id?: string
  model?: string; priority?: number; after?: string[]
}

/** What one worker run amounted to, read from its log. */
export interface RunReport {
  sessionId: string | null
  costUsd: number
  /** null while the run is still going or if it died without finishing. */
  result: null | {
    ok: boolean
    status: 'done' | 'blocked' | 'failed'
    summary: string
    question: string | null
    report: string | null
    /** Tool calls that permissions refused, as short text. */
    denials: string[]
    /** Raw error text when ok is false. */
    error: string | null
    /** The agent is not signed in. Retrying cannot help; only the captain can. */
    authFailed: boolean
    /** A billing failure needs credits, not a new sign-in. */
    creditsFailed?: boolean
  }
  usage: null | {
    limited: boolean; utilization: number; resetsAt: number | null
    /** Each usage window on its own, when the agent tells them apart. */
    windows?: { name: string; utilization: number; resetsAt: number | null }[]
  }
  /** One line per thing the worker did, for `windlass log`. */
  activity: string[]
}

/** One thing a worker said, did or got back, in full. */
export interface Step {
  kind: 'says' | 'thinks' | 'does' | 'output' | 'error'
  text: string
  at: number | null
  /** The helper agent it belongs to; null = the worker itself. */
  who: string | null
}
/** Something going on in the worker right now. */
export interface Helper { name: string; kind: 'helper' | 'running' | 'thinking'; since: number | null }

/** One coding agent CLI. Everything a vendor does differently lives behind this. */
export interface Agent {
  name: string
  launch(o: {
    task: Task; project: Project; model: string; prompt: string
    /** Chosen by windlass on the first run; on resume, the id the agent reported. */
    sessionId: string; resume: boolean; budgetUsd: number; env: NodeJS.ProcessEnv
    /** Folder for this run's own files, e.g. a schema or a prompt file. Exists already. */
    runDir: string
  }): Launch
  /** Also considers err.txt beside the log, where some CLIs report why they could not start. */
  read(logPath: string, alive?: boolean): RunReport
  /** Reads the log event by event for the live screen, remembering what it needs in between. */
  follow?(): { steps(event: any): Step[]; helpers(): Helper[] }
  /** true = the log has an explicit end event, so a result means the run is over. Otherwise only a dead process does. */
  endEvent?: boolean
  reportsUsage?: boolean
  /** false = this agent cannot write git data; windlass commits its work. */
  commits?: false
  /** false = this agent cannot run commands, so it cannot run the project's check. */
  commands?: false
  /** The command that signs this agent in, for the captain to run. */
  signIn: string
}

export interface Launch { command: string; args: string[]; env: NodeJS.ProcessEnv; stdin: string }
export interface Proc { pid: number; pidStart: number }

export class WindlassError extends Error {}
