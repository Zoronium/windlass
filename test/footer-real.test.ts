// The footer as Codex runs it: a short environment, a busy machine, a supervisor that does not answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { footerReader, renderFooter } from '../src/footer.ts'
import { supervisorAlive } from '../src/supervisor.ts'
import type { View } from '../src/watch.ts'
import { eventually, world } from './world.ts'

const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://windlass/footer' } }) + '\n'
const bin = resolve('bin/windlass.mjs')

test('no worker text reaches a footer that does not know the worker\'s secrets', async (t) => {
  const w = world(t)
  w.knownUsage()
  const secret = 'sk-only-the-worker-has-this-0451'
  const said = (content: object) => ({ type: 'assistant', message: { content: [content] } })
  const events = [
    { type: 'system', subtype: 'task_started', task_id: 'h', task_type: 'local_agent', description: `helper ${secret}` },
    said({ type: 'text', text: `the key is ${secret}` }),
    said({ type: 'tool_use', id: 't', name: 'Bash', input: { command: `echo ${secret}` } }),
  ]
  w.add('runs', { events, sleepMs: 60_000 })
  w.add('talks', { events: [events[1]], sleepMs: 60_000 })
  const supervisor = spawn(process.execPath, [bin, 'run'], { env: { ...w.env, FAKE_API_KEY: secret, WINDLASS_HOME: w.home }, stdio: 'ignore', windowsHide: true })
  // what Codex passes on to an MCP server: enough to run, nothing of the captain's
  const short = Object.fromEntries(['SystemRoot', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])))
  const read = () => spawnSync(process.execPath, [bin, 'footer'], { input: request, encoding: 'utf8', env: { ...short, WINDLASS_HOME: w.home }, timeout: 10_000 }).stdout
  try {
    let out = ''
    await eventually(() => /Title runs/.test(out = read()) && /running a command|echo/.test(out) && /Title talks/.test(out), 'both workers on the footer', 60_000)
    assert.ok(!out.includes(secret), out)
    const lines: string[] = JSON.parse(JSON.parse(out).result.contents[0].text).children.map((c: any) => c.children[0])
    assert.match(lines.find((l) => l.includes('Title runs'))!, /^working \S+ · Title runs · running a command$/)
    assert.match(lines.find((l) => l.includes('Title talks'))!, /^working \S+ · Title talks$/)
  } finally {
    supervisor.kill()
  }
})

test('each kind of action has its own fixed phrase, and the state comes first', () => {
  const phrase = (text: string) => {
    const rows = [{ id: 'a', group: 'active' as const, title: 'T', note: 'working 1m', project: '', model: '' }]
    const view = { running: true, paused: null, rows, logs: new Map([['a', { steps: [{ kind: 'does' as const, text, at: null, who: null }], helpers: [] }]]) } as unknown as View
    return renderFooter(view).children[1]!.children[0]
  }
  for (const [text, want] of [['$ ls', 'running a command'], ['List files\n$ ls', 'running a command'], ['edited a.ts\n- x', 'editing files'],
    ['wrote a.ts\n$ x', 'editing files'], ['read a.ts', 'reading files'], ['searched for x', 'searching'], ['asked a helper: x', 'asking a helper'],
    ['reported done: x', 'reporting'], ['used mcp {}', 'using a tool'], ['something new', 'using a tool']]) {
    assert.equal(phrase(text!), `working 1m · T · ${want}`)
  }
})

const answering = (delays: (number | null)[]) => () => new Worker(`
  const { parentPort } = require('node:worker_threads'); const delays = ${JSON.stringify(delays)}
  parentPort.on('message', () => { const ms = delays.shift(); if (ms !== null && ms !== undefined) setTimeout(() => parentPort.postMessage({ view: { n: ms } }), ms) })
`, { eval: true })

test('a slow first read is waited for, and a failure keeps the last good view for a while', async () => {
  const slow = footerReader(answering([2000]))
  // each new worker answers nothing after the first, so every later read fails
  let made = 0
  const flaky = footerReader(() => answering(made++ ? [] : [1])(), 1500, 1000)
  try {
    assert.deepEqual(await slow.read(), { n: 2000 })
    const good = await flaky.read()
    assert.deepEqual(await flaky.read(), { ...good, stale: true })
    await new Promise((done) => setTimeout(done, 1100))
    await assert.rejects(flaky.read())
  } finally {
    slow.close()
    flaky.close()
  }
})

test('a held view says it is not updating and drops what workers were doing, until a read is good again', async () => {
  const view = `{ running: true, paused: null, rows: [
    ...Array.from({ length: 1 }, (_, i) => ({ id: 'n' + i, group: 'needs', title: 'T', note: 'ready to land' })),
    { id: 'a', group: 'active', title: 'T', note: 'working 13m' }],
    logs: new Map([['a', { helpers: [], steps: [{ kind: 'does', text: '$ npm test' }] }]]) }`
  // the first thread answers once and then never; the one that replaces it answers
  let made = 0
  const source = footerReader(() => new Worker(`
    const { parentPort } = require('node:worker_threads'); let asked = 0
    parentPort.on('message', () => { if (${made++} || !asked++) parentPort.postMessage({ view: ${view} }) })
  `, { eval: true }), 1500)
  const shown = async () => renderFooter(await source.read()).children.map((c) => c.children[0]!)
  try {
    const good = await shown()
    assert.doesNotMatch(good.join('\n'), /not updating/)
    assert.match(good.join('\n'), /running a command/)
    const held = await shown()
    assert.match(held[0]!.slice(0, 42), /^1 needs you · not updating/)
    // and with a two-figure count
    assert.match(renderFooter({ stale: true, running: false, moving: true, paused: null, logs: new Map(), rows: Array.from({ length: 12 }, (_, i) => ({ id: `${i}`, group: 'needs', title: 'T', note: 'failed' })) } as unknown as View).children[0]!.children[0]!.slice(0, 42), /^12 need you · not updating · not running/)
    assert.doesNotMatch(held.join('\n'), /running a command/)
    assert.deepEqual(await shown(), good)
  } finally {
    source.close()
  }
})

test('a supervisor too busy to answer still counts as running, without the wait', async (t) => {
  const w = world(t)
  const name = `\\\\.\\pipe\\windlass-${createHash('sha256').update(resolve(w.home).toLowerCase()).digest('hex').slice(0, 24)}`
  const server = spawn(process.execPath, ['-e', `require('net').createServer((s) => s.destroy()).listen(${JSON.stringify(name)}, () => {
    console.log('up'); setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000), 100) })`], { stdio: ['ignore', 'pipe', 'ignore'] })
  const others: net.Socket[] = []
  try {
    await new Promise((done) => server.stdout.once('data', done))
    await new Promise((done) => setTimeout(done, 500))
    // other viewers take the connections Windows has ready, so the next one has to queue
    for (let i = 0; i < 4; i++) others.push(net.connect(name).on('error', () => {}))
    await new Promise((done) => setTimeout(done, 200))
    const start = Date.now()
    assert.equal(await supervisorAlive(w.home), true)
    assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`)
  } finally {
    for (const socket of others) socket.destroy()
    server.kill()
  }
})
