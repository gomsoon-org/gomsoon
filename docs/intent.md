# Gomsoon product vision

Last confirmed: 2027-01-01

## Product direction

Gomsoon brings coding agents, conversations and code changes into one workspace. Agents run on the Mac. The same chat is available on a paired phone, from the first prompt to the final diff. ([Product purpose](../packages/website/PRODUCT.md#product-purpose), [Work across agents and devices](../README.md#work-across-agents-and-devices))

## Managing multiple agents

- Give each parallel task its own Git worktree so agents can change the same repository independently. Show the project and branch alongside the chat. ([Worktree workspaces](SPEC.md#worktree-workspaces))
- Keep the conversation together when agents collaborate. For example, one agent can ask another to review a diff and receive the findings in the original chat. ([Agent tools](SPEC.md#agent-tools), [Work across agents and devices](../README.md#work-across-agents-and-devices))
- When a chat switches agents, carry the conversation forward and mark where the new agent took over. ([Chat settings](SPEC.md#chat-settings))

## Continuing work across devices

- Switching from Mac to phone and back should preserve the running task, its chat, the diff and any open terminal sessions. ([Manage active work](../README.md#manage-active-work), [Chats and terminals](SPEC.md#chats-and-terminals-that-go-on-elsewhere))
- Tapping a notification should open the chat that triggered it. Once the request is resolved on the Mac, clear the corresponding alert on the phone. ([Phone notifications](SPEC.md#on-a-paired-android-phone))

## Feature parity

- Design each new workflow for both Mac and phone from the start. Aim to make the same tasks possible on both devices wherever the platform allows. (Product decision, 2027-01-01)
- Adapt the controls to the screen. For example, the same model picker can open above the message box on a Mac and at the bottom of the screen on a phone. ([Chat settings](SPEC.md#chat-settings))

## Quality standards

- Make interruptions easy to recover from. Distinguish an interrupted reply from a message that never ran, and keep the original prompt available for retry. ([Chats and terminals](SPEC.md#chats-and-terminals-that-go-on-elsewhere))
- Check the outcome on both devices. For example, after a reconnect, verify that a reply reaches the intended chat exactly once and that drafts in other chats stay intact. ([Cross-device checks](https://github.com/gomsoon-org/gomsoon/issues/289), [Android sharing checks](https://github.com/gomsoon-org/gomsoon/issues/294))
- Describe a feature as available only after it ships. Document its limits alongside the steps for using it. ([Product principles](../packages/website/PRODUCT.md#product-principles))
