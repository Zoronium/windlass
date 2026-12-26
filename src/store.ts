import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { DEFAULTS, MOVES, WindlassError } from './types.ts'
import type { News, NewsKind, NewTask, Project, Run, Settings, State, Task } from './types.ts'

export function homeDir(): string {
  return path.resolve(process.env.WINDLASS_HOME || path.join(os.homedir(), '.windlass'))
}

type TaskFields = Partial<Omit<Task, 'id' | 'state' | 'createdAt' | 'updatedAt'>>

export interface Store {
  readonly home: string
  close(): void
  saveProject(p: Project): void
  project(name: string): Project | null
  projects(): Project[]
  removeProject(name: string): void
  addTasks(tasks: NewTask[]): Task[]
  task(id: string): Task | null
  tasks(filter?: { states?: State[]; project?: string; worktree?: boolean; recent?: number }): Task[]
  update(id: string, fields: TaskFields): Task
  move(id: string, from: State | State[], to: State, fields?: TaskFields): Task | null
  runnable(now: number): Task[]
  waitingOn(id: string): string[]
  startRun(r: { taskId: string; pid: number; pidStart: number; logPath: string; startedAt: number }): Run
  endRun(id: number, outcome: string, endedAt: number): void
  liveRuns(): Run[]
  runs(taskId: string): Run[]
  runCount(taskId: string): number
  lastRun(taskId: string): Run | null
  totalCost(): number
  queueMessage(taskId: string, text: string): void
  takeMessages(taskId: string): string[]
  hasMessages(taskId: string): boolean
  raise(taskId: string, kind: NewsKind, text: string): News
  openNews(opts?: { unseenOnly?: boolean }): News[]
  markSeen(ids: number[]): void
  closeNews(taskId: string): void
  settings(): Settings
  setSetting(key: string, value: string): Settings
  fact(key: string): string | null
  setFact(key: string, value: string | null): void
  /** Keys starting with `prefix`. */
  facts(prefix: string): { key: string; value: string }[]
  /** Everything `work` writes is committed together or not at all. */
  atomic<T>(work: () => T): T
}

const VERSION = 1

