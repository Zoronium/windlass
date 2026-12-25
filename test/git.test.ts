import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { addWorktree, defaultBase, diff, facts, inspectRepo, isLanded, landLocal, push, rebase, removeWorktree, tip, trustWorktree } from '../src/git.ts'
import { WindlassError } from '../src/types.ts'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'windlass git ü ')))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))

let n = 0
const fresh = () => join(root, `t${++n}`)
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const write = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true })
  writeFileSync(join(dir, file), text)
}
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8')
const commit = (dir: string, file: string, text: string) => {
  write(dir, file, text)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', `change ${file}`)
  return git(dir, 'rev-parse', 'HEAD')
}
const configure = (dir: string) => {
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k!, v!)
}
function makeRepo() {
  const repo = join(fresh(), 'repo ü')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  configure(repo)
  commit(repo, 'a.txt', 'one\n')
  return repo
}
const lockPath = (dir: string) => resolve(dir, git(dir, 'rev-parse', '--git-path', 'index.lock'))
/** What a git command killed a while ago leaves behind. */
function staleLock(dir: string) {
  writeFileSync(lockPath(dir), '')
  const then = new Date(Date.now() - 10_000)
  utimesSync(lockPath(dir), then, then)
}
/** A clone plus a worktree on branch "work" holding one commit. */
function withWork() {
  const repo = makeRepo()
  const wt = join(dirname(repo), 'work tree ü')
  const base = addWorktree(repo, wt, 'work', 'main')
  const head = commit(wt, 'new.txt', 'new\n')
  return { repo, wt, base, head }
}
const hasBranch = (repo: string, branch: string) => git(repo, 'branch', '--list', branch) !== ''

test('inspectRepo describes a repo and rejects what is not usable', () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'sub'))
  assert.deepEqual(inspectRepo(join(repo, 'sub')), { root: repo, branch: 'main', hasOrigin: false })
  git(repo, 'checkout', '-q', '--detach')
  assert.equal(inspectRepo(repo).branch, null)

  const plain = fresh()
  mkdirSync(plain)
  assert.throws(() => inspectRepo(plain), WindlassError)
  assert.throws(() => inspectRepo(join(plain, 'missing')), WindlassError)
  git(plain, 'init', '-q')
  assert.throws(() => inspectRepo(plain), /no commits/)
  const bare = fresh()
  git(root, 'init', '-q', '--bare', bare)
  assert.throws(() => inspectRepo(bare), /bare/)
})

test('defaultBase prefers origin/HEAD, then main, master, current', () => {
  const repo = makeRepo()
  git(repo, 'checkout', '-qb', 'other')
  assert.equal(defaultBase(repo), 'main')
  git(repo, 'branch', 'trunk')
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  assert.equal(defaultBase(repo), 'trunk')
  git(repo, 'branch', '-D', 'trunk')
  git(repo, 'branch', '-m', 'main', 'master')
  assert.equal(defaultBase(repo), 'master')
  git(repo, 'branch', '-D', 'master')
  assert.equal(defaultBase(repo), 'other')
})

test('tip returns the full sha and fails on a missing ref', () => {
  const repo = makeRepo()
  assert.equal(tip(repo, 'main'), git(repo, 'rev-parse', 'main'))
  assert.throws(() => tip(repo, 'nope'), WindlassError)
})

test('addWorktree is idempotent, survives a deleted dir and never resets a branch', () => {
  const { repo, wt, base, head } = withWork()
  assert.equal(base, tip(repo, 'main'))
  assert.equal(addWorktree(repo, wt, 'work', 'main'), base)
  assert.equal(tip(trustWorktree(repo, wt), 'HEAD'), head)
  rmSync(wt, { recursive: true })
  assert.equal(addWorktree(repo, wt, 'work', 'main'), base)
  assert.equal(tip(trustWorktree(repo, wt), 'HEAD'), head)
  assert.throws(() => addWorktree(repo, wt, 'another', 'main'), WindlassError)
})

test('addWorktree repairs a worktree whose creation was interrupted', () => {
  const { repo, wt, head } = withWork()
  git(repo, 'worktree', 'lock', '--reason', 'initializing', wt)
  rmSync(join(wt, 'a.txt'))
  addWorktree(repo, wt, 'work', 'main')
  assert.equal(read(wt, 'a.txt'), 'one\n')
  assert.equal(tip(trustWorktree(repo, wt), 'HEAD'), head)
})

