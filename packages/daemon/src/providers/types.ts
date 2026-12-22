import type {
  AgentProfile,
  DaemonConfig,
  ModelDescriptor,
  ProviderId,
} from "@gomsoon/protocol";

export interface ProviderDiscoveryOptions {
  config: DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
}

export interface ProviderDiscoveryResult {
  binaryPath: string;
  models: ModelDescriptor[];
}

export interface BuildProviderLaunchOptions {
  config: DaemonConfig;
  profile?: AgentProfile;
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
  provider: ProviderId;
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

export interface ProviderAdapter {
  readonly id: ProviderId;
  discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult>;
  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec;
  dispose?(): Promise<void>;
}
