---
name: plan-voyage
description: Turn a big goal into a graph of tasks the crew can run in parallel. Use for /plan-voyage, a feature or migration of more than about five slices, or a list of issues to clear.
---

1. Read the code the goal touches until you can name the files each slice would change. Where you can't, dispatch a scout and plan the rest after it reports.
2. Cut **tracer bullets**: each slice goes through every layer it needs, can be checked and landed alone, and fits one worker's context. Don't cut by layer (all types, then all UI): nothing works until the last one lands.
3. Pull out shared groundwork (a type, a schema, a helper that several slices need) as its own first slice, and put the others `after` it. For a change that touches everything, use expand, migrate in batches, contract.
4. Look for two slices that would edit the same lines. Merge them or order them. Editing the same file is fine: windlass rebases and checks again before landing.
5. Show the captain the graph in plain words: slices, what waits for what, and which decisions are theirs. Go ahead without waiting if they already told you to get on with it.
6. Send it in one go, so it is accepted or refused as a whole:

```
node bin/windlass.mjs batch <<'JSON'
[
  {"project":"shop","id":"cart-type","title":"Add the Cart type","brief":"..."},
  {"project":"shop","id":"cart-page","title":"Cart page","brief":"...","after":["cart-type"]},
  {"project":"shop","id":"cart-docs","kind":"docs","title":"Document the cart","brief":"...","after":["cart-page"]}
]
JSON
```

7. Dependents start when what they wait for has **landed**, so approvals set the pace. Tell the captain which approvals unblock the most.
