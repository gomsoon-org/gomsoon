export interface Guide {
  slug: string;
  group: string;
  title: string;
  intro: string;
  sections: { title: string; steps: string[]; note?: string }[];
}

export const guides: Guide[] = [
  {
    slug: "", group: "Getting started", title: "Your first chat",
    intro: "Run an AI coding agent in a folder on your Mac, then inspect the diff to see what changed.",
    sections: [
      {title: "Set up your Mac", steps: [
        "Use an Apple silicon Mac running macOS 13 or later. Install and sign in to at least one CLI: Claude Code, Codex, Antigravity or Gemini CLI.",
        "Open the Gomsoon disk image and drag the app to Applications. Launch it and open Settings → Providers & Accounts to check your sign-in."
      ]},
      {title: "Start with a small task", steps: [
        "Choose Add workspace folder and select a project. Click + next to the project to start a draft.",
        "Check the AI and permissions below the message box. Use Plan where available for a read-only first task. Other modes may edit files without asking. In a Git repository, keep New worktree for a separate checkout or choose Main folder to work in place.",
        "Try “Find the test command in this project and explain what it runs. Don’t edit any files.” Review any command before granting permission."
      ], note: "A draft creates no worktree until you send the first message. For a first edit, ask the agent to fix a typo and inspect the diff."}
    ]
  },
  {
    slug: "accounts", group: "Accounts", title: "Account order",
    intro: "Choose which account Gomsoon tries first and what happens when it hits a limit.",
    sections: [
      {title: "Set the order", steps: [
        "On your Mac, open Settings → Providers & Accounts. Choose a provider such as Claude Code.",
        "Use Scan default CLI if the default login is missing. To add another login, choose Add Claude account or the equivalent for your provider. Check your plan allows multiple accounts first.",
        "Drag accounts into priority order. Look for Next to run. In the sidebar, use Account order to override the order for a workspace. Git worktrees share the repository’s order."
      ], note: "Example: Work hits its limit while fixing a test. With automatic switching enabled, Gomsoon tries Personal next. Use default order removes the workspace override."},
      {title: "When all accounts hit a limit", steps: [
        "Check Auto-fallback on quota limit and Wait & auto-resume when all exhausted. Both start on for each provider. Turning off fallback limits retries to the first enabled account.",
        "Gomsoon waits for the earliest eligible reset. If the reset time is unknown, it retries after an hour. Cancel stops the wait. If every sign-in has expired, sign in again."
      ], note: "A switch can start a new session. Antigravity carries recent context and partial progress forward. A missing model can stop the task."}
    ]
  },
  {
    slug: "usage", group: "Accounts", title: "Usage history",
    intro: "See how much quota remains, pin the limits you care about and compare accounts over time.",
    sections: [
      {title: "Check a limit", steps: [
        "Select the percentages above Projects. Choose Remaining or Used and open an account card for model limits and reset times.",
        "Refresh one card or use Refresh at the top to check every account. Pin individual limits for the sidebar."
      ], note: "Reordering usage cards only changes the display. Change account priority in Providers & Accounts."},
      {title: "Read the forecast", steps: [
        "Open History and compare limits over the same window length. Select a series to hide it.",
        "Look for “May run out” when recent usage suggests you’ll hit the limit before reset. A reset or a long gap breaks the trend."
      ], note: "Missing readings stay unavailable. Claude Code and Gemini CLI need a compatible English quota screen. A forecast does not switch models or trigger an alert."}
    ]
  },
  {
    slug: "shared-projects", group: "Workspaces", title: "Shared projects",
    intro: "Experimental · Share a project between trusted Macs. Members can read chats and use their own Codex sign-in for shared tasks.",
    sections: [
      {title: "Before you invite anyone", steps: [
        "Arrange a compatible signaling server. There is no default endpoint. Finish any running tasks and quit Gomsoon. If the daemon stays running after quit, use Quit and Stop Daemon. Set GOMSOON_TEAM_SIGNALING_URL to its secure address (for example, wss://team.example.org/signal) in the launch environment of both desktop apps, then start Gomsoon.",
        "Keep the host Mac awake and online. The Macs need a direct connection. The signaling service sets up the connection but cannot relay project files if it fails.",
        "Finish private tasks and pause automations. Select Share… and review files, command output, attachments and chat history, including archived conversations. Sharing includes future chats and worktrees."
      ], note: "Only share with people you trust. History can contain secrets. Members can save permitted files, and ending access cannot recall those copies."},
      {title: "Connect the two Macs", steps: [
        "After reviewing the scope, confirm and choose Start sharing. The host may need to download a Linux image.",
        "Under Manage members, choose Invite another member and Copy link. Send it privately. The link works once and expires after 24 hours.",
        "On the second Mac, open the invitation, enter your name and choose Request access. Compare the six digits over a separate channel. The owner should approve only a matching request."
      ]},
      {title: "Run a task together", steps: [
        "Choose Open team chat. Reading does not require a provider login. To run a task, open Your account and read the sign-in notice.",
        "The host administrator can access this sign-in. Only if you trust them, choose I trust this host when prompted, then Sign in to Codex and follow the browser prompt. You’ll need to sign in again after a host restart.",
        "Shared tasks run in Linux without macOS tools. Changes can apply automatically to the host. Review conflicting changes with the owner. If you hit a usage limit, retry after reset or cancel the task."
      ], note: "The personal account order and automatic retry settings described elsewhere apply to private work. Shared tasks currently use Codex."}
    ]
  },
  {
    slug: "agents", group: "Workspaces", title: "Agents and branches",
    intro: "Run tasks on separate branches or ask one agent to send work to another and report back.",
    sections: [
      {title: "Separate two changes", steps: [
        "Start two chats from the same Git project. Select New worktree in each before sending. Each gets a separate checkout.",
        "Review the branch diff and use the terminal in the corresponding workspace. Check the archive preview before removing a checkout."
      ], note: "Use .worktreeinclude to copy selected ignored files. Review setup and cleanup commands in gomsoon.json before you approve them."},
      {title: "Ask another agent to review", steps: [
        "In a private chat, try “Ask a Codex agent to review this diff without editing files. Summarize the findings here.” Make sure Codex is signed in first.",
        "Follow the child chat or wait for its report in the original chat. The initiating agent receives updates when the other agent finishes, fails or needs input."
      ], note: "For a different AI in the same chat, change the AI below the composer. The next message uses that AI with conversation history and excerpts of tool results."}
    ]
  },
  {
    slug: "chats", group: "Workspaces", title: "Find and resume chats",
    intro: "Bring existing CLI work into Gomsoon, find a conversation or continue in a fresh chat.",
    sections: [
      {title: "Find work you started elsewhere", steps: [
        "Open Settings → Import CLI sessions to scan active Claude Code, Codex and Antigravity sessions. Archived sessions are excluded.",
        "Press Command K to find projects, messages, chats, actions and settings. Use Show archived for chats you archived in Gomsoon."
      ]},
      {title: "Redirect a running task", steps: [
        "Use Steer to send a correction now. Queue saves a follow-up for later. On Android, Enter adds a line.",
        "For a fresh chat in the same checkout, send /handoff alone in an idle, independent private project chat with an existing conversation. Finish pending approvals and queued work first."
      ], note: "The next chat gets a numbered title. The original is archived only after the receiving chat starts work and the original remains unchanged."},
      {title: "Rewind carefully", steps: [
        "When the chat is idle, hover over your message and choose Rewind to here if a restore point exists. Review the confirmation before continuing.",
        "For Codex app-server, only the conversation rewinds. Use Undo rewind before sending the next message to reverse it."
      ], note: "Claude Code can also restore checkpointed files, overwriting manual edits. Gomsoon cannot undo that file restore."}
    ]
  },
  {
    slug: "android", group: "Devices", title: "Pair an Android phone",
    intro: "Connect an Android 7 or newer phone to your Mac to review changes, approve commands and open files.",
    sections: [
      {title: "Pair once", steps: [
        "Install the Android APK and keep Android System WebView up to date. Open Settings → Remote access on the Mac.",
        "Select Pair with Mac on Android, scan the QR code and confirm. Keep the Mac awake and connected while you work."
      ]},
      {title: "Read a file or answer an alert", steps: [
        "Tap a file link in a private reply to preview supported files up to 50 MiB. Use Back to return to the chat. Shared chats do not offer this file access.",
        "Opt in after pairing or open Notifications on this phone. Allow Android notifications and enable Finished if you want completion alerts. Tap an alert to open its chat."
      ], note: "Push requires Google Play services and a build configured for push. While you’re active on the Mac, an alert may wait a minute before reaching the phone."}
    ]
  },
  {
    slug: "schedules", group: "Automation", title: "Scheduled runs",
    intro: "Set up a recurring job and inspect its results without mixing separate runs into one chat.",
    sections: [
      {title: "Schedule a test report", steps: [
        "Open Schedules, choose a folder and enter a prompt such as “Run the unit tests and summarize failures.”",
        "Choose the provider, model and access mode. Set a time zone and recurrence, then check the upcoming times before saving.",
        "Keep the Mac awake and the daemon running. Open a run in Schedules to see its chat or find out why it stopped."
      ], note: "Full access can run commands without permission prompts. Give unattended jobs only the access they need."}
    ]
  },
  {
    slug: "plugins", group: "Automation", title: "Install a plugin",
    intro: "Extend Gomsoon with agent tools, screens and commands from a local folder or GitHub repository.",
    sections: [
      {title: "Check the source first", steps: [
        "Review the code and setup commands. Plugins run with your access and can run setup commands during installation.",
        "In Settings, open Plugins and choose a local folder or GitHub repository. Check the installed version before using it.",
        "Review changes before updating. A GitHub plugin stays at the installed commit until you update it."
      ]}
    ]
  },
  {
    slug: "help", group: "Help", title: "Troubleshooting",
    intro: "Diagnose missing accounts, stalled work, connection problems and alerts that never arrived.",
    sections: [
      {title: "A task stopped", steps: [
        "Check Needs you for an approval or a question. If an account needs a new login, sign in on the host Mac.",
        "Check whether the selected model is available on the next account. If you stopped a task, resume queued messages when ready."
      ]},
      {title: "A device cannot connect", steps: [
        "For Android, check that the host is awake and Remote access is enabled. Check notification permissions separately on each device.",
        "For shared projects, check the signaling address on both Macs and direct network connectivity. Phone pairing cannot connect a second Mac."
      ]}
    ]
  }
];

export const guidePath = (slug: string) => slug ? `/docs/${slug}/` : "/docs/";
