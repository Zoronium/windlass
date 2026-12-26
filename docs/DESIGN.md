# windlass: design and build plan

A homage to [firstmate](https://github.com/kunchenguid/firstmate) by Kun Chen, built from scratch for Windows. The idea, vocabulary, ground rules and some command names are firstmate's; no code is copied.

## Intent

You talk to one agent, the first mate. It hands work to a crew, each worker in its own git worktree, and speaks up only when you are needed: a question, finished work to approve, a report, or a real failure.

What we keep from firstmate: one interface, explicit authority, scripts own mechanics while agents own judgment, a restart is a non-event, unlanded work is never thrown away.

Goals: native Windows with no WSL, tmux, bash or symlinks; safe to leave overnight; the queue can hold hundreds of tasks while the machine decides how many run.

No vendor lock-in: a worker is `agent:model` (`claude:sonnet`, `codex`), and the first mate can be any CLI that reads AGENTS.md.

Not goals: remote machines, a hosted service, a web UI. No feature exists until something needs it.

## Approaches considered

1. **Port the bash scripts to PowerShell.** Rejected. Most of that code exists to read other programs' terminal screens. Porting it ports the problem.
2. **Drive interactive terminals through ConPTY.** Rejected for the same reason: still screen reading.
3. **Run agents headless and read their structured event log. Chosen.** `claude -p --output-format stream-json` writes one JSON event per line and ends with a typed result. You can follow workers in the Claude pane, the Codex footer, `status --watch`, or `log`; you steer them with a message rather than typing in their windows.

## Measured on the target PC (16 threads, 16 GB, one tiny task each)

| Worker profile | Peak memory | Estimated cost |
|---|---|---|
| Full user profile (20 plugins, 20 MCP servers) | 400 MB | $0.25 |
| Lean (default) | 178 MB | $0.10 |

A worker killed mid-run resumed the same session with `--resume`, kept its context, finished and committed.

## Shape

```
 you ── first mate (claude in this folder, CLAUDE.md) ── windlass CLI ──┐
                                                                        ▼
                                              SQLite  %USERPROFILE%\.windlass\windlass.db
                                                                        ▲
 workers (detached claude.exe, one worktree each) ◄── supervisor: one idempotent tick()
        └── stdout ► runs\<task>\<n>.jsonl  ─────────────────┘
```

State lives in `%USERPROFILE%\.windlass` (override: `WINDLASS_HOME`), never inside this repo: a worktree below this folder would make workers load the first mate's CLAUDE.md.

| File | Owns | Hides |
|---|---|---|
| `src/types.ts` | the contract | |
| `src/store.ts` | all durable state and legal moves | SQL |
| `src/git.ts` | worktrees, verification facts, landing | git's exit codes, Windows file locks |
| `src/proc.ts` | launching, identity, killing, memory | PIDs being reused, process trees |
| `src/agents.ts` | choosing an agent by name | |
| `src/claude.ts`, `src/codex.ts` | launching one CLI and reading its log | that vendor's flags and events |
| `src/generic.ts` | any other CLI, described as data | unknown output formats |
| `src/prompts.ts` | what workers are told | |
| `src/toast.ts` | one desktop notification | WinRT |
| `src/forge.ts` | landing a task as a pull request, through `gh` (`delivery` `pr`) | `gh`'s output and CI states |
| `src/safety.ts` | what is printed from workers and logs, secrets in it, and which programs run | control characters, relative PATH entries |
| `src/transcript.ts` | follows a worker log and cleans its steps | incremental reads, limits and agent event formats |
| `src/watch.ts` | the terminal watch screen and shared view types | terminal layout and scrolling |
| `src/feed.ts` | the live JSON-lines crew feed | change detection and follow mode |
| `src/footer.ts` | the Codex status-line provider | MCP protocol and bounded reads |
| `.claude/skills/windlass-view/` | the Claude Code status line and `/crew` pane | feed lifecycle, pane rendering and navigation |
| `src/supervisor.ts` | `tick()`: reconcile, verify, land, admit | everything above |
| `src/cli.ts` | the commands | |

The native views display windlass workers as data, not as fake agent rows: workers are separate programs, and a native row would not control one. The Codex footer shows no worker text because Codex starts it with a short environment that may omit secrets known to the worker. The views do not change tasks or mark news as seen. The footer opens the store read-only; the feed uses the normal store opener, which can create or migrate the database when needed.

## Rules the code must hold

1. **Truth is on disk.** `tick()` derives every step from the database, the log file, git, and whether the process is alive. Never from an exit event or from memory of the last tick. Running it twice, or dying at any point in it, converges to the same state.
2. **One supervisor.** A listening named pipe is the lock. Windows releases it when the process dies, however it dies. Workers are detached, so they survive a supervisor crash.
3. **A process is PID plus creation time.** Never signal or trust a bare PID. When a worker, check or setup command ends, everything it started is killed.
4. **Workers are verified, not believed.** "Done" means: clean tree, commits ahead of base, and the project's check passes when windlass runs it. Otherwise the worker gets the evidence and tries again, up to `maxAttempts`.
5. **Landing needs the captain's word** for that verified commit, unless the project has `autoLand`. If base moved: rebase, check again, then land. If a worker had to change anything, ask again. Every git call runs with `core.hooksPath` set to the null device, so no hook runs for the commits, rebases and landings windlass makes. `diff` shows the verified commit that will land.
6. **Never discard unlanded work.** Removing a worktree refuses when it is dirty, has untracked files, or its commits are not in base. Only `discard --yes` overrides.
7. **Silence is the default.** Only `news` reaches the captain: question, ready, report, failed. Retries, restarts and waiting are visible in `status`, never announced. `news` prints 20 items at a time, unseen first. A worker's text over 4000 characters is cut, with a pointer to the command that shows the rest.
8. **Admit by evidence.** Start work only if free RAM after a new worker stays above `reserveMB`, the five-hour usage is under `usageCeiling` (other windows under 0.9, or `usageCeiling` if higher), and fewer than `maxWorkers` are active; checks in progress count as active. A worker younger than 30 s counts as `workerMB` still to be claimed. While usage is unknown, only one Claude worker runs.
9. **Permission patterns are guardrails, not a sandbox.** Say so in the docs. Inside a worker, commands that change something are refused; that is a guard rail too.

## Lifecycle

`queued → working → checking → ready → landing → landed`, with `asking`, `reported` (scouts), `failed`, `cancelled`. `MOVES` in `types.ts` is the authority.

A task starts when every task in `after` is `landed` or `reported`. A scout's report is included in the prompt of the tasks that depend on it.

## Beyond firstmate

Structured events instead of screen reading; dependency graph and batch intake; windlass runs the check itself; memory and usage aware admission; automatic wait for a usage reset; rebase and recheck before landing; lean workers.

## Build plan

1. In parallel: store; git and proc; claude, prompts and toast; codex and generic agents (Sonnet).
2. In parallel: supervisor; CLI (Sonnet). First-mate contract and skills (lead).
3. One short README (Haiku). Know-how lives in skills, not docs.
4. Prove it: 100+ fake-agent tasks, supervisor killed mid-run, real workers, a real first-mate session.

## Later, when something needs it

Worktree reuse for heavy `node_modules`, a second machine, a cold-review step before `ready`.
