// Stand-in for `gh pr` in tests, over a bare repository. FAKE_GH names its JSON state file.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const file = process.env.FAKE_GH!
const state = JSON.parse(readFileSync(file, 'utf8')) as {
  remote: string; checks?: object[]; calls: string[]
  pr?: { url: string; head: string; base: string; title: string; body: string; state: string; headRefOid?: string }
}
const argv = process.argv.slice(2)
const flag = (name: string) => argv[argv.indexOf(name) + 1]!
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=gh', '-c', 'user.email=gh@example.invalid', '--git-dir', state.remote, ...args], { encoding: 'utf8' }).trim()
state.calls.push(argv[1]!)
const pr = state.pr

if (argv[1] === 'list') console.log(JSON.stringify(pr?.state === 'OPEN' ? [{ url: pr.url }] : []))
else if (argv[1] === 'create') {
  const body = readFileSync(flag('--body-file'), 'utf8')
  state.pr = { url: 'https://example.invalid/pr/1', head: flag('--head'), base: flag('--base'), title: flag('--title'), body, state: 'OPEN' }
  console.log(state.pr.url)
} else if (argv[1] === 'view') {
  const headRefOid = pr!.headRefOid ?? git('rev-parse', pr!.head)
  console.log(JSON.stringify({ state: pr!.state, headRefOid, mergeable: 'MERGEABLE', statusCheckRollup: state.checks ?? [] }))
} else if (argv[1] === 'merge') {
  const head = git('rev-parse', pr!.head)
  if (flag('--match-head-commit') !== head) throw new Error('head moved')
  // a squash: the new commit has head's tree but not head as a parent
  const squash = git('commit-tree', `${head}^{tree}`, '-p', git('rev-parse', pr!.base), '-m', pr!.title)
  git('update-ref', `refs/heads/${pr!.base}`, squash)
  Object.assign(pr!, { state: 'MERGED', headRefOid: head })
}
writeFileSync(file, JSON.stringify(state))
