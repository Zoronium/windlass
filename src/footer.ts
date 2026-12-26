import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { clean, redact } from './safety.ts'
import { fit } from './watch.ts'
import type { Log, View } from './watch.ts'

const URI = 'ui://windlass/footer'
type Tree = { type: 'col'; props: { gap: number }; children: { type: 'text'; props: { maxLines: number }; children: string[] }[] }
const safe = (text: string) => redact(clean(text)).replace(/\s+/g, ' ').trim()
const line = (text: string) => ({
  type: 'text' as const, props: { maxLines: 1 },
  children: [safe(text).slice(0, 500)],
})

// Codex starts this with a short environment, so redact() does not know the secrets a worker has.
// Nothing a worker wrote is shown, only which of these its last action was.
const PHRASES: [RegExp, string][] = [
  [/^(edited|wrote) /, 'editing files'], [/^read /, 'reading files'], [/^searched for /, 'searching'],
  [/^asked a helper/, 'asking a helper'], [/^reported /, 'reporting'], [/^used /, 'using a tool'], [/(^|\n)\$ /, 'running a command'],
]
function doing(log: Log | undefined): string {
  const last = log?.steps.findLast((s) => s.kind === 'says' || s.kind === 'does')
  return last?.kind === 'does' ? PHRASES.find(([start]) => start.test(last.text))?.[1] ?? 'using a tool' : ''
}

/** The client clips each line to its actual terminal width. */
export function renderFooter(view: View | null, state: any = {}): Tree {
  const thread = state?.thread ?? {}
  const model = typeof thread.model?.display_name === 'string' ? thread.model.display_name : 'Codex'
  const cwd = typeof thread.workspace?.cwd === 'string' ? thread.workspace.cwd.split(/[\\/]/).filter(Boolean).at(-1) : ''
  const used = thread.usage?.context?.used_percentage
  const native = [model, cwd, typeof used === 'number' && Number.isFinite(used) ? `${Math.max(0, Math.min(100, Math.round(100 - used)))}% context left` : ''].filter(Boolean).join(' · ')
  const open = view?.rows.filter((r) => r.group !== 'done') ?? []
  const old = view?.stale ? 'not updating' : ''
  if (!view || !open.length) return { type: 'col', props: { gap: 0 }, children: [line([old, native].filter(Boolean).join(' · '))] }
  const count = (group: string) => open.filter((r) => r.group === group).length
  const shown = [...open.filter((r) => r.group === 'needs'), ...open.filter((r) => r.group === 'active')]
  const needs = count('needs')
  const moving = view.moving ?? open.some((r) => r.group === 'active' || r.group === 'waiting')
  const warning = view.paused ? 'paused' : !view.running && moving ? 'not running' : ''
  // Most important first, and short: a narrow window clips the end of the line.
  const head = [needs && `${needs} ${needs === 1 ? 'needs' : 'need'} you`, old, warning,
    count('active') && `${count('active')} working`, count('waiting') && `${count('waiting')} waiting`,
    shown.length > 2 && `+${shown.length - 2} more`, native]
  const children = [line(head.filter(Boolean).join(' · '))]
  for (const row of shown.slice(0, 2)) {
    // what it was doing is the part most likely to be wrong by now
    const phrase = row.group === 'active' && !view.stale ? doing(view.logs.get(row.id)) : ''
    // why it is here comes first: a narrow window clips the end
    children.push(line([fit(safe(row.note), 70), fit(safe(row.title), 70), phrase].filter(Boolean).join(' · ')))
  }
  return { type: 'col', props: { gap: 0 }, children }
}

/**
 * A separate thread lets a timeout interrupt even a synchronous SQLite or log read.
 * The first read of a thread also loads windlass, which alone can take seconds on a busy machine, so the
 * timeout is not much under Codex's 5. For `hold` after reads start failing, the last good view is given.
 */
export function footerReader(makeWorker = () => new Worker(new URL('./cli.ts', import.meta.url), { workerData: { footer: true } }), timeout = 3500, hold = 30_000) {
  let worker: Worker | null = null
  let good: { view: View | null } | null = null
  let failing: number | null = null
  const fresh = async (): Promise<View | null> => {
    worker ??= makeWorker()
    const current = worker
    return new Promise((resolve, reject) => {
      const finish = (error: string | null, view?: View | null) => {
        clearTimeout(timer)
        current.off('message', message)
        current.off('error', fail)
        current.off('exit', fail)
        if (error) {
          worker = null
          void current.terminate()
          reject(new Error(error))
        } else resolve(view ?? null)
      }
      const message = (result: { view?: View | null; error?: string }) => finish(result.error ?? null, result.view)
      const fail = (e?: unknown) => finish(e instanceof Error ? e.message : `the reading thread exited (${e})`)
      const timer = setTimeout(() => finish(`no answer in ${timeout} ms`), timeout)
      current.once('message', message)
      current.once('error', fail)
      current.once('exit', fail)
      current.postMessage(null)
    })
  }
  return {
    async read(): Promise<View | null> {
      try {
        good = { view: await fresh() }
        failing = null
      } catch (e) {
        // stderr, as stdout is the protocol: a held view would otherwise hide that anything went wrong
        process.stderr.write(`windlass footer read failed: ${safe((e as Error).message)}\n`)
        failing ??= Date.now()
        if (!good || Date.now() - failing >= hold) throw e
      }
      return failing === null || !good.view ? good.view : { ...good.view, stale: true }
    },
    close() { if (worker) void worker.terminate() },
  }
}

export async function serveFooter(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const source = footerReader()
  try {
    for await (const raw of input) {
      let req: any
      const response: any = { jsonrpc: '2.0', id: null }
      try {
        req = JSON.parse(raw)
      } catch {
        response.error = { code: -32700, message: 'Parse error' }
        process.stdout.write(`${JSON.stringify(response)}\n`)
        continue
      }
      if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') response.error = { code: -32600, message: 'Invalid request' }
      else if (!Object.hasOwn(req, 'id')) continue
      else {
        response.id = req.id
        const params = req.params && typeof req.params === 'object' ? req.params : {}
        switch (req.method) {
          case 'initialize': response.result = { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'windlass', version: '1.0' } }; break
          case 'ping': response.result = {}; break
          case 'tools/list': response.result = { tools: [{ name: 'statusline', title: 'Windlass crew', description: 'Show the windlass crew.', inputSchema: { type: 'object', properties: {} }, _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: URI }] } } }] }; break
          case 'tools/call':
            if (params.name === 'statusline') response.result = { content: [{ type: 'text', text: `The statusline resource is ${URI}.` }] }
            else response.error = { code: -32602, message: 'Unknown tool' }
            break
          case 'resources/list': response.result = { resources: [{ name: 'footer', uri: URI, mimeType: 'application/json' }] }; break
          case 'resources/templates/list': response.result = { resourceTemplates: [] }; break
          case 'resources/read': {
            if (params.uri !== URI) {
              response.error = { code: -32602, message: 'Unknown resource' }
              break
            }
            let tree: Tree
            const state = params._meta?.['com.openai/codex-statusline-state']
            try {
              tree = renderFooter(await source.read(), state)
            } catch {
              tree = renderFooter(null, state)
              tree.children.push(line('windlass unavailable'))
            }
            response.result = { contents: [{ uri: URI, mimeType: 'application/json', text: JSON.stringify(tree) }] }
            break
          }
          default: response.error = { code: -32601, message: 'Method not found' }
        }
      }
      process.stdout.write(`${JSON.stringify(response)}\n`)
    }
  } finally {
    source.close()
  }
}
