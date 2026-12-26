// `windlass feed`, run as a child process the way the Claude Code pane runs it, and the pane's own logic.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { delay, failuresAfter, lines, summary, take, transcript } from '../.claude/skills/windlass-view/hooks/view.ts'
import type { Data, Detail } from '../.claude/skills/windlass-view/hooks/view.ts'
import { agentFor } from '../src/agents.ts'
import { feed as send } from '../src/feed.ts'
import { supervisorAlive } from '../src/supervisor.ts'
import { followLog } from '../src/transcript.ts'
import { latestAction } from '../src/watch.ts'
import type { View } from '../src/watch.ts'
import { eventually, world } from './world.ts'

const claude = agentFor('claude', import.meta.dirname)
const BIN = join(import.meta.dirname, '../bin/windlass.mjs')
const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const ran = (command: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }] } })

/** Starts the real command; `got` holds each parsed line as it arrives. */
function feed(t: TestContext, home: string, args: string[] = []) {
  const env: NodeJS.ProcessEnv = { ...process.env, WINDLASS_HOME: home, FEED_TOKEN: 'feed-secret-value' }
  delete env.WINDLASS_WORKER
  delete env.WINDLASS_NO_SUPERVISOR
  const child = spawn(process.execPath, [BIN, 'feed', ...args], { env })
  const got: any[] = []
  const rest = { text: '' }
  let out = ''
  let err = ''
  let code: number | null | undefined
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    out += d
    got.push(...lines(rest, d).map((l) => JSON.parse(l)))
  })
  child.stderr.on('data', (d) => (err += d))
  child.on('close', (c) => (code = c))
  t.after(() => child.kill())
  return {
    child, got,
    text: () => out,
    of: (type: string) => got.filter((m) => m.type === type),
    async exit() {
      await eventually(() => code !== undefined, 'the feed to exit', 20_000)
      return { code, err }
    },
  }
}

/** A working task with a run whose log the test writes itself. */
function running(w: ReturnType<typeof world>, id: string, events: object[]) {
  w.add(id, {})
  w.store.move(id, 'queued', 'working')
  const logPath = join(w.dir, `${id}.jsonl`)
  writeFileSync(logPath, events.map((e) => `${JSON.stringify(e)}\n`).join(''))
  const run = w.store.startRun({ taskId: id, pid: 999999, pidStart: 1, startedAt: Date.now() - 120_000, logPath })
  return { run, logPath, say: (e: object) => appendFileSync(logPath, `${JSON.stringify(e)}\n`) }
}

