import { executable } from './safety.ts'
// Pull requests, through the gh CLI.
import { execFile } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { WindlassError } from './types.ts'

interface Where { cwd: string; env: NodeJS.ProcessEnv }

export type Landing =
  | { state: 'merged' }
  /** unchecked = no check has been reported at all; the caller decides how long to give CI. */
  | { state: 'pending'; unchecked?: boolean }
  | { state: 'refused'; reason: string }

function gh(o: Where, args: string[]): Promise<string> {
  const command = o.env.WINDLASS_GH || executable('gh', o.env)
  const script = /\.(ts|mjs|js)$/i.test(command)
  return new Promise((done, fail) => {
    execFile(script ? process.execPath : command, script ? [command, ...args] : args,
      { cwd: o.cwd, env: { ...o.env, GH_PROMPT_DISABLED: '1', NoDefaultCurrentDirectoryInExePath: '1' }, encoding: 'utf8', timeout: 60_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) fail(new WindlassError(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr.trim() || error.message}`))
        else done(stdout.trim())
      })
  })
}

/** The open PR from `branch` into `base`, created if there is none. */
export async function ensurePr(o: Where & { branch: string; base: string; title: string; body: string; bodyFile: string }): Promise<string> {
  const open = JSON.parse(await gh(o, ['pr', 'list', '--head', o.branch, '--base', o.base, '--state', 'open', '--json', 'url']) || '[]')
  if (open[0]) return open[0].url
  writeFileSync(o.bodyFile, o.body)
  try {
    const out = await gh(o, ['pr', 'create', '--head', o.branch, '--base', o.base, '--title', o.title, '--body-file', o.bodyFile])
    const url = out.match(/https?:\/\/\S+/g)?.at(-1)
    if (!url) throw new WindlassError(`gh pr create gave no URL: ${out}`)
    return url
  } finally {
    rmSync(o.bodyFile, { force: true })
  }
}

// statusCheckRollup mixes check runs (status, conclusion) and commit statuses (state).
const failed = (c: any) => ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'].includes(c.conclusion || c.state)
const waiting = (c: any) => (c.status ? c.status !== 'COMPLETED' : c.state === 'PENDING' || c.state === 'EXPECTED')

const view = async (o: Where & { url: string }) =>
  JSON.parse(await gh(o, ['pr', 'view', o.url, '--json', 'state,headRefOid,mergeable,statusCheckRollup']))

/** Squash-merges the PR if it still ends at `headSha` and nothing is red or running. */
export async function landPr(
  o: Where & { url: string; headSha: string; allowUnchecked: boolean; stillWanted?: () => boolean },
): Promise<Landing> {
  const pr = await view(o)
  const moved = pr.headRefOid !== o.headSha
  const refused = (reason: string): Landing => ({ state: 'refused', reason })
  if (pr.state === 'MERGED') return moved ? refused('the pull request was merged at a different commit than the one verified.') : { state: 'merged' }
  if (pr.state !== 'OPEN') return refused('the pull request was closed.')
  if (moved) return refused('the pull request has commits that were not verified.')
  if (pr.mergeable === 'CONFLICTING') return refused('the pull request conflicts with its base branch.')
  const checks: any[] = pr.statusCheckRollup ?? []
  const red = checks.filter(failed)
  if (red.length) return refused(`checks failed: ${red.map((c) => c.name || c.context).join(', ')}.`)
  if (pr.mergeable === 'UNKNOWN' || checks.some(waiting)) return { state: 'pending' }
  if (!checks.length && !o.allowUnchecked) return { state: 'pending', unchecked: true }
  if (o.stillWanted?.() === false) return { state: 'pending' }
  await gh(o, ['pr', 'merge', o.url, '--squash', '--match-head-commit', o.headSha])
  // A merge queue accepts the request without having merged yet.
  return (await view(o)).state === 'MERGED' ? { state: 'merged' } : { state: 'pending' }
}
