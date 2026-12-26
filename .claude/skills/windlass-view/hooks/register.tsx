// Shows the windlass crew inside Claude Code. Display only: the one thing it runs is `windlass feed`,
// which changes nothing, and worker text goes to the screen as plain text, never to the model.
import type { EngineInterface, Register } from 'claude-code'

import { delay, lines, summary, take, transcript } from './view.ts'
import type { Data } from './view.ts'

const PANE = 'crew'

const data: Data = { board: null, detail: null }
let chosen: string | null = null
let trouble: string | null = null
/** Counts the choices made, so the feed of an earlier one knows to stop. */
let choice = 0
let toEnd = false

function redraw($: EngineInterface) {
  $.ui.status(trouble ?? summary(data.board))
  $.ui.invalidate('ui.render')
}

/** Reads one feed until `wanted` says stop, starting it again when it fails or ends. */
async function follow($: EngineInterface, args: string[], wanted: () => boolean) {
  for (let failures = 0; wanted(); ) {
    try {
      // the mod sits in <windlass>/.claude/skills/windlass-view
      const root = `${$.plugin.root}/../../..`
      const child = $.process.spawn({ argv: ['node', `${root}/bin/windlass.mjs`, 'feed', '--follow', ...args], cwd: root })
      const rest = { text: '' }
      for await (const { stream, text } of child) {
        if (!wanted()) return
        if (stream !== 'stdout') continue
        let news = false
        for (const line of lines(rest, text)) {
          if (!take(data, line)) continue
          failures = 0
          if (trouble !== null) [trouble, news] = [null, true]
          news ||= !line.includes('"type":"ping"')
        }
        if (!news) continue
        redraw($)
        if (toEnd && data.detail?.id === chosen && data.detail.steps.length) {
          toEnd = false
          // 'end' keeps up with what is added until the person scrolls
          await $.ui.scroll({ in: PANE, to: 'end' })
        }
      }
    } catch {
      // cannot start, or died: said below and tried again
    }
    if (!wanted()) return
    trouble = 'crew view: no feed from windlass, retrying'
    redraw($)
    await $.clock.sleep(delay(failures++))
  }
}

function pick($: EngineInterface, id: string | null) {
  chosen = id
  data.detail = null
  toEnd = id !== null
  const mine = ++choice
  if (id !== null) void follow($, [`--task=${id}`], () => choice === mine)
  $.ui.invalidate('ui.render')
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    // a worker or a headless run has nobody to show anything to
    if (!e.isInteractive || (await $.env.get('WINDLASS_WORKER'))) return next(e)
    await $.command.register({ name: 'crew', description: 'Watch the windlass workers (display only)' })
    void follow($, [], () => true)
    return next(e)
  })

  on('command.run', { command: 'crew' }, async ($) => {
    const opened = await $.ui.open({ id: PANE, title: 'Crew', focus: true, closeOnEscape: true, rows: 30, columns: 90 })
    return opened.isPlaced ? {} : { text: `The crew pane cannot be shown here: ${opened.reason}` }
  })

  // Esc in a task goes back to the list; in the list it closes the pane, as `closeOnEscape` says.
  on('ui.key', { component: 'Pane', requestId: PANE, key: 'escape' }, ($, e, next) => {
    if (chosen === null) return next(e)
    pick($, null)
    return {}
  })

  on('ui.close', { id: PANE }, ($, e, next) => {
    pick($, null)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const rows = data.board?.rows ?? []
    const notes = (
      <Box flexDirection="column">
        {trouble !== null && <Text color="warning">{trouble}</Text>}
        {data.board?.paused && <Text color="warning">{data.board.paused}</Text>}
      </Box>
    )
    if (chosen === null) {
      return (
        <Box flexDirection="column">
          {notes}
          {!rows.length && <Text dimColor>{data.board ? 'No work yet.' : 'Reading the crew...'}</Text>}
          {rows.map((r, i) => (
            <Box key={`box:${r.id}`} flexDirection="column">
              <Button key={`row:${r.id}`} plain {...(i === 0 ? { autoFocus: true as const } : {})} onPress={() => pick($, r.id)}>
                <Text color={r.bad ? 'error' : r.group === 'needs' ? 'warning' : r.group === 'active' ? 'success' : 'inactive'}>{r.bad ? '✗' : r.group === 'needs' ? '!' : r.group === 'active' ? '▸' : r.group === 'waiting' ? '·' : '✓'} </Text>
                {r.title}
                <Text dimColor>  {r.note}</Text>
              </Button>
              {r.latest && <Text dimColor wrap="truncate-end">    {r.latest}</Text>}
            </Box>
          ))}
          {rows.length > 0 && <Text dimColor>Tab moves, Enter opens, Esc closes.</Text>}
        </Box>
      )
    }
    const row = rows.find((r) => r.id === chosen)
    const detail = data.detail
    return (
      <Box flexDirection="column">
        <Box gap={2}>
          <Button key="back" hotkey="b" autoFocus onPress={() => pick($, null)}>back</Button>
          <Button key="newest" hotkey="n" onPress={async () => void (await $.ui.scroll({ in: PANE, to: 'end' }))}>newest</Button>
        </Box>
        <Text bold wrap="truncate-end">{row?.title ?? chosen}</Text>
        <Text dimColor wrap="truncate-end">{row ? `${row.project} · ${row.model} · ${row.note}` : ''}</Text>
        {detail?.hint && <Text color="warning">{detail.hint}</Text>}
        {notes}
        <Box flexDirection="column" overflowY="scroll">
          {!detail?.steps.length && <Text dimColor>{detail ? 'Nothing yet.' : 'Reading...'}</Text>}
          {detail && transcript(detail).map((l) => (
            <Text {...(l.color ? { color: l.color } : {})} dimColor={l.dim === true} bold={l.bold === true}>{l.text}</Text>
          ))}
          {detail?.words && <Text color="warning">In the worker's words: {detail.words}</Text>}
        </Box>
      </Box>
    )
  })
}
