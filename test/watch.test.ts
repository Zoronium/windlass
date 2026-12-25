import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { fit, fitsBoxes, render, renderBoxes, renderTranscript, watch, width, wrap } from '../src/watch.ts'
import type { Step } from '../src/types.ts'
import type { Log, Row, View } from '../src/watch.ts'

const row = (id: string, group: Row['group'], note = 'x', title = `Title of ${id}`): Row => ({ id, title, project: 'app', model: 'claude:sonnet', group, note })
const step = (kind: Step['kind'], text: string, who: string | null = null): Step => ({ kind, text, at: null, who })
const view = (rows: Row[], { steps = [step('does', '$ npm test'), step('output', 'ran the tests')], helpers = [], ...more }: Partial<View & Log> = {}): View => ({
  running: true, paused: null, freeMB: 2900, lowMemory: false, workers: 1, maxWorkers: 4, cost: '$0.35',
  usage: [{ name: 'claude 5 hours', used: 0.24, resets: '00:45', stop: 0.7 }, { name: 'claude 7 days', used: 0.95, resets: null, stop: 0.9 }],
  rows, selected: rows[0]?.id ?? null, hint: null, words: null,
  logs: new Map([[more.selected ?? rows[0]?.id ?? '', { steps, helpers }]]), ...more,
})
const many = [row('r', 'needs', 'ready to land'), row('w', 'active', 'working 4m', '日本語のとても長い題名 🚀 '.repeat(9)),
  ...Array.from({ length: 30 }, (_, i) => row(`q${i}`, 'waiting', 'for a free worker (limit 4)'.repeat(3))), row('d', 'done', 'landed 23:15')]

test('the live screen never overflows the window', () => {
  for (const columns of [20, 40, 80, 120, 200]) for (const height of [5, 10, 16, 24, 50]) for (const selected of ['r', 'w', 'q15', 'd']) {
    const lines = render(view(many, { selected, hint: 'Do this.'.repeat(20), paused: 'Paused. '.repeat(30), words: '日本 word '.repeat(40), helpers: [{ name: 'h'.repeat(300), kind: 'helper', note: '2m' }], steps: [step('says', 'word '.repeat(80)), step('output', '語'.repeat(400), 'who '.repeat(90))] }), columns, height)
    assert.ok(lines.length <= height, `${lines.length} lines in ${height}`)
    for (const l of lines) assert.ok(width(stripVTControlCharacters(l)) <= Math.max(21, columns), `${columns}: ${l}`)
  }
})