describe('windlass feed', { concurrency: 4 }, () => {
  test('once: the state, then the task, changing nothing', async (t) => {
    const w = world(t)
    running(w, 'a', [said('reading \u001b[31mthe\u001b[0m\u0007 router'), ran('echo feed-secret-value')])
    w.add('q', {})
    w.store.move('q', 'queued', 'working')
    w.store.move('q', 'working', 'asking')
    w.store.update('q', { question: 'Which colour, feed-secret-value?' })
    w.store.raise('q', 'question', 'Which colour?')
    const before = JSON.stringify([w.store.tasks(), w.store.openNews(), w.store.liveRuns(), w.store.facts('')])

    const once = feed(t, w.home)
    assert.deepEqual(await once.exit(), { code: 0, err: '' })
    assert.equal(once.got.length, 1)
    const state = once.got[0]
    assert.partialDeepStrictEqual(state, { v: 1, type: 'state', running: false, workers: 1, maxWorkers: 4 })
    assert.deepEqual(state.rows.map((r: any) => [r.id, r.group]), [['q', 'needs'], ['a', 'active']])
    assert.equal(state.rows[1].latest, '$ echo [hidden FEED_TOKEN]')
    assert.deepEqual(state.rows[1].helpers.filter((h: any) => h.kind === 'helper'), [])
    assert.equal(state.logs, undefined)

    const task = feed(t, w.home, ['--task', 'q'])
    await task.exit()
    assert.partialDeepStrictEqual(task.of('steps')[0], { id: 'q', run: null, reset: true, steps: [], words: 'Which colour, [hidden FEED_TOKEN]?', hint: 'Tell your first mate the answer:' })

    const steps = feed(t, w.home, ['--task=a'])
    await steps.exit()
    assert.deepEqual(steps.of('steps')[0].steps.map((s: any) => [s.kind, s.text]), [['says', 'reading the router'], ['does', '$ echo [hidden FEED_TOKEN]']])
    for (const f of [once, task, steps]) assert.doesNotMatch(f.text(), /feed-secret-value|\u001b|\\u001b|\\u0007/)

    assert.equal(JSON.stringify([w.store.tasks(), w.store.openNews(), w.store.liveRuns(), w.store.facts('')]), before)
    assert.equal(w.store.openNews({ unseenOnly: true }).length, 1)
    assert.equal(await supervisorAlive(w.home), false)

    const bad = feed(t, w.home, ['--task', 'z'])
    const { code, err } = await bad.exit()
    assert.equal(code, 1)
    assert.match(err, /^no task "z"/)
    assert.equal(bad.text(), '')
  })

  test('follow: only what is new, and a new run starts over', async (t) => {
    const w = world(t)
    const first = running(w, 'a', [said('one')])
    const f = feed(t, w.home, ['--follow', '--task', 'a'])
    await eventually(() => f.of('steps').length, 'the first steps')
    first.say(said('two'))
    await eventually(() => f.of('steps').length > 1, 'the next step')
    assert.partialDeepStrictEqual(f.of('steps')[1], { run: first.run.id, reset: false })
    assert.deepEqual(f.of('steps')[1].steps.map((s: any) => s.text), ['two'])

    w.store.endRun(first.run.id, 'crashed', Date.now())
    const logPath = join(w.dir, 'again.jsonl')
    writeFileSync(logPath, `${JSON.stringify(said('three'))}\n`)
    const again = w.store.startRun({ taskId: 'a', pid: 999999, pidStart: 1, startedAt: Date.now(), logPath })
    await eventually(() => f.of('steps').some((m) => m.run === again.id), 'the new run')
    const fresh = f.of('steps').find((m) => m.run === again.id)
    assert.equal(fresh.reset, true)
    assert.deepEqual(fresh.steps.map((s: any) => s.text), ['three'])

    w.store.move('a', 'working', 'asking')
    await eventually(() => f.of('state').at(-1).rows[0].group === 'needs', 'the change of state')
  })

  test('follow ends when its reader goes away, even with nothing to say', async (t) => {
    const w = world(t)
    const f = feed(t, w.home, ['--follow'])
    await eventually(() => f.got.length, 'the first line')
    f.child.stdout.destroy()
    await f.exit()
  })

  test('a real worker under the real supervisor shows up in the pane\'s data', async (t) => {
    const w = world(t)
    const data: Data = { board: null, detail: null }
    w.add('a', { events: [said('looking around'), ran('npm test')], sleepMs: 4000, files: { 'a.txt': 'x\n' }, summary: 'added a' })
    await w.tick()
    const f = feed(t, w.home, ['--follow', '--task', 'a'])
    let read = 0
    const catchUp = () => { while (read < f.got.length) assert.ok(take(data, JSON.stringify(f.got[read++]))) }
    await eventually(async () => { await w.tick(); catchUp(); return data.detail?.steps.length === 2 }, 'the worker to speak')
    assert.equal(summary(data.board), '1 working')
    assert.deepEqual(transcript(data.detail!).map((l) => l.text), ['● looking around', '▸ $ npm test'])
    await w.reach('a', 'ready')
    await eventually(() => { catchUp(); return summary(data.board) === '1 needs you' && data.detail?.words === 'added a' }, 'the pane to say it is ready')
  })
})

