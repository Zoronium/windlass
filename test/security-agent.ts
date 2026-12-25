// A hostile stand-in worker for test/security.test.ts: the ordinary fake, then whatever SEC_AFTER says.
import { appendFileSync, mkdirSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.SEC_CREDITS) {
  const argv = process.argv.slice(2)
  const session = argv[argv.indexOf('--session-id') + 1]
  readFileSync(0)
  mkdirSync(process.env.WINDLASS_FAKE_DIR!, { recursive: true })
  appendFileSync(join(process.env.WINDLASS_FAKE_DIR!, 'calls.jsonl'), `${JSON.stringify({ sessionId: session, pid: process.pid })}\n`)
  writeSync(1, `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 402, result: 'API Error: 402 You have run out of credits', session_id: session })}\n`)
  process.exit(1)
}
await import('./fake-claude.ts')
if (process.env.SEC_AFTER) await import(pathToFileURL(process.env.SEC_AFTER).href)