test('facts clears both index flags before checking for edits', () => {
  const { repo, wt } = withWork()
  git(wt, 'update-index', '--skip-worktree', 'a.txt')
  git(wt, 'update-index', '--assume-unchanged', 'new.txt')
  write(wt, 'a.txt', 'changed')
  write(wt, 'new.txt', 'changed')
  assert.deepEqual(facts(trustWorktree(repo, wt), 'main').dirty, ['a.txt', 'new.txt'])
  assert.doesNotMatch(git(wt, 'ls-files', '-v'), /^[a-zS]/m)
})

test('facts reports dirty and untracked files, commits ahead and whether base is included', () => {
  const { repo, wt, head } = withWork()
  assert.deepEqual(facts(trustWorktree(repo, wt), 'main'), { branch: 'work', dirty: [], ahead: 1, head, onBase: true })
  write(wt, 'a.txt', 'edited\n')
  write(wt, 'dir ü/untracked file.txt', 'x')
  commit(repo, 'b.txt', 'b\n')
  const f = facts(trustWorktree(repo, wt), 'main')
  assert.deepEqual(f.dirty.sort(), ['a.txt', 'dir ü/untracked file.txt'])
  assert.equal(f.onBase, false)
})

test('facts, rebase and a reusing addWorktree clear an old index.lock, only in the worktree', () => {
  const { repo, wt } = withWork()
  for (const use of [() => facts(trustWorktree(repo, wt), 'main'), () => rebase(trustWorktree(repo, wt), 'main'), () => addWorktree(repo, wt, 'work', 'main')]) {
    staleLock(wt)
    use()
    assert.equal(existsSync(lockPath(wt)), false)
  }
  writeFileSync(lockPath(wt), '')
  facts(trustWorktree(repo, wt), 'main')
  assert.equal(existsSync(lockPath(wt)), true) // too fresh to call stale
  staleLock(repo)
  assert.throws(() => trustWorktree(repo, repo), /no worktree registration/)
  assert.equal(existsSync(lockPath(repo)), true)
})

test('diff shows the changes since the merge-base only', () => {
  const { repo, wt } = withWork()
  commit(repo, 'b.txt', 'b\n')
  assert.match(diff(trustWorktree(repo, wt), 'main'), /\+new/)
  assert.doesNotMatch(diff(trustWorktree(repo, wt), 'main'), /b\.txt/)
  assert.match(diff(trustWorktree(repo, wt), 'main', true), /new\.txt \|/)
})

test('rebase moves work onto the new base', () => {
  const { repo, wt } = withWork()
  commit(repo, 'b.txt', 'b\n')
  const r = rebase(trustWorktree(repo, wt), 'main')
  assert.ok(r.ok)
  assert.equal(r.head, tip(trustWorktree(repo, wt), 'HEAD'))
  assert.equal(facts(trustWorktree(repo, wt), 'main').onBase, true)
})

test('rebase conflict is reported and leaves the worktree as it was', () => {
  const { repo, wt } = withWork()
  const head = commit(wt, 'a.txt', 'mine\n')
  commit(repo, 'a.txt', 'theirs\n')
  assert.deepEqual(rebase(trustWorktree(repo, wt), 'main'), { ok: false, conflicts: ['a.txt'] })
  assert.deepEqual(facts(trustWorktree(repo, wt), 'main'), { branch: 'work', dirty: [], ahead: 2, head, onBase: false })
  assert.equal(read(wt, 'a.txt'), 'mine\n')

  // A rebase abandoned by a crash is cleared away first.
  assert.throws(() => git(wt, 'rebase', 'main'))
  staleLock(wt)
  assert.deepEqual(rebase(trustWorktree(repo, wt), 'main'), { ok: false, conflicts: ['a.txt'] })
  assert.equal(facts(trustWorktree(repo, wt), 'main').branch, 'work')
})

test('rebase throws instead of inventing a conflict when git refuses to start', () => {
  const { repo, wt } = withWork()
  commit(repo, 'b.txt', 'b\n')
  write(wt, 'a.txt', 'uncommitted\n')
  assert.throws(() => rebase(trustWorktree(repo, wt), 'main'), WindlassError)
  assert.equal(read(wt, 'a.txt'), 'uncommitted\n')
})

test('landLocal with base checked out updates the files, and is a no-op the second time', () => {
  const { repo, head } = withWork()
  assert.equal(isLanded(repo, 'main', head), false)
  write(repo, 'a.txt', 'unrelated local edit\n')
  landLocal(repo, 'main', head)
  landLocal(repo, 'main', head)
  assert.equal(tip(repo, 'main'), head)
  assert.equal(read(repo, 'new.txt'), 'new\n')
  assert.equal(read(repo, 'a.txt'), 'unrelated local edit\n')
  assert.equal(isLanded(repo, 'main', head), true)
})

