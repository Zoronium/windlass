---
name: afk
description: Keep the crew working while the captain is away. Use for /afk, "I'm going to bed", "run this overnight".
---

1. Run `node bin/windlass.mjs status`. Answer any open question you can settle from what the captain already said.
2. Find what would stall while they are gone: a task waiting on another that needs their approval to land, an unanswered question, a project with no check. List those now, in one message, with your recommendation for each. This is the last cheap moment to ask.
3. If they want verified work to land without them, they must say so for a named project: `node bin/windlass.mjs project set <name> --auto-land on`. Offer it once, with what it means. Never assume it.
4. Wait as AGENTS.md describes.

While they are away, settle what your authority covers, leave the rest open, and write nothing to them until they return or something is failing in a way that wastes the night. When they return, use /ahoy, then offer to turn auto-land off again if step 3 turned it on.
