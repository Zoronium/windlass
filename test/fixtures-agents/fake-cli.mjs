// A stand-in agent CLI: echoes what it was given, then streams its result in two chunks.
import { readFileSync } from 'node:fs'

const [promptFile, model = 'none'] = process.argv.slice(2)
const emit = (event) => console.log(JSON.stringify(event))
emit({ type: 'start', session: { sessionID: 'fake-session-1234' } })
emit({ type: 'input', role: 'user', text: readFileSync(0, 'utf8') })
console.log(readFileSync(promptFile, 'utf8'))
const reply = '```json\n' + JSON.stringify({ status: 'done', summary: `ran with ${model}`, question: null, report: null }) + '\n```'
emit({ type: 'delta', text: reply.slice(0, 20) })
emit({ type: 'delta', text: reply.slice(20) })
