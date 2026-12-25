#!/usr/bin/env node
process.env.NoDefaultCurrentDirectoryInExePath = '1'
// Plain JavaScript on purpose: an old Node must reach the version message, not a syntax error.
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(`windlass needs Node 24 or newer; this is Node ${process.versions.node}. Install a current Node from https://nodejs.org.`)
  process.exit(1)
}

// node:sqlite and type stripping announce themselves as experimental; other warnings stay.
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') console.error(w.stack ?? String(w))
})

import('../src/cli.ts').catch((e) => {
  console.error(e?.stack ?? String(e))
  process.exitCode = 1
})
