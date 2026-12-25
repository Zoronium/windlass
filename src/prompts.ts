import { evidence } from './safety.ts'
// What windlass says to a worker, whichever agent it is, and the shape of the answer.
// Briefs, answers and messages are embedded verbatim, at the start of a line.
import type { Agent, Project, Task } from './types.ts'

/** Every field required and no extras: the strictest form any agent's schema mode asks for. */
export const resultSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['done', 'blocked', 'failed'] },
    summary: { type: 'string' },
    question: { type: ['string', 'null'] },
    report: { type: ['string', 'null'] },
  },
  required: ['status', 'summary', 'question', 'report'],
}

/** What a prompt has to know about the agent it is for. */
type Can = Pick<Agent, 'commits' | 'commands'>

const NO_GIT_WRITES = "Don't run git commands that write (add, commit, merge, rebase, reset, checkout, stash); windlass commits when you finish."

function delivery(project: Project, can: Can): string[] {
  const commit = can.commits === false
    ? "- Don't commit, stage or switch branches: windlass commits everything left in the tree when you finish, so leave only files that belong to the task (scratch files removed or ignored)."
    : '- Commit all work on the current branch and leave the tree clean (scratch files removed or ignored).'
  const stop = can.commits === false
    ? "- windlass pushes, merges and opens PRs itself after verifying, so don't."
    : "- Stop at the commit: windlass pushes, merges and opens PRs itself after verifying, so don't."
  const unable = 'You cannot run commands here'
  const check = can.commands === false
    ? project.check
      ? `- ${unable}, so don't try to run the check. windlass runs \`${project.check}\` itself after you finish and sends back any failure.`
      : `- ${unable} and no check command is configured, so say in the summary what you could not verify.`
    : project.check
      ? `- windlass will run \`${project.check}\` itself and reject the work if it fails, so run it and get it passing first.`
      : '- No check command is configured, so verify the change yourself and say how in the summary.'
  return [commit, stop, check]
}

export function firstPrompt(o: {
  task: Task; project: Project; reports: { title: string; text: string }[]; agent?: Can
}): string {
  const { task, project, reports } = o
  const delivering = task.kind === 'scout'
    ? [
        '- Change nothing: you are here to read and report.',
        '- Put the full findings as Markdown in `report`. It is all that survives this run.',
      ]
    : delivery(project, o.agent ?? {})

  return [
    `You are one worker on one task in the project "${project.name}", in your own git worktree. You report to a first mate (another agent), never to the user: your final structured result is your only channel.`,
    `# Task: ${task.title}`,
    '## Brief',
    task.brief,
    '## Delivering',
    delivering.join('\n'),
    '## Rules',
    [
      "- Follow the repository's own instruction files (such as AGENTS.md).",
      '- Make reversible decisions yourself and mention them in the summary.',
      '- status "blocked": only when the choice is really the user\'s (product intent, credentials, anything destructive or irreversible). Ask ONE question in `question`, self-contained because its reader lacks your context.',
      '- status "failed": the task can\'t be done. Give the evidence.',
      '- status "done": otherwise.',
      '- `summary` is for a busy person: outcome first, two or three plain sentences.',
    ].join('\n'),
    ...reports.map(r => evidence(`${r.title}\n${r.text}`)),
  ].join('\n\n')
}

export function restartPrompt(): string {
  return 'A restart interrupted you. Inspect the working tree to see what already happened, then finish the original task.'
}

export function fixPrompt(problem: string, can: Can = {}): string {
  const then = can.commits === false ? `then return your result. ${NO_GIT_WRITES}` : 'then commit and return your result.'
  return `Your work did not pass verification. Fix the cause and leave the check as strict as it was, ${then}\n\n${evidence(problem)}`
}

export function answerPrompt(question: string | null, answer: string): string {
  return `${question ? `You asked:\n\n${question}\n\n` : ''}The user's answer:\n\n${answer}\n\nContinue the task with it.`
}

export function steerPrompt(messages: string[]): string {
  return `New instructions from the first mate. Where they differ from earlier ones, these win.\n\n${messages.join('\n\n')}`
}

export function conflictPrompt(base: string, files: string[], can: Can = {}): string {
  const list = files.map((f) => `- ${f}`).join('\n')
  if (can.commits !== false) {
    return `\`${base}\` moved, and rebasing your work onto it conflicts in:\n\n${list}\n\nRun \`git rebase ${base}\`, resolve so that both sides keep their intent, finish the rebase, then re-run the check.`
  }
  return [
    `\`${base}\` moved, and your work conflicts with it. windlass has already applied your work on top of the new \`${base}\`, uncommitted. These files are in conflict:`,
    list,
    `Resolve them so that both sides keep their intent, and remove every conflict marker (<<<<<<<, =======, >>>>>>>). A file without markers was deleted on one side or is binary: decide what it should be.${can.commands === false ? '' : ' Then re-run the check.'} ${NO_GIT_WRITES}`,
  ].join('\n\n')
}

export function noResultPrompt(): string {
  return 'Your last run ended without the structured result. Finish anything left of the task and return the result.'
}
