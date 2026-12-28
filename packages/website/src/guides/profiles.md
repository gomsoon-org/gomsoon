---
title: "Profiles and instructions"
intro: "Save instructions for recurring work, such as reviewing tests, without changing how every other agent responds."
order: 52
---

## Scope a preference

Open **Settings → Agent profiles** to create or edit a reusable profile. Put role-specific guidance in the profile’s appended instructions. For a reviewer, try this:

```text
Check the changed behavior against the request.
For each issue, give the file, a concrete input and the expected result.
If you did not run the tests, say so.
```

Saving a profile does not automatically apply it to a regular new chat. For a one-off review, paste the instructions into your prompt. Leave project facts that change from task to task in the prompt.

## Choose what applies everywhere

Use **Settings → Instructions & tools** for instructions every agent launched by this daemon should receive. A rule about one repository rarely belongs here. For example, a requirement to run a specific package manager may break another project.

The same page controls whether agents get tools for delegating tasks and using terminals. Instructions guide responses. To limit what an agent can actually change, check [permissions](/docs/permissions/).
