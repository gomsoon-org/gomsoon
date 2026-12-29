export const REPO = "https://github.com/gomsoon-org/gomsoon";

export const DESCRIPTION =
  "Run coding agents on your Mac. Review a diff, approve a command or reply in the same chat from your Android phone.";

export interface Release {
  version: string;
  date: string;
  summary: string;
  changes: string[];
}

/** Newest first. The first entry decides the download links. */
export const RELEASES: Release[] = [
  {
    version: "0.2.7",
    date: "2026-12-29",
    summary: "Choose a response speed for each chat and inspect photos before sending them.",
    changes: [
      "Choose Speed in a private chat when the Claude Code or Codex model supports it.",
      "Open a photo in your draft and zoom in to check the details.",
    ],
  },
  {
    version: "0.2.5",
    date: "2026-12-29",
    summary: "Run Pi on your Mac.",
    changes: ["Set up the pi CLI on your Mac before starting a chat."],
  },
  {
    version: "0.2.4",
    date: "2026-12-29",
    summary: "Connect Oh My Pi.",
    changes: ["Run omp on your Mac to configure Oh My Pi."],
  },
  {
    version: "0.2.3",
    date: "2026-12-29",
    summary: "Open shared chats from the same Mac sidebar as your personal projects.",
    changes: [
      "Look for the people icon next to projects you share or have joined.",
      "Select a chat to open it, or click + beside a shared project to start a team draft.",
      "Use the project menu to manage sharing.",
    ],
  },
  {
    version: "0.1.96",
    date: "2026-12-29",
    summary: "Experimental sharing connects two Macs directly with built-in connection setup.",
    changes: [
      "The Macs can use different networks.",
      "On a new project shared with readers, the owner can keep using regular desktop chats.",
      "Readers see completed messages, attachments and command output.",
    ],
  },
  {
    version: "0.1.82",
    date: "2026-12-29",
    summary: "See more of the conversation when you chat on a phone.",
    changes: [
      "One compact header on phones, with a menu for Diff, Terminal, search, account and team access.",
      "Model, permission, context and send controls share one row under the message.",
      "Queue and Steer appear only when there is a message to send.",
    ],
  },
  {
    version: "0.1.81",
    date: "2026-12-29",
    summary: "Persist unsent prompt drafts across restarts, show live thoughts and plans in the chat timeline, and share home with extra Antigravity logins.",
    changes: [
      "Share the user home directory with additional Antigravity account logins.",
      "Keep unsent prompt drafts across app restarts and give composer siblings unique React keys.",
      "Display live status banners, thoughts, and plans directly in the chat timeline.",
      "Integrate GitHub Copilot and Mistral Vibe providers over ACP.",
    ],
  },
  {
    version: "0.1.61",
    date: "2026-12-28",
    summary: "Check the identity of shared worktrees before reusing an approval.",
    changes: ["Route shared tasks to a registered runner. Shared projects continue to use Codex."],
  },
  {
    version: "0.1.60",
    date: "2026-12-28",
    summary: "See the chat title and destination as you drag between projects.",
    changes: [],
  },
  {
    version: "0.1.59",
    date: "2026-12-28",
    summary: "Find projects in search and prevent duplicate archive previews.",
    changes: [],
  },
  {
    version: "0.1.57",
    date: "2026-12-28",
    summary: "Hand off an idle project chat to a new conversation in the same checkout. Keep shared projects online with the background daemon.",
    changes: [],
  },
  {
    version: "0.1.55",
    date: "2026-12-28",
    summary: "Keep a Codex child task from ending its parent’s turn.",
    changes: [],
  },
  {
    version: "0.1.53",
    date: "2026-12-28",
    summary: "Keep project destinations visible while dragging chats.",
    changes: [],
  },
  {
    version: "0.1.52",
    date: "2026-12-28",
    summary: "Refresh one usage card at a time and open links across agent reply formats.",
    changes: [],
  },
  {
    version: "0.1.50",
    date: "2026-12-27",
    summary: "Recognize Antigravity account verification errors and run the daemon separately from the desktop window.",
    changes: [],
  },
  {
    version: "0.1.47",
    date: "2026-12-27",
    summary: "Scroll to the latest message when sending a prompt.",
    changes: [],
  },
  {
    version: "0.1.46",
    date: "2026-12-27",
    summary: "Restart Gomsoon from the Mac app menu.",
    changes: [],
  },
  {
    version: "0.1.45",
    date: "2026-12-27",
    summary: "Open local file links in Markdown replies.",
    changes: [],
  },
  {
    version: "0.1.43",
    date: "2026-12-27",
    summary: "Import CLI sessions from Settings and expose provider modes to plugins.",
    changes: [],
  },
  {
    version: "0.1.41",
    date: "2026-12-27",
    summary: "Search across chats and find text within a conversation.",
    changes: [],
  },
  {
    version: "0.1.39",
    date: "2026-12-27",
    summary: "Open supported files from private replies on paired devices.",
    changes: [],
  },
  {
    version: "0.1.38",
    date: "2026-12-27",
    summary: "Improve suggestions and reduce flashing at startup on Android.",
    changes: [],
  },
  {
    version: "0.1.37",
    date: "2026-12-27",
    summary: "Use Enter for a new line on your phone.",
    changes: [
      "Press Enter to add a line even when suggestions are open. Tap Send to submit your message. Desktop shortcuts stay the same.",
      "Keep the send and attachment controls in reach when the keyboard opens on a small screen.",
      "See permissions from least to most access. Answered questions and questions from earlier turns no longer appear as pending.",
    ],
  },
  {
    version: "0.1.32",
    date: "2026-12-27",
    summary: "Choose local projects with the macOS folder picker.",
    changes: [
      "Choose Browse folders… on Mac to open the system folder picker. Recent projects stay in Gomsoon. Mobile and remote sessions still browse the connected computer.",
    ],
  },
  {
    version: "0.1.29",
    date: "2026-12-27",
    summary: "Compare account limits before you pick a model.",
    changes: [
      "See remaining percentages above Projects and in the model picker. Open Usage to pin individual limits, reorder accounts or switch to percentages used.",
      "Check reset times and compare up to 90 days of local history. Personal agents can read current limits without account names.",
      "Mac downloads now require Apple silicon.",
    ],
  },
  {
    version: "0.1.24",
    date: "2026-12-27",
    summary: "Open links in bold and italic chat text.",
    changes: [
      "Links in bold or italic text now work in chat. On Mac, you can open local documents from personal chats. Shared chats still show local paths without opening files.",
    ],
  },
  {
    version: "0.1.20",
    date: "2026-12-27",
    summary: "Archive individual chats and remove projects from the sidebar.",
    changes: [
      "Choose Archive in any chat menu. On a Mac, hover over the chat and click the arrow beside the menu.",
      "Undo for ten seconds or restore a chat later from Show archived. Restoring a chat does not restart a stopped task.",
      "Review affected chats and worktrees before removing a project. Gomsoon keeps your original folder and branches.",
    ],
  },
  {
    version: "0.1.19",
    date: "2026-12-27",
    summary: "Find your prompts faster in long chats.",
    changes: [
      "Messages you send appear in blue bubbles on the right on both Mac and Android. Replies and tool output stay on the left.",
    ],
  },
  {
    version: "0.1.18",
    date: "2026-12-27",
    summary: "Pick skills and files, start in a new worktree and steer a running chat.",
    changes: [
      "Type / for skills and custom commands or @ for file paths. Add several skills to one message. The message box grows as you type.",
      "Find recent projects or browse folders on your Mac. When you add a Git repository, the first message creates a worktree unless you choose Main folder.",
      "Expand the activity summary to see commands. Failures and approval requests stay visible. The sidebar now recognizes more unanswered questions.",
      "Send instructions during a supported turn or queue a follow-up. Paired devices share the queue.",
      "Chats get a title from the first task. On upgrade, Gomsoon can rename older chats that still show a first-message preview. Naming sends up to 8,000 characters of the first task to the configured provider and uses your account allowance.",
    ],
  },
  {
    version: "0.1.14",
    date: "2026-12-27",
    summary: "See which chats need your attention in the sidebar.",
    changes: [
      "Look for a spinning ring when a chat is running and a dashed ring when it is waiting for background work or a quota reset.",
      "Needs you highlights approval requests and likely questions. Failed marks errors and interrupted work.",
      "Open a chat marked Done to clear its unread status across connected devices. Chats you have read or stopped show Idle.",
    ],
  },
  {
    version: "0.1.13",
    date: "2026-12-27",
    summary: "Resize the left sidebar on your Mac.",
    changes: [
      "Drag the right edge of the sidebar to see longer chat titles or give the conversation more room.",
      "Gomsoon remembers the width across projects and restarts. Double-click the edge to restore the default width.",
    ],
  },
  {
    version: "0.1.12",
    date: "2026-12-27",
    summary: "Choose where a chat runs and resume interrupted work.",
    changes: [
      "Find chats under each repository. When you send the first message, choose the main folder or a new worktree.",
      "Resume interrupted chats when Gomsoon restarts, or turn off automatic recovery and choose which chats to resume.",
      "Try experimental workspace sharing between Macs using built-in connection setup. The host Mac must stay online.",
    ],
  },
  {
    version: "0.1.10",
    date: "2026-12-27",
    summary: "Open local files and folders from chat on your Mac.",
    changes: [
      "Click a link to open an HTML mockup, PDF, image or document in its default app. Gomsoon shows unsupported files in Finder.",
      "Links keep their destination even when the path includes spaces or parentheses inside angle brackets.",
      "On your phone or in a browser, copy the Mac path from the message.",
    ],
  },
  {
    version: "0.1.9",
    date: "2026-12-27",
    summary: "Switch to another AI in the middle of a chat.",
    changes: [
      "Pick another AI, model and effort in one panel under the message box. The new AI gets the conversation so far.",
      "Switch while a reply is running, and your next message goes to the new AI.",
      "Update the Mac and the phone together. An older phone app cannot open some chats from this version.",
    ],
  },
  {
    version: "0.1.8",
    date: "2026-12-26",
    summary: "Drag chats into and out of Pinned.",
    changes: [
      "Drag a chat into Pinned to keep it handy. It stays in its project or Recents with a pin next to it.",
      "Drag a pinned chat to a project or Recents to move it and unpin it in one step.",
    ],
  },
  {
    version: "0.1.7",
    date: "2026-12-26",
    summary: "Delete a chat and keep its files.",
    changes: [
      "Choose Delete chat… from a chat’s menu, even after archiving it. Confirming stops any running task first.",
      "Files stay in place by default. Only a verified private folder created for that chat can move to Trash. Project files and shared folders stay in place.",
      "Deleted imports stay hidden in Gomsoon without changing the original conversations in the source app.",
    ],
  },
  {
    version: "0.1.6",
    date: "2026-12-26",
    summary: "Start a chat without a project and organize it later.",
    changes: [
      "Choose New chat and find the conversation in Recents below Projects.",
      "Drag a chat to a new or existing project or back to Recents. In manual order, drag past the top or bottom of the list to move it.",
      "Moving keeps the conversation and leaves files in place. Future messages use the project folder, even after you return to Recents.",
    ],
  },
  {
    version: "0.1.5",
    date: "2026-12-26",
    summary: "Switch between personal Google accounts in Antigravity.",
    changes: [
      "Add accounts in Providers & Accounts and choose their order. When a login expires or runs out of quota, the next account gets the recent conversation and work in progress.",
      "Provider lists now show Claude Code, Codex, Antigravity and Gemini CLI in that order.",
      "Switch between worktree setup output and a shell. Gomsoon keeps setup errors visible and waits for plugin tools to finish before deleting a worktree.",
    ],
  },
  {
    version: "0.1.4",
    date: "2026-12-26",
    summary: "Run cleanup commands before deleting a worktree.",
    changes: [
      "Add worktree.teardown commands to gomsoon.json to stop local services. Choose whether to run them or skip cleanup when you delete the folder.",
      "Agents run only cleanup commands you approved as a list for that repository. If cleanup fails, the folder stays until you decide what to do.",
    ],
  },
  {
    version: "0.1.3",
    date: "2026-12-26",
    summary: "Your first chat can name a new worktree branch.",
    changes: [
      "Leave the branch name blank to start with an adjective and a capital city. Gomsoon asks the same account for a name based on your first message. It keeps names you type and leaves the folder in place.",
      "In Codex Auto mode, Gomsoon asks before its built-in agent tools make changes outside the sandbox.",
      "Imported Antigravity chats show what you typed without the extra metadata.",
    ],
  },
  {
    version: "0.1.2",
    date: "2026-12-25",
    summary: "Choose an account order for each workspace and get notifications on your Android phone.",
    changes: [
      "Set the order of accounts for each provider in a workspace. A repository and its worktrees share that order.",
      "Turn on notifications after pairing your phone. Tap a notification to open its chat.",
      "When a relay route is full, the relay makes room for a new connection by removing stale clients.",
    ],
  },
  {
    version: "0.1.1",
    date: "2026-12-25",
    summary: "Better chats and terminals on a paired phone, above all on a slow connection.",
    changes: [
      "Scroll up on the phone to load older messages, back to the start of the chat.",
      "A reply that was cut off because Gomsoon stopped now says so, and a message that never ran is no longer reported as sent.",
      "The phone shows when a chat waits for quota, and lets you cancel the wait.",
      "A terminal open on the Mac and the phone takes the size of the device you use.",
      "On a slow connection the open chat loads first, and busy terminals no longer send their whole history again and again.",
      "Gomsoon says when schedules cannot be loaded.",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-12-25",
    summary: "The first public release, for Mac and Android.",
    changes: [
      "Chat with Claude Code, Codex, Gemini CLI and Antigravity, using the command line tools and accounts you already have.",
      "Pair your phone by scanning a QR code. The connection is end-to-end encrypted.",
      "Read diffs, answer permission requests and use a terminal, on the Mac or the phone.",
      "Send images and files to an agent.",
      "Choose the model and access mode for each chat, and the effort for Claude Code and Codex.",
      "Add several subscription accounts for Claude Code, Codex or Gemini CLI. When one runs out of quota, the chat continues on the next.",
      "Give each branch its own workspace with git worktrees.",
      "Run agents on a schedule, and let agents start other agents.",
      "Get a notification on the Mac when an agent needs you.",
      "Add tools, screens and cards with plugins.",
    ],
  },
];

export const LATEST = RELEASES[0]!;

const asset = (name: string) =>
  `${REPO}/releases/download/v${LATEST.version}/Gomsoon-${LATEST.version}-${name}`;

export const DOWNLOADS = {
  appleSilicon: asset("arm64.dmg"),
  android: asset("android.apk"),
};

export const SPECS: [string, string][] = [
  ["Mac", "Apple silicon and macOS 13 or later"],
  ["Phone", "Android 7 or later"],
  ["Agents", "Claude Code, Codex, Antigravity and Gemini CLI, with your own accounts"],
  ["Where agents run", "On your Mac, which has to stay awake"],
  ["Phone connection", "End-to-end encrypted, paired with a QR code"],
  ["License", "Apache 2.0, source on GitHub"],
  ["Price", "Free. You pay only for the AI plans you use"],
];

export const FAQ: { q: string; a: string }[] = [
  {
    q: "What is Gomsoon?",
    a: "Gomsoon is a free, open source app for Mac and Android that runs AI coding agents. Claude Code, Codex, Antigravity and Gemini CLI work side by side on your Mac, and you follow and answer them from the Mac or from your phone.",
  },
  {
    q: "Can I share a project with a teammate?",
    a: "Experimental sharing connects two Macs directly with built-in connection setup. Shared tasks use Codex on Linux. The host chooses who can run tasks. Those tasks use the host’s plan.",
  },
  {
    q: "What happens when an account reaches its limit?",
    a: "In private chats, Gomsoon tries the next account in the order you set. When every account is used up, Gomsoon waits for the first one to reset and then continues. You can turn switching and waiting on or off separately for each provider. Shared tasks need a manual retry after reset.",
  },
  {
    q: "Do I need new accounts or API keys?",
    a: "No. Gomsoon uses the command line tools you already have, with the accounts you signed in to there. Install and sign in to the ones you want first. If you plan to use several accounts with one provider, check that its terms allow it.",
  },
  {
    q: "Does my Mac need to stay awake?",
    a: "Yes. Keep your Mac awake and connected while agents run, including when you use Android.",
  },
  {
    q: "Is there an iPhone, Windows or Linux app?",
    a: "Not yet. Gomsoon runs on macOS 13 or later and Android 7 or later. Windows, Linux and the App Store are on the list for later.",
  },
  {
    q: "Where does my code go?",
    a: "Private work runs on your Mac. If you share a project, members can read history and save permitted files. Each agent talks to its own AI provider, just as it does in a terminal. What passes between the Mac and the phone is end-to-end encrypted, and the relay in between cannot read it.",
  },
  {
    q: "Does my phone get notifications?",
    a: "Yes, on supported Android builds with Google Play services. Opt in after pairing and allow notifications on the phone. Turn on Finished separately for completion alerts.",
  },
  {
    q: "Is it safe to install a plugin?",
    a: "Install only plugins you trust. A plugin runs with your access to files, programs and the network, and Gomsoon does not put it in a sandbox. Its setup commands run when you install it. Plugins are off until you install one in the app or turn them on.",
  },
  {
    q: "What does it cost?",
    a: "Gomsoon is free, and its source code is on GitHub under the Apache 2.0 license. You pay only for the AI plans you use with it.",
  },
];