describe('the pane\'s logic', () => {
  const row = (group: string) => ({ group })
  const step = (text: string, who: string | null = null) => ({ kind: 'says' as const, text, who })

  test('the status says what is open, and nothing when nothing is', () => {
    const of = (...groups: string[]) => summary({ paused: null, rows: groups.map(row) as any })
    assert.equal(of('active', 'active', 'needs', 'done'), '2 working, 1 needs you')
    assert.equal(of('needs', 'needs', 'waiting'), '2 need you, 1 waiting')
    assert.equal(of('done'), undefined)
    assert.equal(summary(null), undefined)
  })

  test('lines are joined across pieces and only the feed is taken in', () => {
    const rest = { text: '' }
    assert.deepEqual(lines(rest, '{"a":'), [])
    assert.deepEqual(lines(rest, '1}\n{"b"'), ['{"a":1}'])
    const data: Data = { board: null, detail: null }
    for (const junk of ['', 'nonsense', '{"v":2,"type":"state"}', '{"v":1,"type":"land"}', 'null']) assert.equal(take(data, junk), false, junk)
    const send = (reset: boolean, ...texts: string[]) => take(data, JSON.stringify({ v: 1, type: 'steps', id: 'a', run: 1, reset, steps: texts.map((x) => step(x)), words: null, hint: null }))
    send(true, 'one')
    send(false, 'two')
    assert.deepEqual(data.detail!.steps.map((s) => s.text), ['one', 'two'])
    send(true, 'three')
    assert.deepEqual(data.detail!.steps.map((s) => s.text), ['three'])
    send(false, ...Array.from({ length: 1005 }, (_, i) => `n${i}`))
    assert.equal(data.detail!.steps.length, 1000)
    assert.equal(data.detail!.dropped, 6)
  })

  test('the transcript names who is speaking and keeps the newest within what can be drawn', () => {
    const detail = (steps: Detail['steps']): Detail => ({ id: 'a', run: 1, steps, dropped: 0, words: null, hint: null })
    assert.deepEqual(transcript(detail([step('hi'), step('yo', 'helper one'), step('done')])).map((l) => l.text),
      ['● hi', 'helper: helper one', '● yo', 'the worker again', '● done'])
    const long = transcript(detail(Array.from({ length: 10 }, (_, i) => step(`${i}`.repeat(20_000)))))
    assert.ok(long.reduce((n, l) => n + l.text.length, 0) < 61_000)
    assert.match(long[0]!.text, /^Earlier steps are not shown here\./)
    assert.ok(long.at(-1)!.text.startsWith('● 999'))
  })

  test('the note on missing steps appears only when some are, whoever left them out', async (t) => {
    const w = world(t)
    const shown = async (count: number, maxBytes?: number) => {
      const logPath = join(w.dir, `${count}-${maxBytes}.jsonl`)
      writeFileSync(logPath, Array.from({ length: count }, (_, i) => `${JSON.stringify(said(`s${i}`))}\n`).join(''))
      const log = followLog(claude, logPath, maxBytes)(false)
      const data: Data = { board: null, detail: null }
      const view = { rows: [], logs: new Map([['a', { ...log, helpers: [] }]]), selected: 'a', hint: null, words: null } as unknown as View
      await send(async () => view, 'a', false, { on: () => {}, write: (line: string) => take(data, line) } as any)
      const noted = transcript(data.detail!).filter((l) => l.text.startsWith('Earlier steps are not shown here.'))
      return [data.detail!.steps.length, noted.length]
    }
    assert.deepEqual(await shown(1000), [1000, 0])
    assert.deepEqual(await shown(1001), [1000, 1])
    assert.deepEqual(await shown(2002), [1000, 1])
    // the size limit leaves so few that the pane itself drops none
    const [kept, noted] = await shown(100, 1000)
    assert.ok(kept! > 0 && kept! < 100)
    assert.equal(noted, 1)
    // and the feed says so for its own limit on steps, not only the pane
    const logPath = join(w.dir, 'many.jsonl')
    writeFileSync(logPath, Array.from({ length: 2001 }, () => `${JSON.stringify(said('s'))}\n`).join(''))
    assert.equal(followLog(claude, logPath)(false).cut, true)
    writeFileSync(logPath, Array.from({ length: 2000 }, () => `${JSON.stringify(said('s'))}\n`).join(''))
    assert.equal(followLog(claude, logPath)(false).cut, false)
  })

  test('retries wait longer each time, up to a minute', () => {
    assert.deepEqual([0, 1, 2, 9].map(delay), [1000, 2000, 4000, 60_000])
  })

  test('a feed that prints and dies is not restarted every second for ever', () => {
    const waits = (...ups: number[]) => {
      let failures = 0
      return ups.map((up) => delay((failures = failuresAfter(failures, up) + 1) - 1))
    }
    assert.deepEqual(waits(200, 200, 200, 29_999), [1000, 2000, 4000, 8000])
    assert.deepEqual(waits(200, 200, 30_000, 200), [1000, 2000, 1000, 2000])
  })

  test('the latest action is what the worker said or did, not what came back', () => {
    const of = (...kinds: [any, string][]) => latestAction(kinds.map(([kind, text]) => ({ kind, text, at: null, who: null })))
    assert.equal(of(['says', 'looking'], ['does', '$ npm\n  run lint'], ['error', 'lint failed'], ['thinks', 'hm']), '$ npm run lint')
    assert.equal(of(['output', 'ok']), null)
  })
})
