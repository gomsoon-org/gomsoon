# Archived tasks

Change to [Worktree workspaces](SPEC.md#worktree-workspaces).

## Objective

Find a finished task, read its history and resume it without having to choose between a chat and a workspace. Reading a transcript must never recreate a checkout or start an agent.

## Current behavior

Show archived mixes archived chats into active sidebar groups. Restore session is inside the row menu. Archiving a managed worktree can remove its directory while retaining the branch. Clearing a chat's archive flag alone cannot restore that directory.

## User experience

- On desktop and mobile, pin **Archived** immediately above the sidebar footer, outside the scrolling list. Keep it visible when the archive is empty. It opens a separate list without changing Show archived on any device.
- Show one row per archived task, newest archive first. Show the title, project when available, archive time and **Restore**. Search titles and project names within the archive. Distinguish an empty archive, no matches and a load failure. Back to chats returns to the active list.
- A workspace archive groups its conversations under one task. Open the latest conversation and keep related transcripts accessible. Independently archived conversations remain available, including imported chats and chats without projects. Never group unrelated tasks by title or repository alone.
- Opening a row only reads history. Keep older messages accessible. Disable message submission and actions that require a live workspace. Allow Restore from the list and the transcript. Never restore on typing, sending or navigation.

## Archive and restore contract

- Preserve the existing checks for running work, cleanup commands, shared folders, ownership and Git state. For a removable managed checkout, show uncommitted tracked and untracked file counts and paths before archiving. Explain that deleting the checkout permanently discards those changes and Restore cannot bring them back. Distinguish unpushed commits that remain on the branch. Cancel leaves the task and files intact. Recheck changed conditions before deletion. Never silently retain dirty work as a substitute for the warning.
- Keep the branch and the information needed to reopen the original workspace. Never delete an external checkout or the original project directory. Preserve existing protection for locked and unverifiable folders.
- Restore only the conversations archived together. Reuse a verified retained folder or recreate the managed checkout at its original path from the retained branch. Restore the original task identity and open the conversation without starting a turn. A second click must not create a second checkout.
- If the repository or branch is missing, the path is occupied by unrelated files, or Git cannot recreate the checkout, keep the archive readable. Report the cause and allow retry. Never overwrite an occupied path or silently switch to a different branch.

## Acceptance checks

1. Archive a clean managed worktree in a temporary Git repository. Restart the daemon, find the task by search and read history. Verify the directory stays absent until Restore, then check the path, branch, committed files and prior messages.
2. Exercise cancellation, changed files after preview and confirmed deletion using disposable files. Verify no uncommitted file is discarded without matching confirmation.
3. Cover missing branches, conflicting paths, repeated restore, external folders, multiple conversations, imported history and existing archived records. Verify unrelated chats remain unchanged.
4. Check the fixed footer placement, search, back navigation, read-only history and both restore actions at phone and desktop widths. Verify keyboard access and errors.
5. Run pnpm build, pnpm typecheck and pnpm test. Keep TypeScript changes and Vitest coverage alongside the existing web sidebar, daemon worktree service and shared protocol.

## Boundaries

No automatic resume, new retention policy, permanent chat deletion flow or recovery of discarded uncommitted files. Existing archive safety and access controls still apply.
