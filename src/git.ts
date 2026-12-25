import { executable } from './safety.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { WindlassError } from './types.ts'

// Worktree metadata comes only from the main repository's registrations, never its .git file.
export interface Registered { path: string; admin: string }

function requireRegistration(tree: Location): asserts tree is Registered {
  if (typeof tree === 'string' || !tree.admin) throw new WindlassError(`${directory(tree)} has no worktree registration`)
}
// A string names the captain's repository. Worker operations require an explicit registration.
type Location = string | Registered
const directory = (where: Location) => typeof where === 'string' ? where : where.path
const pathKey = (p: string) => resolve(p).toLowerCase()
export function trustWorktree(repo: string, dir: string): Registered {
  if (isLink(dir)) throw new WindlassError(`${dir} is a link, not a worktree`)
  const dotGit = join(repo, '.git')
  const common = lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()
    ? dotGit : resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).trim())
  const entries = join(common, 'worktrees')
  if (existsSync(entries)) for (const name of readdirSync(entries)) {
    const admin = join(entries, name)
    const pointer = join(admin, 'gitdir')
    if (existsSync(pointer) && pathKey(readFileSync(pointer, 'utf8').trim()) === pathKey(join(dir, '.git'))) {
      return { path: resolve(dir), admin }
    }
  }
  throw new WindlassError(`${dir} has no worktree registration in ${repo}`)
}

class GitError extends WindlassError {
  status: number | null
  stdout: string
  constructor(message: string, status: number | null, stdout: string) {
    super(message)
    this.status = status
    this.stdout = stdout
  }
}

/** timeout is for commands that talk to a remote: these run synchronously, so a stall would stop everything. */
function git(where: Location, args: string[], timeout?: number, input?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' }
  // Inherited from a hook, these would silently point every command at another repository.
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  const cwd = directory(where)
  const admin = typeof where === 'string' ? null : where.admin
  if (!admin && lstatSync(join(cwd, '.git'), { throwIfNoEntry: false })?.isFile()) {
    throw new WindlassError(`${cwd} has no trusted worktree registration; use its main repository`)
  }
  if (admin && !existsSync(join(admin, 'gitdir'))) throw new WindlassError(`${cwd} has no worktree registration`)
  const location = admin ? [`--git-dir=${admin}`, `--work-tree=${resolve(cwd)}`] : []
  try {
    // Hooks may be code written by a worker. The null device cannot contain hooks.
    // fsmonitor's daemon keeps handles open, which blocks removing a worktree.
    return execFileSync(executable('git'), [...location, '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', ...args], {
      cwd, env, timeout, input, encoding: 'utf8', stdio: 'pipe', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    })
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string; stderr?: string; message: string }
    throw new GitError(`git ${args.join(' ')} failed in ${cwd}: ${err.stderr?.trim() || err.message}`, err.status ?? null, err.stdout ?? '')
  }
}

/** For questions git answers with an exit code: null means that "no", anything else still throws. */
function ask(cwd: Location, args: string[], no = 1, timeout?: number): string | null {
  try {
    return git(cwd, args, timeout).trim()
  } catch (e) {
    if (e instanceof GitError && e.status === no) return null
    throw e
  }
}

