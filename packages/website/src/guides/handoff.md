---
title: "Hand off a task"
intro: "Start a fresh independent chat in the same checkout or request an independent review before work continues."
order: 42
---

## Start from the current chat

Wait until a private project chat has at least one exchange and is idle. Finish pending approvals, queued messages and active child tasks. Chats started by another agent can also be handed off once no other chat is waiting on them. Shared projects, active scheduled runs and chats awaited by another chat are excluded. Send this command on its own without attachments.

```text
/handoff
```

The original agent prepares a brief. The receiving chat checks that it can continue in the same checkout. Look for a numbered title such as **Checkout fix - 2**. The source is archived only after the recipient starts work and the source is still unchanged.

## Ask for a review first

```text
/review-takeover
```

This requests the original requirements, artifacts and open risks so the next agent can check the work before continuing. It can address outstanding tasks. For a review without edits, use a [separate reviewer](/docs/review/) with limited permissions.

## If the transfer stops

Check whether the source changed, another turn started or a permission is waiting. Inspect both conversations before retrying. A handoff keeps the checkout. It does not isolate simultaneous edits.
