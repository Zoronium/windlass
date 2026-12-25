import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { toast, toastCommand } from '../src/toast.ts'

const HOSTILE = `'); Start-Process calc; $(whoami) "<a>&</a>`

test('untrusted text travels by environment, never in the command', () => {
  const c = toastCommand(HOSTILE, `body ${HOSTILE}`)
  assert.equal(c.command, join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  assert.equal(c.env.WINDLASS_TOAST_TITLE, HOSTILE)
  assert.equal(c.env.WINDLASS_TOAST_BODY, `body ${HOSTILE}`)
  assert.ok(!c.args.some((a) => a.includes('Start-Process')))
  assert.deepEqual(c.args, toastCommand('other', 'text').args)
})

test('control characters are dropped and long text is cut', () => {
  const c = toastCommand('a\0b\x07c\uD800', 'x'.repeat(100_000))
  assert.equal(c.env.WINDLASS_TOAST_TITLE, 'abc\uFFFD')
  assert.ok(c.env.WINDLASS_TOAST_BODY!.length <= 1000)
})

test('Windows PowerShell builds the notification with the text escaped', { skip: process.platform !== 'win32' }, () => {
  const c = toastCommand(HOSTILE, 'line')
  // print the XML instead of showing it
  const args = [...c.args.slice(0, -1), c.args.at(-1)!.replace(/^.*CreateToastNotifier.*$/m, '$xml.GetXml()')]
  assert.ok(!args.at(-1)!.includes('.Show('))
  const xml = execFileSync(c.command, args, { env: c.env, encoding: 'utf8', windowsHide: true })
  assert.match(xml, /<text>'\); Start-Process calc; \$\(whoami\) .*&lt;a&gt;&amp;&lt;\/a&gt;<\/text><text>line<\/text>/)
})

test('resolves false when PowerShell cannot be started', async () => {
  const { execFile } = await import('node:child_process')
  const { syncBuiltinESMExports } = await import('node:module')
  const child = (await import('node:child_process')).default
  try {
    child.execFile = ((_: string, ...args: unknown[]) => Reflect.apply(execFile, child, [join(import.meta.dirname, 'missing.exe'), ...args])) as typeof execFile
    syncBuiltinESMExports()
    assert.equal(await toast('t', 'b'), false)
  } finally {
    child.execFile = execFile
    syncBuiltinESMExports()
  }
})
