import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { fit, render, watch, width } from '../src/watch.ts'
import type { Row, View } from '../src/watch.ts'

const row = (id: string, group: Row['group'], note = 'x', title = `Title of ${id}`): Row => ({ id, title, project: 'app', model: 'claude:sonnet', group, note })
const view = (rows: Row[], more: Partial<View> = {}): View => ({
  running: true, paused: null, freeMB: 2900, lowMemory: false, workers: 1, maxWorkers: 4, cost: '$0.35',
  usage: [{ name: 'claude 5 hours', used: 0.24, resets: '00:45', stop: 0.7 }, { name: 'claude 7 days', used: 0.95, resets: null, stop: 0.9 }],
  rows, selected: rows[0]?.id ?? null, hint: null, activity: ['read a file', 'ran the tests'], ...more,
})
const many = [row('r', 'needs', 'ready to land'), row('w', 'active', 'working 4m', '日本語のとても長い題名 🚀 '.repeat(9)),
  ...Array.from({ length: 30 }, (_, i) => row(`q${i}`, 'waiting', 'for a free worker (limit 4)'.repeat(3))), row('d', 'done', 'landed 23:15')]

test('the live screen never overflows the window', () => {
  for (const columns of [20, 40, 80, 120, 200]) for (const height of [5, 10, 16, 24, 50]) for (const selected of ['r', 'w', 'q15', 'd']) {
    const lines = render(view(many, { selected, hint: 'Do this.'.repeat(20), paused: 'Paused. '.repeat(30), activity: ['word '.repeat(80)] }), columns, height)
    assert.ok(lines.length <= height, `${lines.length} lines in ${height}`)
    for (const l of lines) assert.ok(width(stripVTControlCharacters(l)) <= Math.max(21, columns), `${columns}: ${l}`)
  }
})

test('the live screen shows the groups, limits, chosen task and what to do', () => {
  const out = render(view(many, { selected: 'r', hint: 'Say "land it".' }), 100, 60, new Date(), false).join('\n')
  assert.doesNotMatch(out, /\x1b/)
  for (const want of [/NEEDS YOU/, /WORKING/, /WAITING/, /FINISHED/, /› ! Title of r .*ready to land/, /24%  resets 00:45/, /95%  no new work starts/, /Say "land it"\./, /│ ran the tests/]) assert.match(out, want)
  assert.match(render(view([]), 80, 24, new Date(), false).join('\n'), /No work yet/)
})

test('a short window keeps the chosen task in view', () => {
  for (const id of ['r', 'q0', 'q15', 'q29', 'd']) assert.match(render(view(many, { selected: id }), 80, 16, new Date(), false).join('\n'), new RegExp(`› . Title of ${id} `), id)
})

test('a cut list never ends on a bare heading', () => {
  for (let height = 9; height < 60; height++) {
    const lines = render(view(many, { selected: 'r' }), 80, height, new Date(), false)
    lines.forEach((l, i) => { if (/^ (NEEDS YOU|WORKING|WAITING|FINISHED) ─/.test(l)) assert.match(lines[i + 1] ?? '', /^ [› ] \S /, `height ${height}`) })
  }
})

test('arrows choose a task, q closes, and the terminal is put back', { timeout: 10_000 }, async () => {
  const raw: boolean[] = []
  const stdin: any = Object.assign(new PassThrough(), { setRawMode(on: boolean) { raw.push(on); return stdin } })
  const stdout: any = Object.assign(new PassThrough(), { columns: 80, rows: 40 })
  let out = ''
  stdout.on('data', (d: Buffer) => (out += d))
  const asked: (string | null)[] = []
  const done = watch(async (chosen) => { asked.push(chosen); return view(many, { selected: chosen ?? 'r' }) }, { stdin, stdout })
  await sleep(50)
  for (const key of ['\x1b[A', '\x1b[B', '\x1b[B', '\x1b[A']) { stdin.write(key); await sleep(20) }
  await sleep(400)
  assert.equal(asked.at(-1), 'w')
  assert.match(stripVTControlCharacters(out), /› . 日本語/)
  stdin.write('q')
  await done
  assert.deepEqual(raw, [true, false])
  assert.ok(out.startsWith('\x1b[?1049h') && out.endsWith('\x1b[?1049l'))
})

test('fit counts wide characters', () => {
  assert.equal(fit('hello', 5), 'hello')
  assert.equal(fit('hello!', 5), 'hell…')
  assert.ok(width(fit('日本語日本語', 6)) <= 6)
})
