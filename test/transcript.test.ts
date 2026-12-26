import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { agentFor } from '../src/agents.ts'
import { followLog } from '../src/transcript.ts'

function log(t: TestContext, agent: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windlass-log-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'out.jsonl')
  return { file, read: followLog(agentFor(agent, dir), file), write: (...events: unknown[]) => fs.appendFileSync(file, events.map((e) => `${JSON.stringify(e)}\n`).join('')) }
}
const said = (content: unknown[], more = {}) => ({ type: 'assistant', message: { content }, timestamp: '2026-12-25T18:40:58.206Z', ...more })
const got = (id: string, content: unknown, more = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...more }] } })
const call = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input })
const brief = (steps: { kind: string; text: string; who: string | null }[]) => steps.map((s) => [s.kind, s.text, s.who])

test('a Claude log becomes steps, with helpers told apart and listed while they run', (t) => {
  const { read, write } = log(t, 'claude')
  assert.deepEqual(read(true), { steps: [], helpers: [], cut: false })
  write(
    said([{ type: 'thinking', thinking: '' }, { type: 'thinking', thinking: 'A plan.' }, { type: 'text', text: 'Starting.' }]),
    said([call('b', 'Bash', { command: 'cd /c/x/.windlass/wt/join; npm test', description: 'Run the tests' })]),
    got('b', [{ type: 'text', text: 'boom' }, { type: 'image', source: { data: 'x'.repeat(9999) } }], { is_error: true }),
    said([call('h', 'Agent', { description: 'Count files', prompt: 'Run ls' })]),
    { type: 'system', subtype: 'task_started', task_id: 'T', tool_use_id: 'h', description: 'Count files', task_type: 'local_agent', written_at: '2026-12-25T18:40:51.273Z' },
    got('h', 'Async agent launched successfully.'),
    said([call('l', 'Bash', { command: 'ls' })], { parent_tool_use_id: 'h' }),
    said([call('r', 'SubagentHandback', { message: 'One file.' })], { parent_tool_use_id: 'h' }),
  )
  const { steps, helpers } = read(true)
  assert.deepEqual(brief(steps), [
    ['thinks', 'A plan.', null], ['says', 'Starting.', null], ['does', 'Run the tests\n$ npm test', null], ['error', 'boom\n[a picture]', null],
    ['does', 'asked a helper: Count files\nRun ls', null], ['does', '$ ls', 'Count files'], ['says', 'One file.', 'Count files'],
  ])
  assert.equal(steps[0]!.at, Date.parse('2026-12-25T18:40:58.206Z'))
  assert.deepEqual(helpers, [{ name: 'Count files', kind: 'helper', since: Date.parse('2026-12-25T18:40:51.273Z') }])
  assert.equal(read(false).helpers.length, 0, 'nothing runs once the run has ended')
  assert.equal(read(true).steps, steps, 'no new array when nothing is new')
  write({ type: 'system', subtype: 'task_notification', task_id: 'T', status: 'completed' })
  assert.equal(read(true).helpers.length, 0)
})

test('thinking shows while it goes on, and for how long when its text is hidden', (t) => {
  const { read, write } = log(t, 'claude')
  write({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 350 })
  assert.deepEqual(read(true).helpers, [{ name: 'about 350 tokens so far', kind: 'thinking', since: null }])
  write(said([{ type: 'thinking', thinking: '' }], { thinking_duration_ms: 226843 }), said([{ type: 'thinking', thinking: '' }], { thinking_duration_ms: 114 }))
  const { steps, helpers } = read(true)
  assert.deepEqual(brief(steps), [['thinks', 'thought for 3m 47s', null]])
  assert.equal(helpers.length, 0)
})

test('a half-written line waits, and rubbish is skipped', (t) => {
  const { file, read } = log(t, 'claude')
  const line = JSON.stringify(said([{ type: 'text', text: 'héllo 日本' }]))
  const bytes = Buffer.from(`not json\n[1]\nnull\n${line}\n`)
  for (const cut of [30, bytes.length - 12, bytes.length]) {
    fs.writeFileSync(file, bytes.subarray(0, cut))
    assert.equal(read(true).steps.length, cut === bytes.length ? 1 : 0)
  }
  assert.equal(read(true).steps[0]!.text, 'héllo 日本')
})

test('secrets and escape codes never reach the screen, even one inside the other', (t) => {
  process.env.TEST_SCREEN_TOKEN = 'hunter2-hunter2'
  t.after(() => delete process.env.TEST_SCREEN_TOKEN)
  const { read, write } = log(t, 'claude')
  write(said([call('a', 'Agent', { description: 'hunter2-hunter2', prompt: '\x1b]0;evil\x07go' })]),
    said([{ type: 'text', text: 'key hunter2\x1b[31m-hunter2 \u202e end' }], { parent_tool_use_id: 'a' }),
    { type: 'system', subtype: 'task_started', task_id: 'T', description: 'hunter2-hunter2', task_type: 'local_bash' })
  const all = JSON.stringify(read(true))
  assert.doesNotMatch(all, /hunter2|u001b|evil|\u202e/)
  assert.match(all, /hidden TEST_SCREEN_TOKEN/)
})

test('Codex and unknown agents have a transcript too', (t) => {
  const codex = log(t, 'codex')
  codex.write({ type: 'item.started', item: { id: '1', type: 'command_execution', command: 'npm test' } })
  assert.equal(codex.read(true).helpers[0]!.name, 'npm test')
  codex.write({ type: 'item.completed', item: { id: '1', type: 'command_execution', command: 'npm test', aggregated_output: 'bad', exit_code: 1 } },
    { type: 'item.completed', item: { id: '2', type: 'reasoning', text: 'Hm.' } }, { type: 'item.completed', item: { id: '3', type: 'agent_message', text: 'Done.' } })
  const { steps, helpers } = codex.read(true)
  assert.deepEqual(brief(steps), [['does', '$ npm test', null], ['error', 'bad', null], ['thinks', 'Hm.', null], ['says', 'Done.', null]])
  assert.equal(helpers.length, 0)

  const other = log(t, 'opencode')
  other.write({ type: 'text', part: { text: 'Hello.' } })
  assert.deepEqual(brief(other.read(true).steps), [['says', 'Hello.', null]])
})
