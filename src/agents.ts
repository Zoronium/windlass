// Which agent a model spec means: claude, codex, the presets, and whatever <home>/agents.json adds.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { follow, readRun, workerLaunch } from './claude.ts'
import { codex } from './codex.ts'
import { genericAgent, isObject, resolveCommand } from './generic.ts'
import type { GenericSpec } from './generic.ts'
import { WindlassError } from './types.ts'
import type { Agent } from './types.ts'

const claude: Agent = { name: 'claude', launch: workerLaunch, read: readRun, follow, endEvent: true, reportsUsage: true, signIn: 'claude' }

const BUILT_IN = [
  { agent: claude, env: 'WINDLASS_CLAUDE', note: 'Claude Code' },
  { agent: codex, env: 'WINDLASS_CODEX', note: 'Codex CLI' },
]

const GROK = [
  '--no-auto-update', '--prompt-file', '{promptFile}', '--output-format', 'json', '--permission-mode', 'auto', '{modelArgs}',
]
// the prompt file is outside the worktree, which is all Gemini may read unless told otherwise
const GEMINI = [
  '-p', '{prompt}', '-o', 'json', '--approval-mode', 'auto_edit', '--skip-trust', '--include-directories', '{runDir}', '{modelArgs}',
]
const AGY = ['--mode', 'accept-edits', '--no-server', '--output-format', 'json', '{modelArgs}']
// The title only puts the run's path on the command line, by which a lost worker is found. The message must
// not name that file: opencode may not open files outside the worktree, and ends the run when refused.
const OPENCODE = ['run', '--format', 'json', '--title', '{promptFile}', '{modelArgs}']
const OPENCODE_SAY = 'Follow the instructions that come after this message.'

// Each note says how far the preset has been tried against the real CLI.
const PRESETS: Record<string, GenericSpec> = {
  grok: {
    command: 'grok',
    args: ['-s', '{sessionId}', ...GROK],
    resumeArgs: ['-r', '{sessionId}', ...GROK],
    modelArgs: ['-m', '{model}'],
    signIn: 'grok login',
    note: 'tested',
  },
  opencode: {
    command: 'opencode',
    args: [...OPENCODE, OPENCODE_SAY],
    resumeArgs: [...OPENCODE, '-s', '{sessionId}', OPENCODE_SAY],
    modelArgs: ['--model', '{model}'],
    signIn: 'opencode auth login',
    note: 'tested; set a working provider/model, for example opencode:opencode/big-pickle',
  },
  // Google's CLI for individual accounts
  agy: {
    command: 'agy',
    args: [...AGY, '-p', '{prompt}'],
    resumeArgs: ['--conversation', '{sessionId}', ...AGY, '-p', '{prompt}'],
    modelArgs: ['--model', '{model}'],
    stdin: false,
    commits: false,
    commands: false,
    signIn: 'agy login',
    note: 'recommended for a Google account; edits files but runs no commands: windlass runs the check and commits',
  },
  gemini: {
    command: 'gemini',
    args: [...GEMINI, '--session-id', '{sessionId}'],
    resumeArgs: [...GEMINI, '--resume', '{sessionId}'],
    modelArgs: ['-m', '{model}'],
    // signed out it asks to open a browser and reads the answer from stdin
    env: { NO_BROWSER: 'true' },
    stdin: false,
    commits: false,
    commands: false,
    signIn: 'gemini',
    note: 'for Code Assist organisations and legacy paid API keys; not tested signed in',
  },
}

const LISTS = ['args', 'resumeArgs', 'modelArgs', 'noModelArgs']
const TEXTS = ['note', 'signIn']
const FLAGS = ['stdin', 'commits', 'commands']
const FIELDS = ['command', ...LISTS, ...TEXTS, ...FLAGS, 'env']

/** The presets, with <home>/agents.json laid over them. */
function specs(home: string): Map<string, GenericSpec> {
  const out = new Map(Object.entries(PRESETS))
  const path = join(home, 'agents.json')
  const fail = (problem: string) => new WindlassError(`${path}: ${problem}`)
  let file: unknown
  try {
    // Windows editors may write a byte order mark
    file = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw fail((error as Error).message)
  }
  if (!isObject(file)) throw fail('must be an object mapping agent names to specs')

  for (const [name, spec] of Object.entries(file)) {
    if (!name || name.includes(':')) throw fail(`"${name}" is not a usable agent name`)
    if (BUILT_IN.some((b) => b.agent.name === name)) throw fail(`"${name}" is built in and cannot be redefined`)
    if (!isObject(spec)) throw fail(`"${name}" must be an object`)
    const unknown = Object.keys(spec).find((key) => !FIELDS.includes(key))
    if (unknown) throw fail(`"${name}".${unknown} is not a known field (${FIELDS.join(', ')})`)
    if (typeof spec.command !== 'string' || !spec.command) throw fail(`"${name}".command must be a non-empty string`)
    for (const key of TEXTS) {
      if (spec[key] !== undefined && typeof spec[key] !== 'string') throw fail(`"${name}".${key} must be a string`)
    }
    for (const key of FLAGS) {
      if (spec[key] !== undefined && typeof spec[key] !== 'boolean') throw fail(`"${name}".${key} must be true or false`)
    }
    if (spec.env !== undefined && !(isObject(spec.env) && Object.values(spec.env).every((v) => typeof v === 'string'))) {
      throw fail(`"${name}".env must be an object of strings`)
    }
    for (const key of LISTS) {
      const list = spec[key]
      if (list === undefined && key !== 'args') continue
      if (!Array.isArray(list) || !list.every((a) => typeof a === 'string')) throw fail(`"${name}".${key} must be an array of strings`)
    }
    out.set(name, spec as GenericSpec)
  }
  return out
}

export function parseModel(spec: string): { agent: string; model: string } {
  if (/^-|[\s\p{Cc}]/u.test(spec) || spec.slice(spec.indexOf(':') + 1).startsWith('-')) throw new WindlassError('A model name cannot start with - or contain whitespace or control characters')
  const colon = spec.indexOf(':')
  return colon < 0 ? { agent: spec, model: '' } : { agent: spec.slice(0, colon), model: spec.slice(colon + 1) }
}

export function agentFor(spec: string, home: string): Agent {
  const { agent } = parseModel(spec)
  // built-ins first, so a broken agents.json does not stop them
  const builtIn = BUILT_IN.find((b) => b.agent.name === agent)
  if (builtIn) return builtIn.agent
  const known = specs(home)
  const found = known.get(agent)
  if (found) return genericAgent(agent, found)
  const names = [...BUILT_IN.map((b) => b.agent.name), ...known.keys()]
  throw new WindlassError(`unknown agent "${agent}". Known agents: ${names.join(', ')}`)
}

function installed(command: string): boolean {
  try {
    return resolveCommand(command, process.env) !== null
  } catch (error) {
    if (error instanceof WindlassError) return false
    throw error
  }
}

export function agentNames(home: string): { name: string; installed: boolean; note: string }[] {
  return [
    ...BUILT_IN.map((b) => ({ name: b.agent.name, installed: installed(process.env[b.env] || b.agent.name), note: b.note })),
    ...[...specs(home)].map(([name, spec]) => ({ name, installed: installed(spec.command), note: spec.note ?? '' })),
  ]
}