export const isAncestor = (cwd: Location, a: string, b: string) => ask(cwd, ['merge-base', '--is-ancestor', a, b]) !== null
export const resolveRef = (cwd: Location, ref: string) => ask(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
const currentBranch = (cwd: Location) => ask(cwd, ['symbolic-ref', '-q', 'HEAD'])?.replace(/^refs\/heads\//, '') ?? null
/** A branch name wins over a tag or other ref of the same name. */
const branchOr = (cwd: Location, name: string) => (resolveRef(cwd, `refs/heads/${name}`) ? `refs/heads/${name}` : name)
const zsplit = (s: string) => s.split('\0').filter(Boolean)

export function tip(path: Location, ref: string): string {
  const sha = resolveRef(path, ref)
  if (!sha) throw new WindlassError(`${ref} does not exist in ${path}`)
  return sha
}

export function inspectRepo(path: string): { root: string; branch: string | null; hasOrigin: boolean } {
  if (git(path, ['rev-parse', '--is-bare-repository']).trim() === 'true') {
    throw new WindlassError(`${path} is a bare repository`)
  }
  const root = resolve(git(path, ['rev-parse', '--show-toplevel']).trim())
  if (!resolveRef(root, 'HEAD')) throw new WindlassError(`${root} has no commits yet`)
  return { root, branch: currentBranch(root), hasOrigin: git(root, ['remote']).split(/\r?\n/).includes('origin') }
}

export function defaultBase(path: string): string {
  const remote = ask(path, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])?.replace('refs/remotes/origin/', '')
  for (const name of [remote, 'main', 'master']) {
    if (name && resolveRef(path, `refs/heads/${name}`)) return name
  }
  const current = currentBranch(path)
  if (!current) throw new WindlassError(`Cannot tell which branch is the base in ${path}: HEAD is detached`)
  return current
}

/** Comparable form of a path that may no longer exist. */
function canonical(path: string): string {
  const full = resolve(path)
  if (existsSync(full)) return realpathSync.native(full).toLowerCase()
  const parent = dirname(full)
  return parent === full ? full.toLowerCase() : join(canonical(parent), basename(full).toLowerCase())
}

interface Worktree { path: string; head: string; branch: string | null; locked: string | null }

/** The first entry is always the main clone. */
function worktrees(repo: string): Worktree[] {
  const out: Worktree[] = []
  for (const line of zsplit(git(repo, ['worktree', 'list', '--porcelain', '-z']))) {
    const space = line.indexOf(' ')
    const key = space < 0 ? line : line.slice(0, space)
    const value = space < 0 ? '' : line.slice(space + 1)
    if (key === 'worktree') out.push({ path: value, head: '', branch: null, locked: null })
    else if (key === 'HEAD') out.at(-1)!.head = value
    else if (key === 'branch') out.at(-1)!.branch = value.replace(/^refs\/heads\//, '')
    else if (key === 'locked') out.at(-1)!.locked = value
  }
  return out
}

const prune = (repo: string) => git(repo, ['worktree', 'prune', '--expire=now'])
const findWorktree = (repo: string, dir: string) => worktrees(repo).find(w => canonical(w.path) === canonical(dir))

/**
 * A worker killed during a git command leaves index.lock behind and every later one fails. Callers
 * have no worker alive, so an old lock is stale. The main clone's lock is the captain's: never touched.
 */
function clearStaleLock(worktree: Registered): void {
  requireRegistration(worktree)
  const lock = join(worktree.admin, 'index.lock')
  const stat = statSync(lock, { throwIfNoEntry: false })
  if (stat && Date.now() - stat.mtimeMs > 5000) unlinkSync(lock)
}

export function addWorktree(repo: string, dir: string, branch: string, base: string): string {
  const full = resolve(dir)
  if (isLink(full)) throw new WindlassError(`${full} is a link, not a worktree`)
  const baseRef = branchOr(repo, base)
  tip(repo, baseRef)
  if (existsSync(full)) trustWorktree(repo, full)
  prune(repo)
  let found = findWorktree(repo, full)
  // git holds this lock until the checkout is complete, so it marks a creation that was cut short.
  if (found?.locked === 'initializing') {
    git(repo, ['worktree', 'unlock', found.path])
    remove(full)
    prune(repo)
    found = undefined
  }
  if (found && found.branch !== branch) {
    throw new WindlassError(`${full} is already a worktree on ${found.branch ?? 'a detached HEAD'}, not ${branch}`)
  }
  if (found) clearStaleLock(trustWorktree(repo, full))
  if (!found) {
    const exists = resolveRef(repo, `refs/heads/${branch}`)
    git(repo, ['worktree', 'add', ...(exists ? [full, branch] : ['--no-track', '-b', branch, full, baseRef])])
  }
  return git(repo, ['merge-base', `refs/heads/${branch}`, baseRef]).trim()
}

function dirtyFiles(worktree: Location): string[] {
  const status = git(worktree, ['status', '--ignore-submodules=all', '--porcelain', '-z', '--untracked-files=all', '--no-renames'])
  return zsplit(status).map(entry => entry.slice(3))
}

export function facts(worktree: Registered, base: string): { branch: string | null; dirty: string[]; ahead: number; head: string; onBase: boolean } {
  clearStaleLock(worktree)
  if (ask(worktree, ['config', '--bool', 'core.sparseCheckout']) !== 'true') {
    // update-index applies only the last flag option to the paths on stdin.
    const entries = zsplit(git(worktree, ['ls-files', '-v', '-z']))
    for (const [flag, match] of [['--no-skip-worktree', /^[Ss]/], ['--no-assume-unchanged', /^[a-z]/]] as const) {
      const files = entries.filter(entry => match.test(entry)).map(entry => entry.slice(2) + '\0').join('')
      if (files) git(worktree, ['update-index', flag, '-z', '--stdin'], undefined, files)
    }
  }
  const baseRef = branchOr(worktree, base)
  const head = tip(worktree, 'HEAD')
  const [behind, ahead] = git(worktree, ['rev-list', '--left-right', '--count', `${baseRef}...${head}`]).trim().split(/\s+/).map(Number)
  return {
    branch: currentBranch(worktree),
    dirty: dirtyFiles(worktree),
    ahead: ahead!,
    head,
    onBase: behind === 0,
  }
}

export function abortRebase(worktree: Registered): void {
  requireRegistration(worktree)
  const gitPath = (name: string) => resolve(worktree.path, git(worktree, ['rev-parse', '--git-path', name]).trim())
  if (!['rebase-merge', 'rebase-apply'].some(name => existsSync(gitPath(name)))) return
  git(worktree, ['rebase', '--abort'])
}

export function rebase(worktree: Registered, base: string): { ok: true; head: string } | { ok: false; conflicts: string[] } {
  clearStaleLock(worktree)
  abortRebase(worktree)
  const onto = tip(worktree, branchOr(worktree, base))
  try {
    git(worktree, ['-c', 'rebase.autoStash=false', '-c', 'rebase.updateRefs=false', '-c', 'rerere.enabled=false', 'rebase', onto])
  } catch (e) {
    const conflicts = zsplit(git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z']))
    abortRebase(worktree)
    if (conflicts.length === 0) throw e
    return { ok: false, conflicts }
  }
  return { ok: true, head: tip(worktree, 'HEAD') }
}

export function isLanded(repo: string, base: string, head: string): boolean {
  return isAncestor(repo, head, branchOr(repo, base))
}

export function landLocal(repo: string, base: string, head: string): void {
  const ref = `refs/heads/${base}`
  const old = tip(repo, ref)
  const sha = tip(repo, head)
  if (isAncestor(repo, sha, old)) return
  if (!isAncestor(repo, old, sha)) {
    throw new WindlassError(`Cannot land: ${base} has commits this work does not include. Rebase the work first.`)
  }
  const checkout = worktrees(repo).find(w => w.branch === base && existsSync(w.path))
  if (!checkout) {
    git(repo, ['update-ref', ref, sha, old])
    return
  }
  try {
    // Never stash the captain's edits, and never replace even an ignored file of theirs.
    const target = pathKey(checkout.path) === pathKey(repo) ? repo : trustWorktree(repo, checkout.path)
    git(target, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha])
  } catch (e) {
    throw new WindlassError(`Cannot land into ${base}: git would not update your checkout at ${checkout.path}. Commit, stash or move your changes there, then try again. ${(e as Error).message}`)
  }
}

/** Includes mount-point junctions that lstat does not label as symbolic links. */
function isLink(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (stat.isSymbolicLink()) return true
  return pathKey(realpathSync.native(path)) !== pathKey(join(realpathSync.native(dirname(path)), basename(path)))
}

/** Deletes a tree without ever following a junction or symlink: the link goes, its target stays. */
function remove(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  // Most of a tree is plain files: no link test or rmdir for those.
  if (!stat.isDirectory() && !stat.isSymbolicLink()) return unlinkSync(path)
  try { rmdirSync(path); return } catch (e) {
    if (isLink(path)) {
      if (stat.isSymbolicLink()) return unlinkSync(path)
      throw e // never recurse through a junction that could not be removed
    }
    if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  for (const name of readdirSync(path)) remove(join(path, name))
  rmdirSync(path)
}

/** Windows keeps files locked for a moment after their owner exits. */
function retry(action: () => void, path: string): void {
  const until = Date.now() + 5000
  for (;;) {
    try {
      return action()
    } catch (e) {
      if (Date.now() > until) {
        throw new WindlassError(`Could not remove ${path}, something is still using it: ${(e as Error).message}`)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    }
  }
}

export function removeWorktree(repo: string, dir: string, opts: { base: string; force?: boolean }): void {
  const full = resolve(dir)
  if (isLink(full)) throw new WindlassError(`${full} is a link, not a worktree`)
  const list = worktrees(repo)
  const target = canonical(full)
  if (list[0] && canonical(list[0].path) === target) {
    throw new WindlassError(`${full} is the main clone, not a disposable worktree`)
  }
  const found = list.find(w => canonical(w.path) === target)
  const baseRef = branchOr(repo, opts.base)
  // The directory is renamed away before deleting: the rename either happens whole or not at all,
  // so a locked file can never leave a half-deleted worktree that later looks dirty.
  const doomed = `${full}.windlass-removing`

  if (existsSync(full)) {
    if (!found) throw new WindlassError(`${full} is not a worktree of ${repo}`)
    if (list.some(w => canonical(w.path).startsWith(target + sep))) {
      throw new WindlassError(`${full} contains another worktree`)
    }
    const tree = trustWorktree(repo, full)
    if (!opts.force) {
      if (found.locked !== null) throw new WindlassError(`${full} is locked`)
      if (!existsSync(join(full, '.git'))) throw new WindlassError(`${full} has lost its .git file, so its state cannot be checked`)
      const dirty = dirtyFiles(tree)
      if (dirty.length) throw new WindlassError(`${full} has uncommitted files: ${dirty.slice(0, 10).join(', ')}`)
      if (!isAncestor(tree, 'HEAD', baseRef)) throw new WindlassError(`${full} has commits that are not in ${opts.base}`)
    }
    retry(() => {
      remove(doomed)
      renameSync(full, doomed)
    }, full)
  }
  retry(() => remove(doomed), doomed)
  if (!found) return

  if (found.locked !== null && opts.force) git(repo, ['worktree', 'unlock', found.path])
  const branch = found.branch
  if (branch && branch !== opts.base) {
    const sha = resolveRef(repo, `refs/heads/${branch}`)
    if (sha && (opts.force || isAncestor(repo, sha, baseRef))) {
      // Before pruning, so a crash in between still leaves the record that names the branch.
      git(repo, ['update-ref', '-d', `refs/heads/${branch}`, sha])
      ask(repo, ['config', '--remove-section', `branch.${branch}`], 128)
    }
  }
  prune(repo)
}

export function diff(worktree: Registered, base: string, stat?: boolean, head = 'HEAD'): string {
  requireRegistration(worktree)
  const sha = /^[a-f0-9]{40,64}$/.test(head) ? head : tip(worktree, head)
  const from = git(worktree, ['merge-base', branchOr(worktree, base), sha]).trim()
  return git(worktree, ['diff', '--text', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-color', ...(stat ? ['--stat'] : []), from, sha, '--'])
}

export function push(worktree: Registered, branch: string, sha: string): void {
  requireRegistration(worktree)
  const exists = ask(worktree, ['ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`], 2, 60_000) !== null
  git(worktree, ['push', '-u', ...(exists ? ['--force-with-lease'] : []), 'origin', `${sha}:refs/heads/${branch}`], 300_000)
}

/** The base a 'pr' project is compared against is origin's, so refresh it first. */
export function fetch(repo: string, base: string): void {
  git(repo, ['fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], 60_000)
}

/**
 * Restores tracked files and deletes untracked, non-ignored ones. Never `git clean`: a junction
 * anywhere on a path is removed as a link, so nothing outside the worktree is touched.
 */
export function discardLeftovers(worktree: Location): void {
  requireRegistration(worktree)
  const root = worktree.path
  if (isLink(root)) throw new WindlassError(`${root} is a link, not a worktree`)
  const list = (args: string[]) => zsplit(git(worktree, args))
  const unlinkLinks = (file: string): boolean => {
    let path = root
    for (const part of file.split('/').filter(Boolean)) {
      path = join(path, part)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return true
      if (isLink(path)) {
        remove(path)
        return true
      }
    }
    return false
  }
  // Before the restore, which would otherwise write through a junction standing in for a folder.
  for (const file of list(['ls-files', '-z'])) unlinkLinks(file)
  for (const file of list(['ls-files', '-z', '--others', '--exclude-standard'])) {
    if (unlinkLinks(file)) continue
    remove(join(root, file))
    for (let dir = dirname(join(root, file)); dir !== root && existsSync(dir) && !readdirSync(dir).length; dir = dirname(dir)) rmdirSync(dir)
  }
  git(worktree, ['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'])
}

/** Lines `diff --check` reports for conflict markers in what is staged; its other complaints are style. */
function stagedMarkers(worktree: Registered): string[] {
  try {
    git(worktree, ['diff', '--cached', '--check', '--no-ext-diff', '--no-textconv'])
    return []
  } catch (e) {
    if (!(e instanceof GitError) || !e.stdout) throw e
    return e.stdout.split('\n').filter(line => line.includes('leftover conflict marker'))
  }
}

/**
 * Commits everything not ignored, as the captain, with hooks disabled: the commit for an agent that cannot
 * write git data. Returns why it was refused, or null. Safe to repeat.
 */
export function commitAll(worktree: Registered, message: string): string | null {
  clearStaleLock(worktree)
  git(worktree, ['add', '-A'])
  const markers = stagedMarkers(worktree)
  if (markers.length) return `Conflict markers are still in:\n${markers.slice(0, 20).join('\n')}`
  if (ask(worktree, ['diff', '--cached', '--quiet']) !== null) return null
  try {
    git(worktree, ['commit', '-q', '-F', '-'], 300_000, message)
  } catch (e) {
    const { message: why, stdout } = e as GitError
    if (why.includes('index.lock')) throw e
    return `git refused the commit:\n${`${stdout}\n${why}`.trim().slice(-3000)}`
  }
  return null
}

/** Whether a reapply was begun and not finished. Until it is, no worker has run in the tree since. */
export function reapplying(worktree: Registered, ref: string): boolean {
  requireRegistration(worktree)
  return resolveRef(worktree, `${ref}/applying`) !== null
}

/**
 * For work that conflicts and whose agent cannot rebase: moves the branch to the base and applies the
 * old commits on top as uncommitted changes, conflict markers and all. Returns the conflicting files.
 * The old head is kept at <ref>/before. Safe to repeat after dying anywhere, until finishReapply().
 */
export function reapply(worktree: Registered, base: string, ref: string): string[] {
  clearStaleLock(worktree)
  abortRebase(worktree)
  const onto = tip(worktree, branchOr(worktree, base))
  let old = resolveRef(worktree, `${ref}/applying`)
  if (!old) {
    const dirty = dirtyFiles(worktree)
    if (dirty.length) throw new WindlassError(`${worktree.path} has uncommitted files: ${dirty.slice(0, 10).join(', ')}`)
    old = tip(worktree, 'HEAD')
    git(worktree, ['update-ref', `${ref}/before`, old])
    git(worktree, ['update-ref', `${ref}/applying`, old])
  }
  // Only what an earlier, cut-short try wrote can be here: all of the worker's work is in `old`.
  git(worktree, ['reset', '-q'])
  discardLeftovers(worktree)
  git(worktree, ['reset', '-q', '--hard', onto])
  try {
    git(worktree, ['-c', 'rerere.enabled=false', '-c', 'merge.autoStash=false', 'merge', '--squash', '--ff', old])
  } catch (e) {
    const conflicts = zsplit(git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z']))
    if (!conflicts.length) throw e
    return conflicts
  }
  return []
}

export function finishReapply(worktree: Registered, ref: string): void {
  requireRegistration(worktree)
  git(worktree, ['update-ref', '-d', `${ref}/applying`])
}

/** Forgets the saved work of a task that has landed. */
export function dropSaved(repo: string, ref: string): void {
  for (const name of [`${ref}/before`, `${ref}/applying`]) {
    if (resolveRef(repo, name)) git(repo, ['update-ref', '-d', name])
  }
}