test('landLocal with another branch checked out moves only the base ref', () => {
  const { repo, head } = withWork()
  git(repo, 'checkout', '-qb', 'captain')
  landLocal(repo, 'main', head)
  assert.equal(tip(repo, 'main'), head)
  assert.equal(git(repo, 'branch', '--show-current'), 'captain')
  assert.equal(existsSync(join(repo, 'new.txt')), false)
})

test('landLocal refuses to overwrite the captain\'s uncommitted or ignored files', () => {
  const { repo, wt } = withWork()
  const head = commit(wt, 'a.txt', 'worker\n')
  const before = tip(repo, 'main')
  git(repo, 'config', 'merge.autoStash', 'true')
  write(repo, 'a.txt', 'captain\n')
  assert.throws(() => landLocal(repo, 'main', head), WindlassError)
  assert.equal(read(repo, 'a.txt'), 'captain\n')
  assert.equal(tip(repo, 'main'), before)

  git(repo, 'checkout', '-q', '--', 'a.txt')
  write(repo, '.git/info/exclude', 'new.txt\n')
  write(repo, 'new.txt', 'captain secret\n')
  assert.throws(() => landLocal(repo, 'main', head), WindlassError)
  assert.equal(read(repo, 'new.txt'), 'captain secret\n')
})

test('landLocal refuses when base has moved on', () => {
  const { repo, head } = withWork()
  const moved = commit(repo, 'b.txt', 'b\n')
  assert.throws(() => landLocal(repo, 'main', head), WindlassError)
  assert.equal(tip(repo, 'main'), moved)
})

test('removeWorktree refuses dirty, untracked and unlanded work', () => {
  const { repo, wt, head } = withWork()
  const remove = () => removeWorktree(repo, wt, { base: 'main' })
  assert.throws(remove, WindlassError) // unlanded
  landLocal(repo, 'main', head)
  write(wt, 'a.txt', 'edited\n')
  assert.throws(remove, WindlassError)
  git(wt, 'checkout', '-q', '--', 'a.txt')
  write(wt, 'untracked.txt', 'x')
  assert.throws(remove, WindlassError)
  assert.equal(read(wt, 'untracked.txt'), 'x')
  rmSync(join(wt, 'untracked.txt'))
  remove()
  remove()
  assert.equal(existsSync(wt), false)
  assert.equal(hasBranch(repo, 'work'), false)
})

test('removeWorktree with force discards, and finishes off an already deleted dir', () => {
  const a = withWork()
  write(a.wt, 'untracked.txt', 'x')
  removeWorktree(a.repo, a.wt, { base: 'main', force: true })
  assert.equal(existsSync(a.wt), false)
  assert.equal(hasBranch(a.repo, 'work'), false)

  const b = withWork()
  rmSync(b.wt, { recursive: true })
  removeWorktree(b.repo, b.wt, { base: 'main' })
  assert.equal(hasBranch(b.repo, 'work'), true) // unlanded work is kept
  assert.doesNotMatch(git(b.repo, 'worktree', 'list'), /work tree/)
})

test('removeWorktree refuses the main clone and directories it does not own', () => {
  const { repo } = withWork()
  assert.throws(() => removeWorktree(repo, repo, { base: 'main', force: true }), WindlassError)
  const other = fresh()
  write(other, 'keep.txt', 'x')
  assert.throws(() => removeWorktree(repo, other, { base: 'main', force: true }), WindlassError)
  assert.equal(read(other, 'keep.txt'), 'x')
  assert.equal(read(repo, 'a.txt'), 'one\n')
})

test('removeWorktree removes a junction and leaves its target alone', () => {
  const { repo, wt, head } = withWork()
  landLocal(repo, 'main', head)
  const target = fresh()
  write(target, 'pkg/index.js', 'keep')
  write(repo, '.git/info/exclude', 'node_modules\n')
  symlinkSync(target, join(wt, 'node_modules'), 'junction')
  mkdirSync(join(wt, 'node_modules_nested'))
  removeWorktree(repo, wt, { base: 'main' })
  assert.equal(existsSync(wt), false)
  assert.equal(read(target, 'pkg/index.js'), 'keep')
})

test('removeWorktree leaves everything intact while a process holds the directory', async () => {
  const { repo, wt, head } = withWork()
  landLocal(repo, 'main', head)
  const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: wt, stdio: ['ignore', 'pipe', 'ignore'] })
  const gone = new Promise(done => holder.once('exit', done))
  try {
    await new Promise(done => holder.stdout.once('data', done))
    assert.throws(() => removeWorktree(repo, wt, { base: 'main' }), WindlassError)
    assert.equal(read(wt, 'new.txt'), 'new\n')
    assert.equal(hasBranch(repo, 'work'), true)
  } finally {
    holder.kill()
    await gone
  }
  removeWorktree(repo, wt, { base: 'main' })
  assert.equal(existsSync(wt), false)
})

