# windlass

windlass lets you talk to one coding agent while a crew does the work. You describe a task to the first mate, the agent you start in the windlass folder. Each task goes to a worker that runs in its own git worktree. The crew speaks up only when it needs you: a question, finished work to approve, a report, or a failure. It runs natively on Windows, with no WSL, tmux or bash scripts.

This is a homage to [firstmate](https://github.com/kunchenguid/firstmate) by Kun Chen. The idea, the captain and first mate vocabulary, the main ground rules and the names `/ahoy`, `/bearings` and `/afk` come from firstmate. The code and the instructions are written from scratch.

## Setup

You need Windows 10 or 11, Node 24 or newer, git, and at least one coding agent CLI that is signed in. There is no install step and no runtime dependency.

1. Download windlass and check that everything it needs is there:

       git clone https://github.com/Zoronium/windlass
       cd windlass
       node bin/windlass.mjs doctor

2. Start your agent in that folder, with `claude` or `codex`. Always start it here, whichever project you want to work on.

3. Tell it which project to add and what you want. You add a project once; after that, its name is enough. For example:

   > Add the project D:\code\shop, check it with npm test, and make the cart keep its items after a reload.

   The project must be a git repository with at least one commit. For a new folder, run `git init` and make a first commit.

4. Watch the crew in Claude Code or Codex as described below. With any agent, you can also open a second terminal in the windlass folder and run:

       node bin/windlass.mjs status --watch

   Press Enter on a task to see its available transcript.

In the rest of this README, `windlass` means `node bin/windlass.mjs`, run from the windlass folder. From another folder, use the full path, such as `node D:\windlass\bin\windlass.mjs status`.

## Watching the crew

**Claude Code.** There is nothing else to install. Start Claude Code in the windlass folder and trust the folder. A line under the prompt shows open work; it appears in the terminal only. Type `/crew` to open the pane. Use Tab and Enter to choose a worker, Esc to go back or close the pane, and `n` to jump to the newest step. In a wide terminal, `/tui fullscreen` puts the pane beside the chat. Mods require Claude Code 2.1.287 or later; this view was tested on 2.1.358.

**Codex.** Register the footer using the full path to your windlass folder:

    codex mcp add windlass -- node D:\windlass\bin\windlass.mjs footer

Restart Codex, type `/statusline`, choose "Choose a status line provider", then "Windlass crew". To return to the default, use the same menu and choose "Default status line". After selecting the default, remove the provider with `codex mcp remove windlass`.

For a custom windlass home, put `--env WINDLASS_HOME=<path>` before `--` in the add command. For example:

    codex mcp add windlass --env WINDLASS_HOME=D:\windlass-home -- node D:\windlass\bin\windlass.mjs footer

The provider replaces Codex's own footer and appears in every folder where you use Codex. It shows a summary and up to two tasks, not their full work. Task titles are shown as written, so do not put a secret in one. `not updating` means reading failed and you are seeing the last known view. If it says "Status line failed", restart Codex. This was tested on Codex 0.180.0.

Both views only display information and use no model tokens. Each open session uses about 40–100 MB for its viewer. Opening a task in the Claude pane starts another feed, and a very long log can use more memory while it is read.

## Which agents work

| Agent | Status | How to use it |
|---|---|---|
| Claude Code (`claude`) | Tested with real tasks. The default for every kind of task. | Nothing to set up. |
| Codex (`codex`) | Its sandbox cannot write git data, so windlass commits for it. | `windlass set modelCode codex` |
| OpenCode (`opencode`) | Tested. | Name a working provider and model, for example `opencode:opencode/big-pickle`. |
| Antigravity (`agy`) | The one to use with a Google account. Edits files but runs no commands, so windlass runs the check and commits. | `windlass set modelCode agy` |
| Gemini (`gemini`) | For Code Assist organisations and legacy paid API keys. Not tested signed in. | `windlass set modelCode gemini` |
| Grok (`grok`) | Tested. | `windlass set modelCode grok` |
| Any other CLI | Add it yourself. | Describe it in `agents.json`. |

No preset approves every action: what an agent would have to ask permission for is refused or left to its own automatic mode. Run `windlass agents` to see which agents are installed.

Each kind of task has its own default worker: code changes behaviour, docs changes prose only, and scout changes nothing and returns a report. `windlass set` changes a default:

    windlass set modelCode codex
    windlass set modelDocs claude:haiku
    windlass set modelScout claude:sonnet

To add another CLI, create `agents.json` in the windlass home folder. It maps a name to a command. `command` and `args` are required:

```json
{
  "myagent": {
    "command": "myagent",
    "args": ["{prompt}"]
  }
}
```

`{prompt}` becomes a short sentence that points to the prompt file. Optional fields are `resumeArgs`, `modelArgs`, `noModelArgs`, `note`, `env`, `signIn`, and `stdin`, `commits` and `commands`, which are true unless set to false. Run `windlass agents` to check that the file loads.

Only Claude Code wakes up by itself when a background command exits, so it hears news as it happens. Other tools do not. With them, a desktop notification appears, and you type `/ahoy` to catch up.

## What it may do

- Each worker works in its own git worktree and commits there; for Codex, Antigravity and Gemini, windlass makes the commit. Before a task counts as done, windlass runs the project's check.
- Nothing lands on your branch until you approve it. Tell the first mate "land it", or run `windlass land <id>`. `windlass diff <id>` shows the exact commit that will land. In Claude Code, it asks you before it runs `land`, `discard`, `project add`, `project set`, `project remove` or `set`.
- `windlass project set <name> --auto-land on` lands verified work without asking. It is off by default.
- windlass refuses to remove a worktree that holds unlanded work. Only `windlass discard <id> --yes` removes it.
- windlass runs git with hooks turned off, including your own, for the commits, rebases and landings it makes. A post-merge hook you rely on does not run when windlass lands work.

## Safety

A check runs code an AI wrote, with your Windows rights, before you have approved that code, so a hostile worker could still get past your approval. Use windlass only on repositories you trust, or inside a virtual machine. Commands that change something are refused inside a worker; that is a guard rail, not a security boundary. Codex workers run in Codex's sandbox, but their checks do not.

`/crew`, `status --watch` and `log` show what workers write. They hide matching secrets set in the environment where you open them, but a secret known only to the shell that started the supervisor can appear in full. Only environment variables with names containing `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL` or `KEY` and values at least eight characters long are hidden. The Codex footer shows no worker text.

The [security and performance report](https://advaitjain.com/windlass/) lists the attacks tried, what was fixed, and the limits measured.

## Everyday words

Type these to the first mate, not in the terminal.

| Say | What happens |
|---|---|
| `/ahoy` | Catches you up on what finished and which decisions are open. |
| `/bearings` | Gives a short status of everything under way. |
| `/afk` | Gets the crew ready to work while you are away, and lists what would stall. |
| `/plan-voyage` | Turns a large goal into tasks that run in parallel where they can. |

## Settings

Run `windlass set` to list them, and `windlass set <key> <value>` to change one.

- `maxWorkers`: most workers at once. Default 4.
- `reserveMB`: memory to keep free for you, in MB. Default 1500.
- `usageCeiling`: no new workers above this share of the five-hour usage window, from 0 to 1. Default 0.7. Longer windows stop new work at 0.9, or at this value if that is higher. Until windlass knows the Claude usage, only one Claude worker runs.
- `quiet`: `true` sends notifications only for questions and failures. Default `false`.
- `windlass pause` and `windlass resume`: stop or restart new workers, for every agent or for one, such as `windlass pause codex`. Running workers carry on.
- Data: `%USERPROFILE%\.windlass` holds the database, the run logs, `agents.json` and `captain.md`. Set `WINDLASS_HOME` to use another folder.

## Developing windlass

    npm install
    npm test
    npm run typecheck
    npm run eval -- --fake   # checks the live views; no model
    npm run eval             # the same with real Claude and Codex workers; uses your allowance

The design is in `docs/DESIGN.md`.

## License

MIT. See `LICENSE`.
