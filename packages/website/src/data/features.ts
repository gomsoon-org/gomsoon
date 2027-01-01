export interface Feature {
  id: string;
  title: string;
  text: string;
  points: string[];
}

/** Every claim here follows docs/SPEC.md. */
export const FEATURES: Feature[] = [
  {
    id: "limits",
    title: "Accounts and limits",
    text: "Add accounts for Claude Code, Codex, Antigravity or Gemini CLI and choose their order. When one runs out of quota, the chat continues on the next.",
    points: [
      "Set a different order for each workspace. Worktrees share their repository’s order.",
      "Pin limits to the sidebar and check Usage history for a forecast when recent readings show you may run out before reset.",
      "An expired sign-in moves the chat on too.",
      "When every account is used up, the chat waits for the first reset and then continues.",
      "You can turn off switching or waiting for each provider.",
      "If the next account does not have the model you chose, the chat stops and tells you instead of switching models.",
      "Antigravity uses your default login and any personal Google accounts you add. A new session carries over recent messages and work in progress when you switch accounts.",
    ],
  },
  {
    id: "phone",
    title: "Your phone",
    text: "Scan a QR code once. The Android app then shows the chats, changes and terminals of your Mac, and you can start work from it too.",
    points: [
      "The connection is end-to-end encrypted. The relay in between cannot read it.",
      "Answer permission requests, read diffs and use a terminal.",
      "Open Activity to see which chat is using a device, simulator, browser tab or Mac input. Select the chat to return to it.",
      "Schedules, worktrees and plugins work from the phone as well.",
      "Accounts, API keys and pairing stay on the Mac.",
      "Opt in to notifications on supported Android phones. Tap an alert to open its chat.",
      "Share text, links and photos from other Android apps into a chat draft.",
    ],
  },
  {
    id: "worktrees",
    title: "A folder for every branch",
    text: "A workspace can be a git worktree, so several agents work on one repository without touching each other’s files.",
    points: [
      "The sidebar shows each repository once, with its branches and their chats.",
      "Ignored files you list in .worktreeinclude are copied into a new worktree.",
      "Setup commands in gomsoon.json run after you allow them.",
      "Before it deletes a worktree, Gomsoon lists uncommitted files and unpushed commits. Ignored files go with the folder. The branch stays.",
      "Fork any chat at a past message into its own workspace and history without interrupting the original work.",
    ],
  },
  {
    id: "agents",
    title: "Agents that start agents",
    text: "In private chats, agents get tools to start and follow other agents, even on another provider. It hears back when one finishes, fails or needs an answer.",
    points: [
      "A new agent gets the same access mode as the one that started it, or a stricter one. Agent tools run outside the Codex sandbox.",
      "In Codex, Gomsoon asks before these tools make changes unless the chat has Full access.",
      "In the same workspace, the sidebar shows the new chat under the one that started it.",
      "You can turn the tools off.",
    ],
  },
  {
    id: "schedules",
    title: "Schedules",
    text: "Save a prompt with a folder, a model and a time. Each run is a new chat, and the history keeps its start, end and result.",
    points: [
      "Pick a common pattern or write a cron expression, in the time zone you want.",
      "Set a limit on the number of runs, or an end date.",
      "Run one now, without waiting for its time.",
      "The Mac app can open at login, so schedules run without an open window.",
    ],
  },
  {
    id: "changes",
    title: "Changes and terminal",
    text: "See what changed in the workspace and use a terminal, in the same view as the chat.",
    points: [
      "Compare uncommitted changes, or the whole branch.",
      "A terminal keeps running when you move from the Mac to the phone.",
      "Send images and files with a message.",
    ],
  },
  {
    id: "control",
    title: "Switch AI in the middle of a chat",
    text: "Pick another AI under the message box and keep going. It gets the conversation so far.",
    points: [
      "Steer a running task or queue the next request. Use /handoff in an idle, independent project chat to start a new chat in the same checkout.",
      "Choose the AI, model, effort and available speeds in one panel.",
      "Switch while a reply is running, and the next message goes to the new AI.",
      "A new chat starts with the model you used last.",
      "Select text in a reply to ask a side question while the main chat keeps running, then quote the answer you want back into your draft.",
    ],
  },
  {
    id: "notifications",
    title: "Notifications on Mac and Android",
    text: "The Mac tells you when an agent fails or waits for permission. Pick the notification to open its chat.",
    points: [
      "You can add one for finished work.",
      "You get none for a chat that is already on your screen.",
      "A chat you started can send you a message of its own.",
    ],
  },
  {
    id: "import",
    title: "Your old chats",
    text: "Import the open sessions of Claude Code, Codex and Antigravity in one step, and continue them here.",
    points: [
      "Each one goes under its own project folder.",
      "Send a message, and the same session continues.",
      "Sessions you archived are left out.",
    ],
  },
  {
    id: "find",
    title: "Finding things",
    text: "Press Command K to find projects, chats and messages, run an action or open a setting.",
    points: [
      "Pin the chats you use most, and put projects in your own order.",
      "The sidebar has the same order on the Mac and the phone.",
      "Change the keyboard shortcuts in Settings.",
    ],
  },
  {
    id: "plugins",
    title: "Plugins",
    text: "Find agent tools, screens, cards and commands in the plugin marketplace. You can also install a plugin from a folder or GitHub, or write your own in TypeScript.",
    points: [
      "Plugins are off until you install one in the app or turn them on.",
      "Marketplace plugins stay at the version you install unless you update them or turn on automatic updates.",
      "A plugin runs with your access and is not in a sandbox. Its setup commands run when you install it, so install only ones you trust.",
    ],
  },
];