test('push creates the remote branch, then replaces it after a rewrite', () => {
  const { repo, wt, head } = withWork()
  const remote = fresh()
  git(root, 'init', '-q', '--bare', remote)
  git(repo, 'remote', 'add', 'origin', remote)
  assert.equal(inspectRepo(repo).hasOrigin, true)
  push(trustWorktree(repo, wt), 'work', tip(trustWorktree(repo, wt), 'HEAD'))
  assert.equal(tip(remote, 'work'), head)
  git(wt, 'commit', '-q', '--amend', '-m', 'rewritten')
  push(trustWorktree(repo, wt), 'work', tip(trustWorktree(repo, wt), 'HEAD'))
  assert.equal(tip(remote, 'work'), tip(trustWorktree(repo, wt), 'HEAD'))

  // Someone else's commit on the remote branch is not overwritten.
  const clone = fresh()
  git(root, 'clone', '-q', '-b', 'work', remote, clone)
  configure(clone)
  const theirs = commit(clone, 'theirs.txt', 'x')
  git(clone, 'push', '-q')
  assert.throws(() => push(trustWorktree(repo, wt), 'work', tip(trustWorktree(repo, wt), 'HEAD')), WindlassError)
  assert.equal(tip(remote, 'work'), theirs)
})

test('discardLeftovers restores and deletes without following a junction out of the tree', async () => {
  const { discardLeftovers } = await import('../src/git.ts')
  const repo = fresh()
  const outside = fresh()
  mkdirSync(join(repo, 'kept'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, 'file.txt'), 'precious')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'config', 'user.email', 't@example.invalid')
  git(repo, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(repo, 'kept', 'file.txt'), 'tracked')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'base')

  const dir = fresh()
  addWorktree(repo, dir, 'work', 'main')

  // a junction where a tracked folder was, another that is new, and ordinary leftovers
  rmSync(join(dir, 'kept'), { recursive: true })
  symlinkSync(outside, join(dir, 'kept'), 'junction')
  symlinkSync(outside, join(dir, 'link'), 'junction')
  mkdirSync(join(dir, 'new', 'deep'), { recursive: true })
  writeFileSync(join(dir, 'new', 'deep', 'x'), 'x')
  writeFileSync(join(dir, 'staged'), 'x')
  git(dir, 'add', 'staged')
  writeFileSync(join(dir, 'ignored.txt'), 'stays')

  discardLeftovers(trustWorktree(repo, dir))
  assert.equal(git(dir, 'status', '--porcelain'), '')
  assert.equal(readFileSync(join(dir, 'kept', 'file.txt'), 'utf8'), 'tracked')
  assert.equal(readFileSync(join(outside, 'file.txt'), 'utf8'), 'precious')
  assert.equal(existsSync(join(dir, 'link')), false)
  assert.equal(existsSync(join(dir, 'new')), false)
  assert.equal(existsSync(join(dir, 'ignored.txt')), true)
})

test('fetch refreshes the copy of the base taken from origin', async () => {
  const { fetch } = await import('../src/git.ts')
  const origin = fresh()
  const clone = fresh()
  mkdirSync(origin, { recursive: true })
  git(origin, 'init', '-q', '-b', 'main')
  const commit = (m: string) => git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', m)
  commit('one')
  git(origin, 'clone', '-q', origin, clone)
  commit('two')
  fetch(clone, 'main')
  assert.equal(git(clone, 'rev-parse', 'origin/main'), git(origin, 'rev-parse', 'main'))
  assert.throws(() => fetch(clone, 'nope'), WindlassError)
})

test('a .git file replaced by a directory is never used', () => {
  const { repo, wt, head } = withWork()
  const mark = join(dirname(repo), 'filter.ran')
  rmSync(join(wt, '.git'), { force: true })
  git(wt, 'init', '-q', '-b', 'evil')
  configure(wt)
  git(wt, 'config', 'filter.p.clean', `echo x >> "${mark.replaceAll('\\', '/')}"; cat`)
  writeFileSync(join(wt, '.git', 'info', 'attributes'), '*.txt filter=p\n')
  utimesSync(join(wt, 'new.txt'), new Date(2000, 0, 1), new Date(2000, 0, 1))
  const tree = trustWorktree(repo, wt)
  const found = facts(tree, 'main')
  assert.deepEqual([found.branch, found.head, found.dirty], ['work', head, []])
  assert.match(diff(tree, 'main'), /new\.txt/)
  assert.equal(existsSync(mark), false)
})