// tasks.project has no foreign key: finished tasks outlive a removed project.
const SCHEMA = `
CREATE TABLE projects (
  name TEXT PRIMARY KEY, path TEXT NOT NULL, base TEXT NOT NULL, "check" TEXT, setup TEXT,
  delivery TEXT NOT NULL, autoLand INTEGER NOT NULL, fullProfile INTEGER NOT NULL
);
CREATE TABLE tasks (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, project TEXT NOT NULL, kind TEXT NOT NULL,
  title TEXT NOT NULL, brief TEXT NOT NULL, model TEXT NOT NULL, priority REAL NOT NULL,
  "after" TEXT NOT NULL, state TEXT NOT NULL, branch TEXT NOT NULL, baseSha TEXT, worktree TEXT,
  sessionId TEXT, attempts INTEGER NOT NULL DEFAULT 0, notBefore INTEGER NOT NULL DEFAULT 0,
  nextPrompt TEXT, approved INTEGER NOT NULL DEFAULT 0, headSha TEXT, prUrl TEXT,
  costUsd REAL NOT NULL DEFAULT 0, summary TEXT, question TEXT, report TEXT,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE INDEX tasks_queue ON tasks (state, priority DESC, createdAt, seq);
CREATE INDEX tasks_project ON tasks (project);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks (id), pid INTEGER NOT NULL,
  pidStart INTEGER NOT NULL, logPath TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER, outcome TEXT
);
CREATE INDEX runs_task ON runs (taskId);
CREATE INDEX runs_live ON runs (id) WHERE endedAt IS NULL;
CREATE TABLE messages (id INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks (id), text TEXT NOT NULL);
CREATE INDEX messages_task ON messages (taskId);
CREATE TABLE news (
  id INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL REFERENCES tasks (id), kind TEXT NOT NULL,
  text TEXT NOT NULL, createdAt INTEGER NOT NULL, seenAt INTEGER, closedAt INTEGER
);
CREATE INDEX news_open ON news (taskId) WHERE closedAt IS NULL;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE facts (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

// The only column names that may reach an UPDATE.
const FIELDS = [
  'project', 'kind', 'title', 'brief', 'model', 'priority', 'after', 'branch', 'baseSha', 'worktree', 'sessionId',
  'attempts', 'notBefore', 'nextPrompt', 'approved', 'headSha', 'prUrl', 'costUsd', 'summary', 'question', 'report',
] as const

const DONE = `('landed', 'reported')`
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/

const toProject = (r: any): Project => ({ ...r, autoLand: !!r.autoLand, fullProfile: !!r.fullProfile })
const toTask = (r: any): Task => {
  const { seq, ...rest } = r
  return { ...rest, after: JSON.parse(r.after), approved: !!r.approved }
}
const toRun = (r: any): Run => ({ ...r })
const toNews = (r: any): News => ({ ...r })

function slug(title: string, taken: (id: string) => boolean): string {
  const trim = (s: string, max: number) => s.slice(0, max).replace(/-+$/, '')
  const base = trim(title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, ''), 40) || 'task'
  let id = base
  for (let n = 2; RESERVED.test(id) || taken(id); n++) id = `${trim(base, 40 - `-${n}`.length)}-${n}`
  return id
}

/** Throws on a dependency that does not exist, or a cycle reachable from `starts`. */
function checkDependencies(starts: string[], afterOf: (id: string) => string[] | null): void {
  const state = new Map<string, 'open' | 'clear'>()
  const visit = (id: string, from: string) => {
    if (state.get(id) === 'clear') return
    if (state.get(id) === 'open') throw new WindlassError(`dependency cycle through "${id}"`)
    const after = afterOf(id)
    if (!after) throw new WindlassError(`task "${from}" depends on unknown task "${id}"`)
    state.set(id, 'open')
    for (const next of after) visit(next, id)
    state.set(id, 'clear')
  }
  for (const id of starts) visit(id, id)
}

function parseSetting(key: keyof Settings, value: string): string | number | boolean {
  const bad = (want: string) => new WindlassError(`${key} must be ${want}, not "${value}"`)
  const type = typeof DEFAULTS[key]
  if (type === 'boolean') {
    if (value !== 'true' && value !== 'false') throw bad('true or false')
    return value === 'true'
  }
  if (!value.trim()) throw bad(type === 'number' ? 'a number' : 'non-empty')
  if (type === 'string') return value
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw bad('a number of 0 or more')
  if ((key === 'maxWorkers' || key === 'maxAttempts') && !(Number.isInteger(n) && n >= 1)) throw bad('a whole number of 1 or more')
  if (key === 'usageCeiling' && n > 1) throw bad('between 0 and 1')
  return n
}

export function openStore(home: string = homeDir(), readonly = false): Store {
  const dir = path.resolve(home)
  if (!readonly) fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'windlass.db'), { readOnly: readonly, timeout: readonly ? 100 : 5000 })

  const run = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).run(...args)
  const get = (sql: string, ...args: SQLInputValue[]): any => db.prepare(sql).get(...args)
  const all = (sql: string, ...args: SQLInputValue[]): any[] => db.prepare(sql).all(...args)

  function tx<T>(work: () => T): T {
    if (db.isTransaction) return work()
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = work()
      db.exec('COMMIT')
      return out
    } catch (e) {
      // SQLite may already have rolled back by itself.
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    }
  }

  try {
    if (readonly && get('PRAGMA user_version').user_version !== VERSION) throw new WindlassError('unsupported windlass database schema')
    if (!readonly) {
      db.exec('PRAGMA busy_timeout = 5000')
      // Switching a new file to WAL can report "locked" without waiting out busy_timeout.
      for (const deadline = Date.now() + 5000; ;) {
        try {
          db.exec('PRAGMA journal_mode = WAL')
          break
        } catch (e: any) {
          if ((e.errcode & 0xff) !== 5 || Date.now() > deadline) throw e
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        }
      }
      db.exec('PRAGMA foreign_keys = ON')
      const version = () => get('PRAGMA user_version').user_version as number
      if (version() !== VERSION) {
        tx(() => {
          // Read again under the write lock: another process may have just created it.
          const found = version()
          if (found > VERSION) throw new WindlassError(`${dir} was written by a newer windlass (schema ${found})`)
          if (found === 0) db.exec(`${SCHEMA}PRAGMA user_version = ${VERSION}`)
        })
      }
    }
  } catch (e) {
    db.close()
    throw e
  }

  if (!readonly) db.exec('CREATE INDEX IF NOT EXISTS tasks_worktree ON tasks (state) WHERE worktree IS NOT NULL; CREATE INDEX IF NOT EXISTS tasks_recent ON tasks (updatedAt DESC)')

  // An earlier version kept a running cost total in a fact; drop it and its trigger.
  if (!readonly && get(`SELECT 1 FROM sqlite_master WHERE name = 'cost_total_update' UNION ALL SELECT 1 FROM facts WHERE key = 'cost-total'`)) {
    db.exec("DROP TRIGGER IF EXISTS cost_total_update; DELETE FROM facts WHERE key = 'cost-total'")
  }

  const task = (id: string): Task | null => {
    const r = get('SELECT * FROM tasks WHERE id = ?', id)
    return r ? toTask(r) : null
  }
  const must = (id: string): Task => {
    const t = task(id)
    if (!t) throw new WindlassError(`no task "${id}"`)
    return t
  }

  /** Writes fields (and state) in one statement; false if the state guard did not match. */
  function write(id: string, fields: TaskFields, to?: State, from?: State[]): boolean {
    if (fields.after) {
      const after = fields.after
      checkDependencies([id], (x) => (x === id ? after : task(x)?.after ?? null))
    }
    const set = ['updatedAt = ?']
    const args: SQLInputValue[] = [Date.now()]
    for (const key of FIELDS) {
      const v = fields[key]
      if (v === undefined) continue
      set.push(`"${key}" = ?`)
      args.push(Array.isArray(v) ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v)
    }
    if (to) {
      set.push('state = ?')
      args.push(to)
    }
    const guard = from ? ` AND state IN (${from.map(() => '?').join()})` : ''
    return run(`UPDATE tasks SET ${set.join()} WHERE id = ?${guard}`, ...args, id, ...(from ?? [])).changes === 1
  }

  const closeNews = (taskId: string) => {
    run('UPDATE news SET closedAt = ? WHERE taskId = ? AND closedAt IS NULL', Date.now(), taskId)
  }

  function settings(): Settings {
    const out: any = { ...DEFAULTS }
    for (const { key, value } of all('SELECT * FROM settings')) {
      if (Object.hasOwn(DEFAULTS, key)) out[key] = parseSetting(key as keyof Settings, value)
    }
    return out
  }

  function insertTasks(batch: NewTask[]): Task[] {
    const explicit = new Set<string>()
    for (const { id, title, brief, project } of batch) {
      if (!title.trim()) throw new WindlassError(`a task has an empty title (brief: "${brief.slice(0, 40)}")`)
      if (!brief.trim()) throw new WindlassError(`task "${title}" has an empty brief`)
      if (!get('SELECT 1 FROM projects WHERE name = ?', project)) {
        throw new WindlassError(`task "${title}" names unknown project "${project}"`)
      }
      if (id === undefined) continue
      if (!ID.test(id)) throw new WindlassError(`bad task id "${id}": use a-z, 0-9 and dashes, at most 48`)
      if (RESERVED.test(id)) throw new WindlassError(`task id "${id}" is a reserved Windows name`)
      if (explicit.has(id) || task(id)) throw new WindlassError(`task id "${id}" already exists`)
      explicit.add(id)
    }

    const taken = new Set(explicit)
    const planned = new Map<string, NewTask>()
    for (const t of batch) {
      const id = t.id ?? slug(t.title, (x) => taken.has(x) || task(x) !== null)
      taken.add(id)
      planned.set(id, t)
    }
    checkDependencies([...planned.keys()], (id) => {
      const t = planned.get(id)
      return t ? t.after ?? [] : task(id)?.after ?? null
    })

    const models = settings()
    const byKind = { code: models.modelCode, docs: models.modelDocs, scout: models.modelScout }
    const now = Date.now()
    return [...planned].map(([id, t]) => {
      const kind = t.kind ?? 'code'
      run(`INSERT INTO tasks (id, project, kind, title, brief, model, priority, "after", state, branch, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        id, t.project, kind, t.title, t.brief, t.model ?? byKind[kind], t.priority ?? 0,
        JSON.stringify(t.after ?? []), `windlass/${id}`, now, now)
      return must(id)
    })
  }

  return {
    home: dir,
    close: () => { if (db.isOpen) db.close() },

    saveProject(p) {
      run(`INSERT INTO projects (name, path, base, "check", setup, delivery, autoLand, fullProfile)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET path = excluded.path, base = excluded.base, "check" = excluded."check",
          setup = excluded.setup, delivery = excluded.delivery, autoLand = excluded.autoLand,
          fullProfile = excluded.fullProfile`,
        p.name, p.path, p.base, p.check, p.setup, p.delivery, Number(p.autoLand), Number(p.fullProfile))
    },
    project(name) {
      const r = get('SELECT * FROM projects WHERE name = ?', name)
      return r ? toProject(r) : null
    },
    projects: () => all('SELECT * FROM projects ORDER BY name').map(toProject),
    removeProject(name) {
      tx(() => {
        const open = get(`SELECT id FROM tasks WHERE project = ?
          AND state NOT IN ('landed', 'reported', 'failed', 'cancelled') LIMIT 1`, name)
        if (open) throw new WindlassError(`project "${name}" still has unfinished tasks, such as "${open.id}"`)
        run('DELETE FROM projects WHERE name = ?', name)
      })
    },

    addTasks: (batch) => tx(() => insertTasks(batch)),
    task,
    tasks(filter = {}) {
      const where: string[] = []
      const args: string[] = []
      if (filter.states) {
        where.push(`state IN (${filter.states.map(() => '?').join()})`)
        args.push(...filter.states)
      }
      if (filter.project !== undefined) {
        where.push('project = ?')
        args.push(filter.project)
      }
      if (filter.worktree) where.push('worktree IS NOT NULL')
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
      return all(`SELECT * FROM tasks ${clause} ORDER BY ${filter.recent ? `updatedAt DESC LIMIT ${Math.max(1, Math.floor(filter.recent))}` : 'createdAt, seq'}`, ...args).map(toTask)
    },
    update: (id, fields) => tx(() => {
      must(id)
      write(id, fields)
      return must(id)
    }),
    move(id, from, to, fields = {}) {
      const states = ([] as State[]).concat(from)
      for (const s of states) {
        if (!MOVES[s].includes(to)) throw new WindlassError(`task "${id}" cannot move from ${s} to ${to}`)
      }
      return tx(() => {
        if (!states.includes(must(id).state)) return null
        write(id, fields, to, states)
        closeNews(id)
        return must(id)
      })
    },
    runnable: (now) => all(`SELECT * FROM tasks t WHERE state = 'queued' AND notBefore <= ?
      AND NOT EXISTS (SELECT 1 FROM json_each(t."after") a JOIN tasks d ON d.id = a.value WHERE d.state NOT IN ${DONE})
      ORDER BY priority DESC, createdAt, seq`, now).map(toTask),
    waitingOn: (id) => all(`SELECT d.id FROM tasks t, json_each(t."after") a JOIN tasks d ON d.id = a.value
      WHERE t.id = ? AND d.state NOT IN ${DONE} ORDER BY a.key`, id).map((r) => r.id),

    startRun(r) {
      return toRun(get(`INSERT INTO runs (taskId, pid, pidStart, logPath, startedAt) VALUES (?, ?, ?, ?, ?) RETURNING *`,
        r.taskId, r.pid, r.pidStart, r.logPath, r.startedAt))
    },
    endRun(id, outcome, endedAt) {
      run('UPDATE runs SET outcome = ?, endedAt = ? WHERE id = ? AND endedAt IS NULL', outcome, endedAt, id)
    },
    runCount: (id) => get('SELECT count(*) AS n FROM runs WHERE taskId = ?', id).n,
    lastRun: (id) => { const row = get('SELECT * FROM runs WHERE taskId = ? ORDER BY id DESC LIMIT 1', id); return row ? toRun(row) : null },
    totalCost: () => get('SELECT COALESCE(SUM(costUsd), 0) AS n FROM tasks').n,
    liveRuns: () => all('SELECT * FROM runs WHERE endedAt IS NULL ORDER BY id').map(toRun),
    runs: (taskId) => all('SELECT * FROM runs WHERE taskId = ? ORDER BY startedAt, id', taskId).map(toRun),

    queueMessage(taskId, text) {
      run('INSERT INTO messages (taskId, text) VALUES (?, ?)', taskId, text)
    },
    takeMessages: (taskId) => tx(() => {
      const texts = all('SELECT text FROM messages WHERE taskId = ? ORDER BY id', taskId).map((r) => r.text as string)
      run('DELETE FROM messages WHERE taskId = ?', taskId)
      return texts
    }),
    hasMessages: (taskId) => get('SELECT 1 FROM messages WHERE taskId = ? LIMIT 1', taskId) !== undefined,

    raise: (taskId, kind, text) => tx(() => toNews(
      get('SELECT * FROM news WHERE taskId = ? AND closedAt IS NULL AND kind = ? AND text = ?', taskId, kind, text)
      ?? get('INSERT INTO news (taskId, kind, text, createdAt) VALUES (?, ?, ?, ?) RETURNING *', taskId, kind, text, Date.now()),
    )),
    openNews: (opts) => all(`SELECT * FROM news WHERE closedAt IS NULL
      ${opts?.unseenOnly ? 'AND seenAt IS NULL' : ''} ORDER BY id`).map(toNews),
    markSeen(ids) {
      run('UPDATE news SET seenAt = ? WHERE seenAt IS NULL AND id IN (SELECT value FROM json_each(?))',
        Date.now(), JSON.stringify(ids))
    },
    closeNews,

    settings,
    setSetting(key, value) {
      if (!Object.hasOwn(DEFAULTS, key)) {
        throw new WindlassError(`unknown setting "${key}"; valid: ${Object.keys(DEFAULTS).join(', ')}`)
      }
      const parsed = parseSetting(key as keyof Settings, value)
      run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(parsed))
      return settings()
    },

    fact: (key) => get('SELECT value FROM facts WHERE key = ?', key)?.value ?? null,
    atomic: tx,
    facts: (prefix) => all('SELECT key, value FROM facts WHERE key >= ? AND key < ? ORDER BY key', prefix, prefix + '\uffff')
      .map((r) => ({ key: r.key as string, value: r.value as string })),
    setFact(key, value) {
      if (value === null) run('DELETE FROM facts WHERE key = ?', key)
      else run('INSERT INTO facts VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
    },
  }
}
