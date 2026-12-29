import type {
  AccountKind,
  AgentProfile,
  ChatToolCall,
  DaemonConfig,
  ModelDescriptor,
  ChatSessionProvider,
} from "@gomsoon/protocol";

export interface ProviderAccountLaunchOverride {
  accountId: string;
  kind: AccountKind;
  env: Record<string, string>;
  unsetEnv: readonly string[];
  unsetEnvPrefixes?: readonly string[];
  /** Account home of agy commands. Chat turns name it through --gemini-dir and run in the user's HOME. */
  agyHome?: string;
  /** Home of the default login, when it is not the HOME the daemon runs with. */
  customUserHome?: string;
}

export interface ProviderDiscoveryOptions {
  config: DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  /** List the models of this account instead of the CLI's default login. */
  account?: ProviderAccountLaunchOverride;
}

export interface ProviderDiscoveryResult {
  attachmentSupport?: "none" | "images" | "files";
  binaryPath: string;
  models: ModelDescriptor[];
}

export interface BuildProviderLaunchOptions {
  config: DaemonConfig;
  profile?: AgentProfile;
  account?: ProviderAccountLaunchOverride;
  model?: string;
  modeId?: string;
  reasoningEffort?: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  configuredDeveloperInstructions?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export type SystemPromptDelivery =
  | "cli_flag"
  | "developer_instructions"
  | "prepend_first_prompt";

export interface ProviderLaunchSpec {
  provider: ChatSessionProvider;
  accountId?: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  model?: string;
  modeId?: string;
  reasoningEffort?: string;
  composedSystemPrompt?: string;
  supportsAppendSystemPrompt: boolean;
  systemPromptDelivery: SystemPromptDelivery;
  profileId?: string;
  protocolParams?: Record<string, unknown>;
}

export interface ProviderPrompt {
  sessionId: string;
  directory: string;
  prompt: string;
  model?: string;
}

export interface ProviderCallbacks {
  signal: AbortSignal;
  write(text: string): void;
  requestPermission(tool: string, input: Record<string, unknown>): Promise<boolean>;
}

export interface ProviderAdapter {
  runTurn?(prompt: ProviderPrompt, callbacks: ProviderCallbacks): Promise<void>;
  readonly id: ChatSessionProvider;
  readonly displayName?: string;
  discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult>;
  /** For an agent the catalog lists: whether its CLI is on the host. Absent means it is not checked. */
  isInstalled?(options: Pick<ProviderDiscoveryOptions, "config" | "baseEnv">): Promise<boolean>;
  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec;
  dispose?(): Promise<void>;
}

export interface NativeTurn {
  cwd: string;
  nativeId?: string;
  signal: AbortSignal;
  timeoutMs: number;
  interruptGraceMs: number;
  prompt: string;
  compact?: () => void;
  usage?: (used: number, window: number) => void;
  opened: (id: string) => void;
  append: (text: string) => void;
  tool: (call: Pick<ChatToolCall, "id" | "name" | "status">) => void;
  approve: (tool: string, args: string, requirement: unknown) => Promise<boolean>;
}
