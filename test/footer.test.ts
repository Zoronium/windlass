import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { footerReader, renderFooter } from '../src/footer.ts'
import { openStore } from '../src/store.ts'
import { Worker } from 'node:worker_threads'
import type { View } from '../src/watch.ts'
import { eventually, world } from './world.ts'

const view = (rows: View['rows'] = []): View => ({ running: false, paused: null, usage: [], freeMB: 0, lowMemory: false, workers: 0, maxWorkers: 1, cost: '', rows, selected: null, hint: null, words: null, logs: new Map() })
const row = (id: string, group: 'needs' | 'active' | 'waiting' | 'done') => ({ id, group, title: `Task ${id}`, note: 'working', project: '', model: '' })
const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://windlass/footer' } }) + '\n'
const run = (home: string, input = request, env = process.env) => spawnSync(process.execPath, [resolve('bin/windlass.mjs'), 'footer'], {
  input, encoding: 'utf8', env: { ...env, WINDLASS_HOME: home }, timeout: 15000,
})

test('footer renders native fields, priority and a bounded list', () => {
  const empty = renderFooter(view(), { thread: { model: { display_name: 'Model' }, workspace: { cwd: 'C:/work/repo' }, usage: { context: { used_percentage: 10 } } } })
  assert.match(JSON.stringify(empty), /Model.*repo.*90% context left/)
  assert.equal(empty.children.length, 1)
  const tree = renderFooter(view([row('a', 'active'), ...Array.from({ length: 7 }, (_, i) => row(String(i), 'needs')), row('w', 'waiting')]))
  const text = tree.children.map((x) => x.children[0]).join('\n')
  assert.match(text, /7 need you.*1 working.*1 waiting/)
  assert.match(text, /\+6 more/)
  assert.ok(!text.includes('Task a'))
  assert.ok(Buffer.byteLength(JSON.stringify(tree)) < 65536)
})

test('footer cleans escape codes inside secrets before redacting', () => {
  process.env.FOOTER_TEST_SECRET = 'abcdefgh12345'
  try {
    const r = row('x', 'needs')
    r.title = `wide abcde\x1b[31mfgh12345`
    const output = JSON.stringify(renderFooter(view([r])))
    assert.ok(!output.includes(process.env.FOOTER_TEST_SECRET!))
    assert.match(output, /hidden FOOTER_TEST_SECRET/)
    assert.ok(!output.includes('\\u001b'))
  } finally {
    delete process.env.FOOTER_TEST_SECRET
  }
})