test('the live screen shows the groups, limits, chosen task and what to do', () => {
  const out = render(view(many, { selected: 'r', hint: 'Say "land it".' }), 100, 64, new Date(), false).join('\n')
  assert.doesNotMatch(out, /\x1b/)
  for (const want of [/NEEDS YOU/, /WORKING/, /WAITING/, /FINISHED/, /› ! Title of r .*ready to land/, /24%  resets 00:45/, /95%  no new work starts/, /Say "land it"\./, /│ ran the tests/]) assert.match(out, want)
  const busy = render(view(many, { selected: 'w', words: 'Which colour?', helpers: [{ name: 'Check the phone', kind: 'helper', note: '2m' }, { name: 'npm test', kind: 'running', note: '9s' }] }), 100, 60, new Date(), false).join('\n')
  for (const want of [/│ Which colour\?/, /helper: Check the phone  2m/, /running: npm test  9s/, /Enter everything it said and did/]) assert.match(busy, want)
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

test('the transcript scrolls, follows the newest line, names helpers and shortens long output', () => {
  const v = view(many, { selected: 'w', steps: [step('says', 'first'), step('output', Array.from({ length: 50 }, (_, i) => `row ${i}`).join('\n')), step('thinks', 'hmm', 'Check the phone'), step('says', 'last')] })
  const at = (top: number | null, full = false, height = 16) => {
    const r = renderTranscript(v, 80, height, top, full, new Date(), false)
    assert.equal(r.lines.length, height)
    for (const l of r.lines) assert.ok(width(l) <= 80, l)
    return { ...r, text: r.lines.join('\n') }
  }
  assert.match(at(null).text, /working 4m[^]*newest, live[^]*42 more lines[^]*helper: Check the phone[^]*✻ hmm[^]*the worker again[^]*● last/)
  assert.match(at(0).text, /● first/)
  assert.ok(at(null, true).max > at(null).max)
  assert.doesNotMatch(at(null, true, 70).text, /more lines/)
  assert.equal(at(9999).top, at(null).top)
  for (const columns of [20, 50]) for (const height of [4, 9]) for (const l of renderTranscript(v, columns, height, 3, true).lines) assert.ok(width(stripVTControlCharacters(l)) <= columns + 1)
})

const crew = (n: number, more: Partial<View> = {}) => {
  const rows = [row('r', 'needs', 'ready to land'), ...Array.from({ length: n }, (_, i) => row(`w${i}`, 'active', `working ${i}m`)), row('q', 'waiting', 'for a free worker'), row('d', 'done', 'landed 23:15')]
  const logs = new Map<string, Log>(rows.map((r) => [r.id, { helpers: [], steps: [step('says', `words of ${r.id} `.repeat(3)), step('output', '日本 '.repeat(90))] }]))
  if (n) logs.set('w0', { helpers: [{ name: 'Look around', kind: 'helper', note: '2m' }, { name: 'npm test', kind: 'running', note: '9s' }], steps: [step('says', 'main words'), step('says', 'helper words', 'Look around')] })
  return view(rows, { selected: n ? 'w0' : null, logs, ...more })
}

test('the boxes fill the window exactly, whatever its size and the size of the crew', () => {
  for (const columns of [82, 100, 131, 158, 250]) for (const height of [16, 24, 41, 70]) for (const n of [0, 1, 2, 3, 4, 7, 20]) for (const selected of ['r', 'w0', 'd', null]) for (const extra of [{}, { paused: 'Paused. '.repeat(40), hint: 'Do. '.repeat(90), words: '日本 '.repeat(400) }]) {
    assert.ok(fitsBoxes(columns, height))
    const lines = renderBoxes(crew(n, { selected, ...extra }), columns, height).map((l) => stripVTControlCharacters(l))
    assert.equal(lines.length, height)
    for (const l of lines) assert.ok(width(l) <= columns, `${columns}x${height} n=${n}: ${width(l)} ${l}`)
    for (const l of lines.slice(-5, -1)) assert.equal(width(l), columns - 1, l)
  }
  assert.ok(!fitsBoxes(80, 40) && !fitsBoxes(158, 12))
})

test('every running agent and helper gets its own box, with only its own words', () => {
  const out = renderBoxes(crew(3), 158, 41, new Date(), false).join('\n')
  for (const want of [/JOBS/, /╭─ 1 Title of w0 ─+ working 0m ─╮/, /╭─ 2 Title of w1 /, /╭─ 3 Title of w2 /, /╭─ 1 helper: Look around ─+ 2m ─╮/, /└ Look around/, /running: npm test  9s/, /words of w1/, /● helper words/]) assert.match(out, want)
  assert.doesNotMatch(out, /words of r|the worker again|╭─ Title of r/)
  assert.equal(out.split('helper words').length, 2, 'said once, in its own box')
  const asked = renderBoxes(crew(3, { selected: 'r', words: 'Which colour?', hint: 'Tell your first mate' }), 158, 41, new Date(), false).join('\n')
  for (const want of [/╭─ Title of r ─+ ready to land ─╮/, /Tell your first mate/, /│ Which colour\?/, /╭─ 3 Title of w2 /]) assert.match(asked, want)
  assert.match(renderBoxes(crew(0), 100, 24, new Date(), false).join('\n'), /No agents running/)
})

test('when not all boxes fit, the chosen one does and the rest are counted', () => {
  const out = renderBoxes(crew(9, { selected: 'w8' }), 100, 24, new Date(), false).join('\n')
  assert.match(out, /╭─ 9 Title of w8 /)
  assert.match(out, /8 more: enlarge the window/)
})

test('wrap breaks at spaces, keeps indents and splits what is too long', () => {
  assert.deepEqual(wrap('one two three\n  code', 8), ['one two', 'three', '  code'])
  assert.deepEqual(wrap('abcdefgh ij', 4), ['abcd', 'efgh', 'ij'])
  for (const l of wrap('日本語 '.repeat(20), 7)) assert.ok(width(l) <= 7)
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
  stdin.write('\r')
  await sleep(20)
  assert.match(stripVTControlCharacters(out), /TRANSCRIPT/)
  stdin.write('\x1b[A\x1b[A\x1b[A') // a turn of the mouse wheel scrolls; it does not choose another task
  stdin.write('\x1b')
  await sleep(300)
  assert.equal(asked.at(-1), 'w')
  stdin.write('q')
  await done
  assert.deepEqual(raw, [true, false])
  assert.ok(out.startsWith('\x1b[?1049h') && out.endsWith('\x1b[?1049l'))
})

test('an open transcript stays on its task when another one needs the captain', { timeout: 10_000 }, async () => {
  const stdin: any = Object.assign(new PassThrough(), { setRawMode: () => stdin })
  const stdout: any = Object.assign(new PassThrough(), { columns: 80, rows: 40 }).resume()
  const asked: (string | null)[] = []
  const done = watch(async (chosen) => { asked.push(chosen); return view(many, { selected: chosen ?? 'r' }) }, { stdin, stdout })
  await sleep(50)
  stdin.write('\r')
  await sleep(2300)
  stdin.write('q')
  await done
  assert.equal(asked.at(-1), 'r')
})

test('fit counts wide characters', () => {
  assert.equal(fit('hello', 5), 'hello')
  assert.equal(fit('hello!', 5), 'hell…')
  assert.ok(width(fit('日本語日本語', 6)) <= 6)
})
