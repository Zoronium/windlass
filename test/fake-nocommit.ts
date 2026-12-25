// Stand-in for an agent that edits files and never touches git. Behaviour comes from `FAKE: {json}` in the brief.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

interface Options { files?: Record<string, string>; summary?: string; fix?: Record<string, string>; remove?: string[] }

const prompt = readFileSync(process.argv[2]!, 'utf8')
const options: Options = JSON.parse(/^FAKE:\s*(\{.*\})\s*$/m.exec(prompt)![1]!)
const write = (files: Record<string, string> = {}) => {
  for (const [name, content] of Object.entries(files)) writeFileSync(name, content)
}

// keep both sides
const resolve = (name: string) => writeFileSync(name, readFileSync(name, 'utf8').replace(/^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>).*\n/gm, ''))
const marked = (name: string) => existsSync(name) && /^<<<<<<< /m.test(readFileSync(name, 'utf8'))

const conflicted = /These files are in conflict:\n\n((?:- .*\n)+)/.exec(prompt)?.[1]
if (conflicted) {
  for (const name of conflicted.trim().split('\n').map((l) => l.slice(2))) if (marked(name)) resolve(name)
} else if (prompt.includes('did not pass verification')) {
  write(options.fix)
  for (const name of options.remove ?? []) rmSync(name, { force: true })
} else {
  // a session started over finds its own earlier work, markers and all
  for (const [name, content] of Object.entries(options.files ?? {})) {
    if (marked(name)) resolve(name)
    else write({ [name]: content })
  }
}

console.log(JSON.stringify({ status: 'done', summary: options.summary ?? 'fake done', question: null, report: null }))