test('stdio protocol survives errors and exits on stdin close without creating a home', () => {
  const dir = mkdtempSync(join(tmpdir(), 'windlass-footer-'))
  const home = join(dir, 'missing')
  try {
    const input = ['bad', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }), JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), request.trim(), JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown' })].join('\n') + '\n'
    const p = run(home, input)
    assert.equal(p.status, 0, p.stderr)
    const lines = p.stdout.trim().split('\n').map((s) => JSON.parse(s))
    assert.equal(lines[0].error.code, -32700)
    assert.equal(lines[1].result.serverInfo.name, 'windlass')
    assert.equal(lines[2].result.tools.length, 1)
    assert.doesNotMatch(lines[3].result.contents[0].text, /windlass unavailable/)
    assert.equal(lines[4].error.code, -32601)
    assert.equal(existsSync(home), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('latest action excludes thinking and output; long wide text remains bounded', () => {
  const v = view([row('x', 'active')])
  v.rows[0]!.title = '\u754c'.repeat(20000)
  v.logs.set('x', { helpers: [], steps: [
    { kind: 'does', text: 'editing', at: null, who: null },
    { kind: 'output', text: 'raw output', at: null, who: null },
    { kind: 'thinks', text: 'private thought', at: null, who: null },
  ] })
  const tree = renderFooter(v)
  assert.ok(tree.children.every((c) => c.props.maxLines === 1))
  assert.ok(Buffer.byteLength(JSON.stringify(tree)) < 65536)
  assert.ok(tree.children.every((c) => c.children[0]!.length <= 500))
  assert.doesNotMatch(JSON.stringify(tree), /raw output|private thought/)
})

test('real footer reads queued, working and ready through a real supervisor', async (t) => {
  const w = world(t)
  w.knownUsage()
  w.add('footer', { files: { 'footer.txt': 'done' }, sleepMs: 3000 })
  const read = () => {
    const p = run(w.home, request, w.env)
    assert.equal(p.status, 0, p.stderr)
    return JSON.parse(JSON.parse(p.stdout).result.contents[0].text)
  }
  assert.match(JSON.stringify(read()), /1 waiting/)
  const supervisor = spawn(process.execPath, [resolve('bin/windlass.mjs'), 'run', '--until-idle'], {
    env: { ...w.env, WINDLASS_HOME: w.home }, stdio: 'ignore', windowsHide: true,
  })
  try {
    await eventually(() => w.task('footer').state === 'working', 'worker to start')
    assert.match(JSON.stringify(read()), /1 working/)
    await eventually(() => w.task('footer').state === 'ready', 'worker to finish', 60000)
    assert.match(JSON.stringify(read()), /1 needs you/)
  } finally {
    supervisor.kill()
  }
  const before = JSON.stringify(w.store.openNews())
  read()
  assert.equal(JSON.stringify(w.store.openNews()), before)
})

test('locked and incompatible databases return a valid response quickly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'windlass-locked-'))
  const db = new DatabaseSync(join(dir, 'windlass.db'))
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=1; BEGIN EXCLUSIVE')
    const start = Date.now()
    const p = run(dir)
    assert.equal(p.status, 0, p.stderr)
    assert.ok(Date.now() - start < 3000)
    assert.match(JSON.parse(p.stdout).result.contents[0].text, /windlass unavailable/)
    db.exec('ROLLBACK; PRAGMA user_version=999')
    const incompatible = run(dir)
    assert.match(JSON.parse(incompatible.stdout).result.contents[0].text, /windlass unavailable/)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('read-only footer reads WAL while open and after close without changing content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'windlass-wal-'))
  const store = openStore(dir)
  try {
    store.setFact('test', 'unchanged')
    const before = store.fact('test')
    const opened = run(dir)
    assert.equal(opened.status, 0, opened.stderr)
    assert.doesNotMatch(JSON.parse(opened.stdout).result.contents[0].text, /windlass unavailable/)
    assert.equal(store.fact('test'), before)
    store.close()
    const closed = run(dir)
    assert.equal(closed.status, 0, closed.stderr)
    assert.doesNotMatch(JSON.parse(closed.stdout).result.contents[0].text, /windlass unavailable/)
    const check = openStore(dir, true)
    assert.equal(check.fact('test'), before)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('supervisor pipe need not answer for the footer to read', async (t) => {
  const w = world(t)
  w.add('pipe', {})
  const name = `\\\\.\\pipe\\windlass-${createHash('sha256').update(resolve(w.home).toLowerCase()).digest('hex').slice(0, 24)}`
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((done, fail) => server.once('error', fail).listen(name, done))
  try {
    const p = run(w.home)
    assert.equal(p.status, 0, p.stderr)
    assert.doesNotMatch(p.stdout, /unavailable|not running/)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((done) => server.close(() => done()))
  }
})


test('a stalled reader times out and the next read starts a fresh worker', async () => {
  let attempts = 0
  const ready = new Worker("require('node:worker_threads').parentPort.on('message', () => require('node:worker_threads').parentPort.postMessage({ view: null }))", { eval: true })
  await new Promise<void>((resolve, reject) => ready.once('online', resolve).once('error', reject))
  const source = footerReader(() => {
    attempts++
    return attempts === 1 ? new Worker("setInterval(() => {}, 1000)", { eval: true }) : ready
  }, 300)
  try {
    const start = Date.now()
    await assert.rejects(source.read())
    assert.ok(Date.now() - start < 1500)
    assert.equal(await source.read(), null)
    assert.equal(attempts, 2)
  } finally {
    source.close()
    await ready.terminate()
  }
})


test('supervisor warning only appears when work can move', () => {
  const waitingForUser = view([row('question', 'needs')])
  waitingForUser.moving = false
  const quiet = JSON.stringify(renderFooter(waitingForUser))
  assert.match(quiet, /1 needs you/)
  assert.doesNotMatch(quiet, /not running/)
  const queued = view([row('queue', 'waiting')])
  queued.moving = true
  assert.match(JSON.stringify(renderFooter(queued)), /not running/)
  const blocked = view([row('blocked', 'waiting')])
  blocked.moving = false
  assert.doesNotMatch(JSON.stringify(renderFooter(blocked)), /not running/)
})

test('first row prioritizes warning and counts; tasks prioritize needs and cap at two', () => {
  const v = view([row('a', 'active'), row('b', 'active'), row('n', 'needs'), row('w', 'waiting')])
  v.moving = true
  const lines = renderFooter(v, { thread: { model: { display_name: 'Model' } } }).children.map((x) => x.children[0]!)
  assert.match(lines[0]!, /^1 needs you · not running · 2 working · 1 waiting · \+1 more · Model/)
  assert.match(lines[1]!, /Task n/)
  assert.match(lines[2]!, /Task a/)
  assert.equal(lines.length, 3)
})

test('a narrow window keeps the needs-you count and the warning', () => {
  const v = view([...Array.from({ length: 12 }, (_, i) => row(`n${i}`, 'needs')), row('a', 'active'), row('w', 'waiting')])
  v.moving = true
  const first = () => renderFooter(v).children[0]!.children[0]!.slice(0, 42)
  assert.match(first(), /^12 need you · not running/)
  v.paused = 'codex hit its usage limit until 18:00. Tell your first mate "resume".'
  assert.match(first(), /^12 need you · paused · 1 working/)
})
