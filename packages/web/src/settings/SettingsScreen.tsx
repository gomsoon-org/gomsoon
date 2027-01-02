import { MacComputers } from "../MacComputers";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  isSensitiveEnvEntry,
  type AgentProfile,
  type ImportAllActiveSessionsResponse,
  type PairedDevice,
  type ProviderCatalogSnapshot,
  type ProviderId,
  type ChatSessionProvider,
  type RedactedDaemonConfig,
  type RelayStatusSnapshot,
  type SidebarState,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  deleteAgentProfile,
  fetchAgentProfiles,
  fetchDaemonConfig,
  fetchProviders,
  fetchSidebarState,
  getActiveRemoteHost,
  isNativeMobileRuntime,
  patchDaemonConfig,
  patchSidebarState,
  refreshProviders,
  revealProviderEnv,
  subscribeRemoteHost,
  upsertAgentProfile,
} from "../api";
import { providerName } from "../lib/provider-labels";
import { catalogProviders } from "../lib/providers";
import { ProvidersAccounts } from "../accounts/ProvidersAccounts";
import { AgentCatalogPanel } from "./AgentCatalogPanel";
import { CliUpdatesSection } from "./CliUpdatesSection";
import { CustomAgentsPanel } from "./CustomAgentsPanel";
import type { AccountsStore } from "../accounts/accounts-store";
import { LoginItemRow } from "./LoginItemRow";
import { KeepRunningRow } from "./KeepRunningRow";
import { WebLinksRow } from "./WebLinksRow";
import { NotificationSettings } from "../notifications/NotificationSettings";
import { PhoneNotificationSettings } from "../notifications/PhoneNotificationSettings";
import { thisPhone } from "../notifications/this-phone";
import { useNotificationSound } from "../notifications/sound";
import { PluginsSettings } from "../plugins/PluginsSettings";
import { SafetySettings } from "./SafetySettings";
import { MessageSettings } from "./MessageSettings";
import { ShortcutsSettings } from "../shortcuts/ShortcutsSettings";
import { ToggleSwitch } from "./ToggleSwitch";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "./catalog";
import { ArrowLeftIcon, PlusIcon, RefreshIcon, SearchIcon, SectionIcon } from "./icons";
import { scrollIntoViewAsync } from "./reveal";
import { RemoteAccessSection } from "./RemoteAccessSection";
import { ImportSessionsSection } from "./ImportSessionsSection";
import { forPhone, searchSettings, type SettingsSearchItem } from "./search";
import {
  buildConfigDiffPatch,
  formatCommandOverride,
  normalizeProfileId,
  validateAgentProfileDraft,
  validateDaemonDraft,
  validateEnvKey,
  type DaemonDraftErrors,
} from "./validation";
import "./settings.css";

export interface SettingsJumpTarget {
  section: SettingsSectionId;
  controlId: string | null;
  nonce: number;
}

interface SettingsScreenProps {
  /** Goes up whenever the daemon says plugins changed. */
  pluginsRevision: number;
  settingsItems: readonly SettingsSearchItem[];
  sidebarState: SidebarState;
  workspaces?: readonly WorkspaceRecord[];
  liveConfig: RedactedDaemonConfig | null;
  liveRelayStatus: RelayStatusSnapshot | null;
  livePairedDevices: PairedDevice[] | null;
  accountsStore: AccountsStore;
  jumpTarget: SettingsJumpTarget | null;
  onSidebarStateChange: (next: SidebarState) => void;
  onConfigSynced: (next: RedactedDaemonConfig) => void;
  onBackToWorkspace: () => void;
  onOpenCommandCenter: () => void;
  /** A pairing link read by the camera. */
  onPairingLink: (uri: string) => void;
  onSessionsImported?: (result: ImportAllActiveSessionsResponse) => Promise<void> | void;
  /** The provider list changed here, so the chat pickers need the new one. */
  onProvidersChanged?: (catalogs: ProviderCatalogSnapshot[]) => void;
}

const PROVIDER_META: Record<
  ProviderId,
  { label: string; accent: string; binary: string }
> = {
  claude: { label: "Claude Code", accent: "#e59a4b", binary: "claude" },
  codex: { label: "Codex", accent: "#58b795", binary: "codex" },
  gemini: { label: "Gemini CLI", accent: "#7ea8f8", binary: "gemini" },
  antigravity: { label: "Antigravity", accent: "#34d399", binary: "agy" },
};

/** CLI controls sit inside a disclosure that must be open before a search jump can reach them. */
function isCliControl(controlId: string): boolean {
  return controlId === "ctrl-providers-refresh" || controlId.startsWith("ctrl-provider-");
}

const DEFAULT_SIDEBAR: SidebarState = {
  version: 0,
  projectOrder: [],
  workspaceOrderByProject: {},
  pinnedWorkspaceIds: [],
  workspaceSort: "updated",
  visibility: {
    showArchived: false,
    showEmptyProjects: true,
    compactMode: false,
  },
};

interface ProfileEditorDraft {
  isNew: boolean;
  id: string;
  name: string;
  provider: ChatSessionProvider;
  model: string;
  modeId: string;
  reasoningEffort: string;
  appendSystemPrompt: string;
  notes: string;
}

function profileToDraft(profile: AgentProfile): ProfileEditorDraft {
  return {
    isNew: false,
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    model: profile.model ?? "",
    modeId: profile.modeId ?? "",
    reasoningEffort: profile.reasoningEffort ?? "",
    appendSystemPrompt: profile.appendSystemPrompt ?? "",
    notes: profile.notes ?? "",
  };
}

export function SettingsScreen({
  settingsItems,
  sidebarState,
  workspaces = [],
  liveConfig,
  liveRelayStatus,
  livePairedDevices,
  accountsStore,
  jumpTarget,
  onSidebarStateChange,
  onConfigSynced,
  onBackToWorkspace,
  onOpenCommandCenter,
  onPairingLink,
  onSessionsImported,
  onProvidersChanged,
  pluginsRevision,
}: SettingsScreenProps) {
  const nativeMobile = isNativeMobileRuntime();
  const [section, setSection] = useState<SettingsSectionId>(
    jumpTarget?.section ?? (nativeMobile && !getActiveRemoteHost() ? "remote" : "providers"),
  );
  const [mobilePane, setMobilePane] = useState<"list" | "detail">(
    jumpTarget || (nativeMobile && !getActiveRemoteHost()) ? "detail" : "list",
  );
  // Both settings search and Command Center can jump to the Installed tab.
  const [pluginJump, setPluginJump] = useState(jumpTarget?.section === "plugins" ? jumpTarget : null);
  const [activeProvider, setActiveProvider] = useState<ProviderId>("claude");
  const [agentTab, setAgentTab] = useState<"custom" | "catalog" | null>(
    getActiveRemoteHost() ? "catalog" : null,
  );
  const [cliOpen, setCliOpen] = useState(false);
  // The accounts store only ever holds this machine's accounts, so never show it as a remote host's.
  const remoteHost = useSyncExternalStore(subscribeRemoteHost, getActiveRemoteHost, getActiveRemoteHost);
  // Each device has its own notifications: a Mac's are set on that Mac, a paired phone's here.
  const phone = remoteHost ? thisPhone : null;
  const noNotifications = !phone && (remoteHost !== null || nativeMobile);
  const { available: soundAvailable } = useNotificationSound();
  const accountsUnavailableReason = remoteHost
    ? `Provider accounts for ${remoteHost.hostName} can only be managed on that Mac.`
    : nativeMobile
      ? "Provider accounts are managed on your Mac."
      : null;
  const accountsLoaded = useSyncExternalStore(accountsStore.subscribe, () => {
    const { hydrated, error } = accountsStore.getSnapshot();
    return hydrated || error !== null;
  });
  const accountsSettled = accountsLoaded || accountsUnavailableReason !== null;
  const [query, setQuery] = useState("");
  const [selectedSearchIdx, setSelectedSearchIdx] = useState(0);
  const [highlightedControlId, setHighlightedControlId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    kind: "success" | "error" | "info";
    text: string;
  } | null>(null);

  const [configBaseline, setConfigBaseline] = useState<RedactedDaemonConfig | null>(() =>
    getActiveRemoteHost() ? null : liveConfig,
  );
  const [providersCatalog, setProvidersCatalog] = useState<ProviderCatalogSnapshot[]>([]);
  const [refreshingProviders, setRefreshingProviders] = useState(false);

  // Editable Daemon + Provider + Relay form state
  const [host, setHost] = useState("127.0.0.1");
  const [port, setPort] = useState("7420");
  const [appendSystemPrompt, setAppendSystemPrompt] = useState("");
  const [resumeOnStartup, setResumeOnStartup] = useState(true);
  const [agentToolsEnabled, setAgentToolsEnabled] = useState(true);
  const [catalogRefreshTimeoutMs, setCatalogRefreshTimeoutMs] = useState("15000");
  const [relayUrl, setRelayUrl] = useState("");
  const [providerEnabled, setProviderEnabled] = useState<Record<ProviderId, boolean>>({
    claude: true,
    codex: true,
    gemini: true,
    antigravity: true,
  });
  const [providerCommand, setProviderCommand] = useState<Record<ProviderId, string>>({
    claude: "",
    codex: "",
    gemini: "",
    antigravity: "",
  });
  const [providerEnvChanges, setProviderEnvChanges] = useState<
    Record<ProviderId, Record<string, string | null>>
  >({ claude: {}, codex: {}, gemini: {}, antigravity: {} });
  const [providerUnsetEnvText, setProviderUnsetEnvText] = useState<Record<ProviderId, string>>({
    claude: "",
    codex: "",
    gemini: "",
    antigravity: "",
  });
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, string>>({});
  const [revealingKey, setRevealingKey] = useState<string | null>(null);
  const [pendingReveal, setPendingReveal] = useState<{
    controlId: string;
    label?: string;
  } | null>(null);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [newEnvDraft, setNewEnvDraft] = useState<
    Record<ProviderId, { key: string; value: string; error?: string }>
  >({
    claude: { key: "", value: "" },
    codex: { key: "", value: "" },
    gemini: { key: "", value: "" },
    antigravity: { key: "", value: "" },
  });
  const [savingConfig, setSavingConfig] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<DaemonDraftErrors>({});

  // Agent profiles CRUD state
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [profileDraft, setProfileDraft] = useState<ProfileEditorDraft | null>(null);
  const [profileErrors, setProfileErrors] = useState<{ id?: string; name?: string }>({});
  const [savingProfile, setSavingProfile] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Sidebar preferences busy state
  const [savingSidebarKey, setSavingSidebarKey] = useState<string | null>(null);

  const detailRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const claimedJumpNonceRef = useRef<number | null>(null);

  const parsedUnsetEnv = useMemo<Record<ProviderId, string[]>>(
    () => ({
      claude: providerUnsetEnvText.claude
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      codex: providerUnsetEnvText.codex
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      gemini: providerUnsetEnvText.gemini
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      antigravity: providerUnsetEnvText.antigravity
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    }),
    [providerUnsetEnvText],
  );

  const applyConfigToForm = useCallback((cfg: RedactedDaemonConfig) => {
    setConfigBaseline(cfg);
    setHost(cfg.host);
    setPort(String(cfg.port));
    setAppendSystemPrompt(cfg.appendSystemPrompt);
    setResumeOnStartup(cfg.resumeOnStartup ?? true);
    setAgentToolsEnabled(cfg.agentTools.enabled);
    setCatalogRefreshTimeoutMs(String(cfg.catalogRefreshTimeoutMs));
    setRelayUrl(cfg.relayUrl ?? "");
    setProviderEnabled({
      claude: cfg.providers.claude?.enabled ?? true,
      codex: cfg.providers.codex?.enabled ?? true,
      gemini: cfg.providers.gemini?.enabled ?? true,
      antigravity: cfg.providers.antigravity?.enabled ?? true,
    });
    setProviderCommand({
      claude: formatCommandOverride(cfg.providers.claude?.command),
      codex: formatCommandOverride(cfg.providers.codex?.command),
      gemini: formatCommandOverride(cfg.providers.gemini?.command),
      antigravity: formatCommandOverride(cfg.providers.antigravity?.command),
    });
    setProviderUnsetEnvText({
      claude: (cfg.providers.claude?.unsetEnv ?? []).join(", "),
      codex: (cfg.providers.codex?.unsetEnv ?? []).join(", "),
      gemini: (cfg.providers.gemini?.unsetEnv ?? []).join(", "),
      antigravity: (cfg.providers.antigravity?.unsetEnv ?? []).join(", "),
    });
    setProviderEnvChanges({ claude: {}, codex: {}, gemini: {}, antigravity: {} });
    setRevealedSecrets({});
    setFieldErrors({});
  }, []);

  const resetLocalConfigFormState = useCallback(() => {
    setConfigBaseline(null);
    setHost("127.0.0.1");
    setPort("7420");
    setAppendSystemPrompt("");
    setCatalogRefreshTimeoutMs("15000");
    setRelayUrl("");
    setProviderEnabled({ claude: true, codex: true, gemini: true, antigravity: true });
    setProviderCommand({ claude: "", codex: "", gemini: "", antigravity: "" });
    setProviderEnvChanges({ claude: {}, codex: {}, gemini: {}, antigravity: {} });
    setProviderUnsetEnvText({ claude: "", codex: "", gemini: "", antigravity: "" });
    setNewEnvDraft({
      claude: { key: "", value: "" },
      codex: { key: "", value: "" },
      gemini: { key: "", value: "" },
      antigravity: { key: "", value: "" },
    });
    setRevealedSecrets({});
    setProfiles([]);
    setSelectedProfileId(null);
    setProfileDraft(null);
    setConfirmDeleteId(null);
    setFieldErrors({});
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const hostKey = getActiveRemoteHost()?.deviceId ?? null;
    const isRemote = hostKey !== null;
    try {
      if (isRemote) {
        resetLocalConfigFormState();
        const sb = await fetchSidebarState().catch(() => sidebarState ?? DEFAULT_SIDEBAR);
        if ((getActiveRemoteHost()?.deviceId ?? null) !== hostKey) return;
        onSidebarStateChange(sb);
      } else if (nativeMobile) {
        // Unpaired Android/Capacitor client has no local Mac daemon — skip local config fetch
        resetLocalConfigFormState();
      } else {
        const [cfg, profs, sb] = await Promise.all([
          fetchDaemonConfig(),
          fetchAgentProfiles(),
          fetchSidebarState().catch(() => sidebarState ?? DEFAULT_SIDEBAR),
        ]);
        if (getActiveRemoteHost() !== null) return;
        applyConfigToForm(cfg);
        onConfigSynced(cfg);
        setProfiles(profs);
        onSidebarStateChange(sb);
        setSelectedProfileId((prev) => {
          if (prev && profs.some((p) => p.id === prev)) return prev;
          return profs[0]?.id ?? null;
        });
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [
    applyConfigToForm,
    nativeMobile,
    onConfigSynced,
    onSidebarStateChange,
    resetLocalConfigFormState,
    sidebarState,
  ]);

  useEffect(() => {
    void loadAll();
  }, []); // initial hydrate on entering Settings

  // A new login can make models available while the user is still in Settings.
  // Refresh only discovery, leaving any unsaved form edits alone.
  const agyCatalogKey = useSyncExternalStore(accountsStore.subscribe, accountsStore.getAgyCatalogKey);
  const catalogHost = remoteHost?.deviceId ?? null;
  useEffect(() => {
    if (loading || (nativeMobile && !catalogHost)) return;
    let current = true;
    setLoadingProviders(true);
    fetchProviders(false)
      .then((catalogs) => {
        if (current) setProvidersCatalog(catalogs);
      })
      .catch(() => {
        // Non-fatal: catalog refresh button allows retrying discovery.
      })
      .finally(() => {
        if (current) setLoadingProviders(false);
      });
    return () => {
      current = false;
    };
  }, [loading, nativeMobile, catalogHost, agyCatalogKey]);

  const refreshProviderList = useCallback(() => {
    fetchProviders(true).then(
      (catalogs) => {
        setProvidersCatalog(catalogs);
        onProvidersChanged?.(catalogs);
      },
      () =>
        setStatusBanner({
          kind: "error",
          text: "The agent was saved, but the provider list did not refresh. Run “Refresh provider model catalogs” from the Command Center.",
        }),
    );
  }, [onProvidersChanged]);

  // Clear local-only config/secret/profile form state immediately when switching to or between remote hosts (F9/P2-M8)
  useEffect(() => {
    let first = true;
    return subscribeRemoteHost((host) => {
      if (first) {
        first = false;
        return;
      }
      setAgentTab(host ? "catalog" : null);
      if (host) {
        resetLocalConfigFormState();
      } else {
        void loadAll();
      }
    });
  }, [loadAll, resetLocalConfigFormState]);

  useEffect(() => {
    if (getActiveRemoteHost() !== null) return;
    if (liveConfig && configBaseline === null) {
      applyConfigToForm(liveConfig);
    }
  }, [applyConfigToForm, configBaseline, liveConfig]);

  useEffect(() => {
    if (!selectedProfileId) {
      setProfileDraft((prev) => (prev?.isNew ? prev : null));
      return;
    }
    const found = profiles.find((p) => p.id === selectedProfileId);
    if (found) {
      setProfileDraft(profileToDraft(found));
      setProfileErrors({});
      setConfirmDeleteId(null);
    }
  }, [profiles, selectedProfileId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const revealControl = useCallback((controlId: string, labelForAnnouncement?: string) => {
    const seq = ++scrollSeqRef.current;
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);

    requestAnimationFrame(() => {
      const target = detailRef.current?.querySelector<HTMLElement>(
        `[data-control-id="${controlId}"]`,
      );
      if (!target) return;
      void scrollIntoViewAsync(target, { behavior: "smooth", block: "center" }).then(() => {
        if (seq !== scrollSeqRef.current) return;
        target.focus({ preventScroll: true });
        setHighlightedControlId(controlId);
        if (labelForAnnouncement) {
          setAnnouncement(`Jumped to ${labelForAnnouncement}`);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          if (seq === scrollSeqRef.current) {
            setHighlightedControlId(null);
          }
        }, 2000);
      });
    });
  }, []);

  const openControl = useCallback(
    (target: {
      section: SettingsSectionId;
      controlId: string | null;
      providerId?: ProviderId;
      title?: string;
    }) => {
      setSection(target.section);
      setMobilePane("detail");
      if (target.section === "plugins") {
        setPluginJump(previous => ({
          section: "plugins", controlId: target.controlId, nonce: (previous?.nonce ?? 0) + 1,
        }));
      }
      if (target.providerId) setActiveProvider(target.providerId);
      // Search results and jumps all point at controls outside the Custom and Catalog tabs.
      if (target.providerId || target.controlId) setAgentTab(null);
      if (!target.controlId) return;
      if (isCliControl(target.controlId)) setCliOpen(true);
      // Revealed by an effect, once the section, tab, and disclosure above are in the DOM.
      setPendingReveal({ controlId: target.controlId, label: target.title });
    },
    [],
  );

  useEffect(() => {
    if (!jumpTarget || claimedJumpNonceRef.current === jumpTarget.nonce) return;
    claimedJumpNonceRef.current = jumpTarget.nonce;
    const matched = settingsItems.find(
      (item) => item.controlId !== null && item.controlId === jumpTarget.controlId,
    );
    openControl({ ...jumpTarget, providerId: matched?.providerId, title: matched?.title });
  }, [jumpTarget, openControl, settingsItems]);

  // '/' focuses settings search when not typing in an input
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (event.key === "/" && !inField && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const searchResults = useMemo(
    () =>
      searchSettings(settingsItems, query).filter(
        (item) =>
          !(noNotifications && item.section === "notifications") &&
          !(item.controlId === "notification-sound" && !soundAvailable),
      ),
    [settingsItems, query, noNotifications, soundAvailable],
  );
  const hasQuery = query.trim().length > 0;

  useEffect(() => {
    if (!pendingReveal || loading) return;
    // Account controls render only once the accounts have loaded.
    if (section === "providers" && !accountsSettled) return;
    setPendingReveal(null);
    revealControl(pendingReveal.controlId, pendingReveal.label);
  }, [accountsSettled, loading, pendingReveal, revealControl, section]);

  const pendingPatch = useMemo(() => {
    if (!configBaseline) return {};
    const portNum = Number(port);
    const timeoutNum = Number(catalogRefreshTimeoutMs);
    return buildConfigDiffPatch({
      host,
      port: Number.isInteger(portNum) ? portNum : configBaseline.port,
      appendSystemPrompt,
      resumeOnStartup,
      agentToolsEnabled,
      catalogRefreshTimeoutMs:
        Number.isInteger(timeoutNum) && timeoutNum > 0
          ? timeoutNum
          : configBaseline.catalogRefreshTimeoutMs,
      relayUrl,
      providerEnabled,
      providerCommand,
      providerEnvChanges,
      providerUnsetEnv: parsedUnsetEnv,
      baseline: configBaseline,
    });
  }, [
    resumeOnStartup,
    agentToolsEnabled,
    appendSystemPrompt,
    catalogRefreshTimeoutMs,
    configBaseline,
    host,
    parsedUnsetEnv,
    port,
    providerCommand,
    providerEnabled,
    providerEnvChanges,
    relayUrl,
  ]);

  const hasUnsavedConfig = Object.keys(pendingPatch).length > 0;

  const handleSaveConfig = async () => {
    const errors = validateDaemonDraft({
      host,
      port,
      catalogRefreshTimeoutMs,
      relayUrl,
    });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setStatusBanner({
        kind: "error",
        text: "Fix highlighted validation errors before saving.",
      });
      return;
    }
    if (!configBaseline) return;

    const patch = buildConfigDiffPatch({
      host,
      port: Number(port),
      appendSystemPrompt,
      resumeOnStartup,
      agentToolsEnabled,
      catalogRefreshTimeoutMs: Number(catalogRefreshTimeoutMs),
      relayUrl,
      providerEnabled,
      providerCommand,
      providerEnvChanges,
      providerUnsetEnv: parsedUnsetEnv,
      baseline: configBaseline,
    });
    if (Object.keys(patch).length === 0) return;

    setSavingConfig(true);
    setStatusBanner(null);
    try {
      const updated = await patchDaemonConfig(patch);
      applyConfigToForm(updated);
      onConfigSynced(updated);
      setStatusBanner({
        kind: "success",
        text:
          patch.host !== undefined || patch.port !== undefined
            ? "Settings saved to ~/.gomsoon/config.json. Restart the daemon for host/port changes to take effect."
            : "Settings saved to ~/.gomsoon/config.json.",
      });
      if (patch.providers) {
        const refreshed = await fetchProviders(false).catch(() => providersCatalog);
        setProvidersCatalog(refreshed);
      }
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: `Save failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRefreshProviders = async () => {
    setRefreshingProviders(true);
    setStatusBanner(null);
    try {
      const updated = await refreshProviders();
      setProvidersCatalog(updated);
      setStatusBanner({ kind: "success", text: "Provider model catalogs refreshed." });
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: `Catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRefreshingProviders(false);
    }
  };

  const handleRevealEnv = async (
    providerId: ProviderId,
    key: string,
    pendingValue?: string | null,
  ) => {
    const cacheKey = `${providerId}:${key}`;
    if (Object.prototype.hasOwnProperty.call(revealedSecrets, cacheKey)) {
      setRevealedSecrets((prev) => {
        const next = { ...prev };
        delete next[cacheKey];
        return next;
      });
      return;
    }
    if (typeof pendingValue === "string") {
      setRevealedSecrets((prev) => ({ ...prev, [cacheKey]: pendingValue }));
      return;
    }
    setRevealingKey(cacheKey);
    try {
      const value = await revealProviderEnv(providerId, key);
      setRevealedSecrets((prev) => ({ ...prev, [cacheKey]: value }));
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: `Could not reveal ${key}: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRevealingKey(null);
    }
  };

  const handleAddEnv = (providerId: ProviderId) => {
    const draft = newEnvDraft[providerId];
    const key = draft.key.trim();
    const keyErr = validateEnvKey(key);
    if (keyErr) {
      setNewEnvDraft((prev) => ({ ...prev, [providerId]: { ...draft, error: keyErr } }));
      return;
    }
    setProviderEnvChanges((prev) => ({
      ...prev,
      [providerId]: { ...prev[providerId], [key]: draft.value },
    }));
    setNewEnvDraft((prev) => ({ ...prev, [providerId]: { key: "", value: "" } }));
  };

  const handleRemoveEnv = (providerId: ProviderId, key: string) => {
    setProviderEnvChanges((prev) => {
      const baselineHas = Boolean(
        configBaseline?.providers[providerId]?.env.some((e) => e.key === key),
      );
      const nextMap = { ...prev[providerId] };
      if (baselineHas) {
        nextMap[key] = null;
      } else {
        delete nextMap[key];
      }
      return { ...prev, [providerId]: nextMap };
    });
  };

  const handleToggleSidebar = async (
    key: "showArchived" | "showEmptyProjects" | "compactMode",
    nextVal: boolean,
  ) => {
    setSavingSidebarKey(key);
    setStatusBanner(null);
    const hostKey = getActiveRemoteHost()?.deviceId ?? null;
    const prev = sidebarState;
    const optimistic: SidebarState = {
      ...prev,
      visibility: { ...prev.visibility, [key]: nextVal },
    };
    onSidebarStateChange(optimistic);
    try {
      const updated = await patchSidebarState({ visibility: { [key]: nextVal } });
      onSidebarStateChange(updated);
    } catch (err) {
      // After a host switch, reverting would write the old host's layout over the new one's.
      if ((getActiveRemoteHost()?.deviceId ?? null) !== hostKey) return;
      onSidebarStateChange(prev);
      setStatusBanner({
        kind: "error",
        text: `Failed to update sidebar preference: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSavingSidebarKey(null);
    }
  };

  const handleSaveProfile = async () => {
    if (!profileDraft) return;
    const errors = validateAgentProfileDraft({
      id: profileDraft.id,
      name: profileDraft.name,
      provider: profileDraft.provider,
    });
    setProfileErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSavingProfile(true);
    setStatusBanner(null);
    try {
      const payload: AgentProfile = {
        id: profileDraft.id.trim(),
        name: profileDraft.name.trim(),
        provider: profileDraft.provider,
        ...(profileDraft.model.trim() ? { model: profileDraft.model.trim() } : {}),
        ...(profileDraft.modeId.trim() ? { modeId: profileDraft.modeId.trim() } : {}),
        ...(profileDraft.reasoningEffort.trim()
          ? { reasoningEffort: profileDraft.reasoningEffort.trim() }
          : {}),
        ...(profileDraft.appendSystemPrompt.trim()
          ? { appendSystemPrompt: profileDraft.appendSystemPrompt }
          : {}),
        ...(profileDraft.notes.trim() ? { notes: profileDraft.notes.trim() } : {}),
      };
      const saved = await upsertAgentProfile(payload);
      const updatedList = await fetchAgentProfiles();
      setProfiles(updatedList);
      setSelectedProfileId(saved.id);
      setProfileDraft(profileToDraft(saved));
      setStatusBanner({ kind: "success", text: `Saved profile "${saved.name}".` });
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: `Profile save failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    setSavingProfile(true);
    setStatusBanner(null);
    try {
      await deleteAgentProfile(profileId);
      const updatedList = await fetchAgentProfiles();
      setProfiles(updatedList);
      setSelectedProfileId(updatedList[0]?.id ?? null);
      setConfirmDeleteId(null);
      setStatusBanner({ kind: "info", text: `Deleted profile "${profileId}".` });
    } catch (err) {
      setStatusBanner({
        kind: "error",
        text: `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSavingProfile(false);
    }
  };

  const sectionMeta = SETTINGS_SECTIONS.find((s) => s.id === section)!;
  const sectionText = { title: sectionMeta.label, description: sectionMeta.description };
  const { title, description } = thisPhone ? forPhone(section, sectionText) : sectionText;
  const workspaceSections = SETTINGS_SECTIONS.filter((s) => s.group === "Workspace");
  const hostSections = SETTINGS_SECTIONS.filter(
    (s) => s.group === "Host & Agents" && !(noNotifications && s.id === "notifications"),
  );

  const rowClass = (controlId: string, opts?: { col?: boolean; stackMobile?: boolean }) =>
    `gm-setting-row${opts?.col ? " col" : ""}${opts?.stackMobile ? " stack-mobile" : ""}${
      highlightedControlId === controlId ? " highlighted" : ""
    }`;

  const activeRailResultId =
    hasQuery && searchResults[selectedSearchIdx]
      ? `gm-rail-result-${selectedSearchIdx}`
      : undefined;

  const modelsForSelectedProvider = useMemo(() => {
    if (!profileDraft) return [];
    return (
      providersCatalog.find((p) => p.provider === profileDraft.provider)?.models ?? []
    );
  }, [profileDraft, providersCatalog]);

  const renderCliBadge = (pid: ProviderId) => {
    const snapshot = providersCatalog.find((p) => p.provider === pid);
    if (!snapshot) return null;
    return (
      <span className={`gm-pill gm-tabular ${snapshot.available ? "ok" : "err"}`}>
        {snapshot.available
          ? `${snapshot.models.length} models`
          : snapshot.enabled
            ? "Unavailable"
            : "Disabled"}
      </span>
    );
  };

  const renderCliSettings = (pid: ProviderId) => {
    const meta = PROVIDER_META[pid];
    const snapshot = providersCatalog.find((p) => p.provider === pid);
    const baseEnv = configBaseline?.providers[pid]?.env ?? [];
    const delta = providerEnvChanges[pid];

    // Merge baseline redacted env + pending edits (sensitive pending keys stay masked)
    const envMap = new Map<
      string,
      { key: string; value: string | null; sensitive: boolean; pending?: boolean }
    >();
    for (const entry of baseEnv) {
      envMap.set(entry.key, {
        key: entry.key,
        value: entry.value,
        sensitive: entry.sensitive,
      });
    }
    for (const [k, v] of Object.entries(delta)) {
      if (v === null) {
        envMap.delete(k);
      } else {
        envMap.set(k, {
          key: k,
          value: v,
          sensitive: isSensitiveEnvEntry(k, v),
          pending: true,
        });
      }
    }
    const envRows = [...envMap.values()].sort((a, b) => a.key.localeCompare(b.key));
    const addDraft = newEnvDraft[pid];
    const isDraftValueSensitive = isSensitiveEnvEntry(addDraft.key, addDraft.value);

    return (
      <div className="gm-setting-stack">
        <div
          className={rowClass("ctrl-providers-refresh", { stackMobile: true })}
          data-control-id="ctrl-providers-refresh"
          tabIndex={-1}
        >
          <div>
            <div className="gm-setting-label">
              <span>CLI model discovery</span>
              {loadingProviders && <span className="gm-pill">Scanning…</span>}
            </div>
            <div className="gm-setting-desc">
              Probe installed Claude Code, Codex, Gemini CLI, and Antigravity binaries for models.
            </div>
          </div>
          <button
            type="button"
            className="gm-ghost-btn"
            disabled={refreshingProviders}
            onClick={() => void handleRefreshProviders()}
          >
            <RefreshIcon size={14} />
            <span>{refreshingProviders ? "Refreshing…" : "Refresh models"}</span>
          </button>
        </div>

        <div
          className={rowClass(`ctrl-provider-${pid}-enabled`)}
          data-control-id={`ctrl-provider-${pid}-enabled`}
          tabIndex={-1}
        >
          <div>
            <div className="gm-setting-label">{meta.label} enabled</div>
            <div className="gm-setting-desc gm-mono">
              {snapshot?.binaryPath ??
                snapshot?.error?.message ??
                `Uses '${meta.binary}' from PATH`}
            </div>
            {snapshot && snapshot.models.length > 0 && (
              <div className="gm-model-chips">
                {snapshot.models.slice(0, 6).map((m) => (
                  <span key={m.id} className="gm-pill gm-mono">
                    {m.id}
                  </span>
                ))}
                {snapshot.models.length > 6 && (
                  <span className="gm-pill">
                    +{snapshot.models.length - 6} more
                  </span>
                )}
              </div>
            )}
          </div>
          <ToggleSwitch
            checked={providerEnabled[pid]}
            label={`Enable ${meta.label}`}
            onChange={(next) =>
              setProviderEnabled((prev) => ({ ...prev, [pid]: next }))
            }
          />
        </div>

        <div
          className={rowClass(`ctrl-provider-${pid}-command`, { col: true })}
          data-control-id={`ctrl-provider-${pid}-command`}
          tabIndex={-1}
        >
          <div>
            <label className="gm-setting-label" htmlFor={`cmd-${pid}`}>
              {meta.label} CLI command override
            </label>
            <div className="gm-setting-desc">
              Leave blank to resolve <code className="gm-mono">{meta.binary}</code> from PATH.
              Quote paths with spaces to pass arguments.
            </div>
          </div>
          <input
            id={`cmd-${pid}`}
            type="text"
            className="gm-input gm-mono"
            placeholder={`/opt/homebrew/bin/${meta.binary}`}
            value={providerCommand[pid]}
            onChange={(e) =>
              setProviderCommand((prev) => ({ ...prev, [pid]: e.target.value }))
            }
          />
        </div>

        <div
          className={rowClass(`ctrl-provider-${pid}-env`, { col: true })}
          data-control-id={`ctrl-provider-${pid}-env`}
          tabIndex={-1}
        >
          <div>
            <div className="gm-setting-label">{meta.label} environment variables</div>
            <div className="gm-setting-desc">
              Sensitive keys and URLs with embedded credentials stay masked until
              revealed. Environment values are never indexed in settings search.
            </div>
          </div>

          {envRows.length === 0 ? (
            <div className="gm-empty-well">
              No custom environment variables configured for {meta.label}.
            </div>
          ) : (
            <div className="gm-env-table">
              {envRows.map((row) => {
                const revealId = `${pid}:${row.key}`;
                const revealed = Object.prototype.hasOwnProperty.call(
                  revealedSecrets,
                  revealId,
                );
                const displayVal = row.sensitive
                  ? revealed
                    ? revealedSecrets[revealId]
                    : "••••••••••••"
                  : (row.value ?? "");
                return (
                  <div key={row.key} className="gm-env-item gm-mono">
                    <span>
                      {row.key}
                      {row.pending && (
                        <span className="gm-pill accent" style={{ marginLeft: 8 }}>
                          Unsaved
                        </span>
                      )}
                    </span>
                    <div className="gm-env-actions">
                      <span style={{ color: "var(--gm-muted)", wordBreak: "break-all" }}>
                        {displayVal}
                      </span>
                      {row.sensitive && (
                        <button
                          type="button"
                          className="gm-ghost-btn gm-small-btn"
                          disabled={revealingKey === revealId}
                          onClick={() =>
                            void handleRevealEnv(
                              pid,
                              row.key,
                              row.pending ? row.value : undefined,
                            )
                          }
                        >
                          {revealingKey === revealId
                            ? "…"
                            : revealed
                              ? "Hide"
                              : "Reveal"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="gm-ghost-btn gm-small-btn"
                        onClick={() => handleRemoveEnv(pid, row.key)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="gm-add-inline">
            <input
              type="text"
              className="gm-input gm-mono"
              aria-label={`${meta.label} new environment variable name`}
              placeholder="ENV_KEY_NAME"
              value={addDraft.key}
              onChange={(e) =>
                setNewEnvDraft((prev) => ({
                  ...prev,
                  [pid]: { ...prev[pid], key: e.target.value, error: undefined },
                }))
              }
            />
            <input
              type={isDraftValueSensitive ? "password" : "text"}
              className="gm-input gm-mono"
              aria-label={`${meta.label} new environment variable value`}
              placeholder="Value (replaces existing key)"
              value={addDraft.value}
              onChange={(e) =>
                setNewEnvDraft((prev) => ({
                  ...prev,
                  [pid]: { ...prev[pid], value: e.target.value },
                }))
              }
            />
            <button
              type="button"
              className="gm-ghost-btn"
              onClick={() => handleAddEnv(pid)}
            >
              <PlusIcon size={13} />
              <span>Set</span>
            </button>
          </div>
          {addDraft.error && <div className="gm-field-error">{addDraft.error}</div>}

          <div>
            <label
              className="gm-setting-desc"
              htmlFor={`unset-${pid}`}
              style={{ display: "block", marginBottom: 4 }}
            >
              Unset inherited env keys (comma-separated)
            </label>
            <input
              id={`unset-${pid}`}
              type="text"
              className="gm-input gm-mono"
              placeholder="CLAUDECODE, HTTP_PROXY"
              value={providerUnsetEnvText[pid]}
              onChange={(e) =>
                setProviderUnsetEnvText((prev) => ({
                  ...prev,
                  [pid]: e.target.value,
                }))
              }
            />
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="gm-settings-shell" data-mobile-pane={mobilePane}>
      <nav className="gm-settings-rail" aria-label="Settings navigation">
        <button
          type="button"
          className="gm-settings-back-btn"
          onClick={onBackToWorkspace}
        >
          <span className="gm-settings-back-left">
            <ArrowLeftIcon size={15} />
            <span>Back to workspace</span>
          </span>
          <span className="gm-kbd">Esc</span>
        </button>

        <div className="gm-search-field">
          <span className="gm-search-field-icon">
            <SearchIcon size={14} />
          </span>
          <input
            ref={searchInputRef}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={hasQuery}
            aria-controls="gm-settings-search-listbox"
            aria-activedescendant={activeRailResultId}
            className="gm-search-field-input"
            aria-label="Search settings"
            placeholder="Search settings…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedSearchIdx(0);
            }}
            onKeyDown={(e) => {
              if (!hasQuery) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (searchResults.length > 0) {
                  setSelectedSearchIdx((i) => (i + 1) % searchResults.length);
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (searchResults.length > 0) {
                  setSelectedSearchIdx(
                    (i) => (i - 1 + searchResults.length) % searchResults.length,
                  );
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                const picked = searchResults[selectedSearchIdx] ?? searchResults[0];
                if (picked) openControl(picked);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setQuery("");
              }
            }}
          />
          {hasQuery ? (
            <button
              type="button"
              className="gm-search-field-clear"
              aria-label="Clear settings search"
              onClick={() => setQuery("")}
            >
              ×
            </button>
          ) : (
            <span className="gm-kbd gm-search-kbd" aria-hidden="true">
              /
            </span>
          )}
        </div>

        {hasQuery ? (
          <div
            id="gm-settings-search-listbox"
            className="gm-rail-results"
            role="listbox"
            aria-label="Settings search results"
          >
            {searchResults.length === 0 ? (
              <div className="gm-rail-empty">
                No settings match &ldquo;{query.trim()}&rdquo;. Try &ldquo;relay&rdquo;, &ldquo;port&rdquo;,
                &ldquo;claude&rdquo;, or &ldquo;compact&rdquo;.
              </div>
            ) : (
              searchResults.map((item, idx) => (
                <button
                  key={item.id}
                  id={`gm-rail-result-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === selectedSearchIdx}
                  className={`gm-rail-result-btn${idx === selectedSearchIdx ? " selected" : ""}`}
                  onMouseEnter={() => setSelectedSearchIdx(idx)}
                  onClick={() => openControl(item)}
                >
                  <SectionIcon id={item.section} size={15} />
                  <span style={{ minWidth: 0 }}>
                    <span className="gm-rail-result-title" style={{ display: "block" }}>
                      {item.title}
                    </span>
                    {item.sectionLabel && (
                      <span className="gm-rail-result-sub" style={{ display: "block" }}>
                        {item.sectionLabel}
                      </span>
                    )}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div>
            <div className="gm-rail-group-label">Workspace</div>
            {workspaceSections.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`gm-rail-nav-btn${section === s.id ? " active" : ""}`}
                onClick={() => {
                  setSection(s.id);
                  setMobilePane("detail");
                }}
              >
                <SectionIcon id={s.id} size={15} />
                <span>{s.label}</span>
              </button>
            ))}

            <div className="gm-rail-group-label" style={{ marginTop: 8 }}>
              Host &amp; Agents
            </div>
            {hostSections.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`gm-rail-nav-btn${section === s.id ? " active" : ""}`}
                onClick={() => {
                  setSection(s.id);
                  setMobilePane("detail");
                }}
              >
                <SectionIcon id={s.id} size={15} />
                <span>{s.label}</span>
              </button>
            ))}
          </div>
        )}

        <div className="gm-sidebar-footer">
          <button
            type="button"
            className="gm-cmdk-trigger"
            onClick={onOpenCommandCenter}
          >
            <span className="gm-cmdk-trigger-left">
              <SearchIcon size={14} />
              <span>Command Center</span>
            </span>
            <span className="gm-kbd">⌘K</span>
          </button>
        </div>
      </nav>

      <main
        className={`gm-settings-detail${section === "providers" || section === "plugins" ? " wide" : ""}`}
        ref={detailRef}
      >
        {(section !== "plugins" || loading) && (
          <>
            <button
              type="button"
              className="gm-ghost-btn gm-settings-mobile-back"
              onClick={() => setMobilePane("list")}
            >
              <ArrowLeftIcon size={14} />
              <span>Settings</span>
            </button>
            <header className="gm-settings-head">
              <h1 className="gm-settings-title">{title}</h1>
              <p className="gm-settings-sub">{description}</p>
            </header>
          </>
        )}

        {loadError && (
          <div className="gm-banner error" role="alert">
            <span>Could not reach daemon settings API: {loadError}</span>
            <button type="button" className="gm-ghost-btn" onClick={() => void loadAll()}>
              Retry
            </button>
          </div>
        )}

        {statusBanner && (
          <div className={`gm-banner ${statusBanner.kind}`} role="status">
            <span>{statusBanner.text}</span>
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              onClick={() => setStatusBanner(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {section === "providers" && (remoteHost || !nativeMobile) && (
          <CliUpdatesSection
            key={catalogHost ?? "local"}
            hostId={catalogHost}
            hostName={remoteHost?.hostName ?? "This Mac"}
          />
        )}

        {loading && !(section === "providers" && agentTab === "catalog" && (remoteHost || !nativeMobile)) ? (
          <div className="gm-setting-stack" aria-busy="true" aria-label="Loading settings">
            {section === "providers" && !nativeMobile && (
              <button type="button" className="gm-ghost-btn" onClick={() => setAgentTab("catalog")}>
                Catalog
              </button>
            )}
            <div className="gm-skeleton-row" />
            <div className="gm-skeleton-row" />
            <div className="gm-skeleton-row" />
          </div>
        ) : (
          <>
            {/* ===================== SIDEBAR PREFERENCES ===================== */}
            {section === "sidebar" && (
              <div className="gm-setting-stack">
                <div
                  className={rowClass("ctrl-sidebar-archived")}
                  data-control-id="ctrl-sidebar-archived"
                  tabIndex={-1}
                >
                  <div>
                    <div className="gm-setting-label">Show archived sessions</div>
                    <div className="gm-setting-desc">
                      Include archived sessions in the workspace list across desktop and mobile.
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={sidebarState.visibility.showArchived}
                    disabled={savingSidebarKey === "showArchived"}
                    label="Show archived sessions"
                    onChange={(next) => void handleToggleSidebar("showArchived", next)}
                  />
                </div>

                <div
                  className={rowClass("ctrl-sidebar-empty")}
                  data-control-id="ctrl-sidebar-empty"
                  tabIndex={-1}
                >
                  <div>
                    <div className="gm-setting-label">Show empty projects</div>
                    <div className="gm-setting-desc">
                      Keep project groups visible even when they have no active sessions.
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={sidebarState.visibility.showEmptyProjects}
                    disabled={savingSidebarKey === "showEmptyProjects"}
                    label="Show empty projects"
                    onChange={(next) => void handleToggleSidebar("showEmptyProjects", next)}
                  />
                </div>

                <div
                  className={rowClass("ctrl-sidebar-compact")}
                  data-control-id="ctrl-sidebar-compact"
                  tabIndex={-1}
                >
                  <div>
                    <div className="gm-setting-label">Compact sidebar mode</div>
                    <div className="gm-setting-desc">
                      Tighter vertical spacing so more workspaces and sessions stay visible.
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={sidebarState.visibility.compactMode}
                    disabled={savingSidebarKey === "compactMode"}
                    label="Compact sidebar mode"
                    onChange={(next) => void handleToggleSidebar("compactMode", next)}
                  />
                </div>

                <div
                  className={rowClass("ctrl-sidebar-sync")}
                  data-control-id="ctrl-sidebar-sync"
                  tabIndex={-1}
                >
                  <div>
                    <div className="gm-setting-label">Synced sidebar order</div>
                    <div className="gm-setting-desc gm-tabular">
                      {sidebarState.projectOrder.length} ordered projects ·{" "}
                      {sidebarState.pinnedWorkspaceIds.length} pinned workspaces · state v
                      {sidebarState.version}
                    </div>
                  </div>
                  <span className="gm-pill ok">Daemon synced</span>
                </div>
              </div>
            )}

            {/* ===================== PROVIDERS & ACCOUNTS ===================== */}
            {section === "providers" && (
              <ProvidersAccounts
                store={accountsStore}
                unavailableReason={accountsUnavailableReason}
                activeProvider={activeProvider}
                onSelectProvider={(provider) => {
                  setAgentTab(null);
                  setActiveProvider(provider);
                }}
                custom={{
                  selected: agentTab === "custom",
                  content: <CustomAgentsPanel onChanged={refreshProviderList} />,
                  onSelect: () => setAgentTab("custom"),
                }}
                catalog={nativeMobile && !remoteHost ? undefined : {
                  selected: agentTab === "catalog",
                  content: (
                    <AgentCatalogPanel
                      key={catalogHost ?? "local"}
                      hostId={catalogHost}
                      hostName={remoteHost?.hostName ?? "This Mac"}
                      onChanged={refreshProviderList}
                    />
                  ),
                  onSelect: () => setAgentTab("catalog"),
                }}
                highlightedControlId={highlightedControlId}
                cliSettingsNode={renderCliSettings(activeProvider)}
                cliSummaryBadge={renderCliBadge(activeProvider)}
                cliOpen={cliOpen}
                onCliOpenChange={setCliOpen}
              />
            )}

            {/* ===================== AGENT PROFILES ===================== */}
            {section === "profiles" && (
              <div className="gm-setting-stack">
                <div
                  className={rowClass("ctrl-profiles-list", { col: true })}
                  data-control-id="ctrl-profiles-list"
                  tabIndex={-1}
                >
                  <div className="gm-setting-row-head">
                    <div>
                      <div className="gm-setting-label">
                        Saved agent profiles ({profiles.length})
                      </div>
                      <div className="gm-setting-desc">
                        Reusable presets saved in <code className="gm-mono">~/.gomsoon/config.json</code>.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="gm-primary-btn"
                      style={{ padding: "7px 12px", fontSize: 12.5 }}
                      onClick={() => {
                        setSelectedProfileId(null);
                        setConfirmDeleteId(null);
                        setProfileErrors({});
                        setProfileDraft({
                          isNew: true,
                          id: "",
                          name: "",
                          provider: "claude",
                          model: "",
                          modeId: "",
                          reasoningEffort: "",
                          appendSystemPrompt: "",
                          notes: "",
                        });
                      }}
                    >
                      <PlusIcon size={13} />
                      <span>New profile</span>
                    </button>
                  </div>

                  {profiles.length === 0 ? (
                    <div className="gm-empty-well">
                      No saved agent profiles yet. Create a profile to pair a provider, model,
                      reasoning effort, and system prompt.
                    </div>
                  ) : (
                    <div className="gm-env-table">
                      {profiles.map((prof) => (
                        <button
                          key={prof.id}
                          type="button"
                          className={`gm-session-item${
                            selectedProfileId === prof.id && !profileDraft?.isNew ? " active" : ""
                          }`}
                          onClick={() => setSelectedProfileId(prof.id)}
                        >
                          <span className="gm-session-title">{prof.name}</span>
                          <span className="gm-session-meta">
                            <span>{providerName(prof.provider)}</span>
                            {prof.model && (
                              <>
                                <span>·</span>
                                <span className="gm-mono">{prof.model}</span>
                              </>
                            )}
                            {prof.reasoningEffort && (
                              <>
                                <span>·</span>
                                <span>{prof.reasoningEffort}</span>
                              </>
                            )}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {profileDraft ? (
                  <div
                    className={rowClass("ctrl-profiles-prompt", { col: true })}
                    data-control-id="ctrl-profiles-prompt"
                    tabIndex={-1}
                  >
                    <div className="gm-setting-row-head">
                      <div className="gm-setting-label">
                        {profileDraft.isNew ? "Create agent profile" : `Edit: ${profileDraft.name}`}
                      </div>
                      {!profileDraft.isNew &&
                        (confirmDeleteId === profileDraft.id ? (
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              type="button"
                              className="gm-danger-btn gm-small-btn"
                              disabled={savingProfile}
                              onClick={() => void handleDeleteProfile(profileDraft.id)}
                            >
                              Confirm delete
                            </button>
                            <button
                              type="button"
                              className="gm-ghost-btn gm-small-btn"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="gm-danger-btn gm-small-btn"
                            onClick={() => setConfirmDeleteId(profileDraft.id)}
                          >
                            Delete profile
                          </button>
                        ))}
                    </div>

                    <div className="gm-field-grid">
                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-name">
                          Name
                        </label>
                        <input
                          id="prof-name"
                          type="text"
                          className="gm-input"
                          placeholder="e.g. Claude Reviewer"
                          value={profileDraft.name}
                          onChange={(e) => {
                            const nextName = e.target.value;
                            setProfileDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    name: nextName,
                                    id: prev.isNew ? normalizeProfileId(nextName) : prev.id,
                                  }
                                : null,
                            );
                          }}
                        />
                        {profileErrors.name && (
                          <div className="gm-field-error">{profileErrors.name}</div>
                        )}
                      </div>

                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-id">
                          Profile ID
                        </label>
                        <input
                          id="prof-id"
                          type="text"
                          className="gm-input gm-mono"
                          disabled={!profileDraft.isNew}
                          placeholder="claude-reviewer"
                          value={profileDraft.id}
                          onChange={(e) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, id: e.target.value } : null,
                            )
                          }
                        />
                        {profileErrors.id && (
                          <div className="gm-field-error">{profileErrors.id}</div>
                        )}
                      </div>

                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-provider">
                          Provider
                        </label>
                        <select
                          id="prof-provider"
                          className="gm-select"
                          value={profileDraft.provider}
                          onChange={(e) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, provider: e.target.value } : null,
                            )
                          }
                        >
                          {catalogProviders(providersCatalog, profileDraft.provider).map((pid) => (
                            <option key={pid} value={pid}>
                              {providerName(pid)}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-model">
                          Model
                        </label>
                        <input
                          id="prof-model"
                          type="text"
                          list="gm-provider-models-list"
                          className="gm-input gm-mono"
                          placeholder="Provider default"
                          value={profileDraft.model}
                          onChange={(e) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, model: e.target.value } : null,
                            )
                          }
                        />
                        <datalist id="gm-provider-models-list">
                          {modelsForSelectedProvider.map((m) => (
                            <option key={m.id} value={m.id} />
                          ))}
                        </datalist>
                      </div>

                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-effort">
                          Reasoning effort
                        </label>
                        <input
                          id="prof-effort"
                          type="text"
                          className="gm-input gm-mono"
                          placeholder="low / medium / high"
                          value={profileDraft.reasoningEffort}
                          onChange={(e) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, reasoningEffort: e.target.value } : null,
                            )
                          }
                        />
                      </div>

                      <div>
                        <label className="gm-setting-desc" htmlFor="prof-mode">
                          Mode ID
                        </label>
                        <input
                          id="prof-mode"
                          type="text"
                          className="gm-input gm-mono"
                          placeholder="auto / plan"
                          value={profileDraft.modeId}
                          onChange={(e) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, modeId: e.target.value } : null,
                            )
                          }
                        />
                      </div>
                    </div>

                    <div>
                      <label className="gm-setting-desc" htmlFor="prof-prompt">
                        Profile appendSystemPrompt
                      </label>
                      <textarea
                        id="prof-prompt"
                        className="gm-textarea"
                        placeholder="Optional instructions appended when launching this profile…"
                        value={profileDraft.appendSystemPrompt}
                        onChange={(e) =>
                          setProfileDraft((prev) =>
                            prev ? { ...prev, appendSystemPrompt: e.target.value } : null,
                          )
                        }
                      />
                    </div>

                    <div>
                      <label className="gm-setting-desc" htmlFor="prof-notes">
                        Notes
                      </label>
                      <input
                        id="prof-notes"
                        type="text"
                        className="gm-input"
                        placeholder="Short description of when to use this profile"
                        value={profileDraft.notes}
                        onChange={(e) =>
                          setProfileDraft((prev) =>
                            prev ? { ...prev, notes: e.target.value } : null,
                          )
                        }
                      />
                    </div>

                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button
                        type="button"
                        className="gm-ghost-btn"
                        onClick={() => {
                          if (selectedProfileId) {
                            const orig = profiles.find((p) => p.id === selectedProfileId);
                            setProfileDraft(orig ? profileToDraft(orig) : null);
                          } else {
                            setProfileDraft(null);
                          }
                          setProfileErrors({});
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="gm-primary-btn"
                        disabled={savingProfile}
                        onClick={() => void handleSaveProfile()}
                      >
                        {savingProfile ? "Saving…" : "Save profile"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    className={rowClass("ctrl-profiles-prompt", { stackMobile: true })}
                    data-control-id="ctrl-profiles-prompt"
                    tabIndex={-1}
                  >
                    <div>
                      <div className="gm-setting-label">Profile appendSystemPrompt</div>
                      <div className="gm-setting-desc">
                        Select a profile above or create a new profile to configure per-profile
                        instructions.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="gm-ghost-btn"
                      onClick={() => {
                        setSelectedProfileId(null);
                        setConfirmDeleteId(null);
                        setProfileErrors({});
                        setProfileDraft({
                          isNew: true,
                          id: "",
                          name: "",
                          provider: "claude",
                          model: "",
                          modeId: "",
                          reasoningEffort: "",
                          appendSystemPrompt: "",
                          notes: "",
                        });
                      }}
                    >
                      <PlusIcon size={13} />
                      <span>Create profile</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* ===================== INSTRUCTIONS & TOOLS ===================== */}
            {section === "tools" && (
              <div className="gm-setting-stack">
                <h2 className="gm-section-label">Shared instructions</h2>
                <div
                  className={rowClass("ctrl-tools-prompt", { col: true })}
                  data-control-id="ctrl-tools-prompt"
                  tabIndex={-1}
                >
                  <div>
                    <label className="gm-setting-label" htmlFor="tools-prompt">
                      Global appendSystemPrompt
                    </label>
                    <div className="gm-setting-desc">
                      Appended to every provider launch across all agent profiles on this daemon.
                    </div>
                  </div>
                  <textarea
                    id="tools-prompt"
                    className="gm-textarea"
                    placeholder="Instructions shared across every session…"
                    value={appendSystemPrompt}
                    onChange={(e) => setAppendSystemPrompt(e.target.value)}
                  />
                </div>

                <h2 className="gm-section-label">Agent tools</h2>
                <div
                  className={rowClass("ctrl-tools-agent")}
                  data-control-id="ctrl-tools-agent"
                  tabIndex={-1}
                >
                  <div>
                    <div className="gm-setting-label">Agent tools</div>
                    <div className="gm-setting-desc">
                      Agents can start and message other agents, answer their permission requests,
                      use workspaces and terminals, and use the tools plugins add. A change applies
                      from the next turn.
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={agentToolsEnabled}
                    label="Agent tools"
                    onChange={setAgentToolsEnabled}
                  />
                </div>
              </div>
            )}

            {/* ===================== SAFETY & RULES ===================== */}
            {section === "safety" &&
              (remoteHost !== null || nativeMobile ? (
                <p className="gm-setting-desc">
                  Host permission rules, auto-review, and loop guard settings are managed on your
                  Mac.
                </p>
              ) : (
                <SafetySettings
                  rowClass={rowClass}
                  workspaces={workspaces}
                  liveSafety={liveConfig?.safety ?? configBaseline?.safety ?? null}
                  onConfigSynced={(cfg) => {
                    setConfigBaseline(cfg);
                    onConfigSynced(cfg);
                  }}
                />
              ))}

            {/* ===================== DAEMON CONFIG ===================== */}
            {section === "daemon" && (
              <div className="gm-setting-stack">
                <div className="gm-field-grid-host">
                  <div
                    className={rowClass("ctrl-daemon-host", { col: true })}
                    data-control-id="ctrl-daemon-host"
                    tabIndex={-1}
                  >
                    <div>
                      <label className="gm-setting-label" htmlFor="daemon-host">
                        Daemon bind host
                      </label>
                      <div className="gm-setting-desc">
                        Interface address the daemon listens on (restart required to apply).
                      </div>
                    </div>
                    <input
                      id="daemon-host"
                      type="text"
                      className="gm-input gm-mono"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                    />
                    {fieldErrors.host && <div className="gm-field-error">{fieldErrors.host}</div>}
                  </div>

                  <div
                    className={rowClass("ctrl-daemon-port", { col: true })}
                    data-control-id="ctrl-daemon-port"
                    tabIndex={-1}
                  >
                    <div>
                      <label className="gm-setting-label" htmlFor="daemon-port">
                        Daemon port
                      </label>
                      <div className="gm-setting-desc">TCP port (0–65535).</div>
                    </div>
                    <input
                      id="daemon-port"
                      type="number"
                      min={0}
                      max={65535}
                      className="gm-input gm-mono gm-tabular"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                    />
                    {fieldErrors.port && <div className="gm-field-error">{fieldErrors.port}</div>}
                  </div>
                </div>

                <div
                  className={rowClass("ctrl-daemon-timeout", { stackMobile: true })}
                  data-control-id="ctrl-daemon-timeout"
                  tabIndex={-1}
                >
                  <div>
                    <label className="gm-setting-label" htmlFor="daemon-timeout">
                      Catalog refresh timeout (ms)
                    </label>
                    <div className="gm-setting-desc">
                      Maximum wait time per provider CLI during model discovery (default 15000).
                    </div>
                    {fieldErrors.catalogRefreshTimeoutMs && (
                      <div className="gm-field-error">{fieldErrors.catalogRefreshTimeoutMs}</div>
                    )}
                  </div>
                  <input
                    id="daemon-timeout"
                    type="number"
                    min={1000}
                    step={1000}
                    className="gm-input gm-mono gm-tabular"
                    style={{ width: 132 }}
                    value={catalogRefreshTimeoutMs}
                    onChange={(e) => setCatalogRefreshTimeoutMs(e.target.value)}
                  />
                </div>

                <LoginItemRow className={rowClass("ctrl-daemon-login")} />
                <KeepRunningRow className={rowClass("ctrl-daemon-keep-running")} />
                <div className={rowClass("ctrl-daemon-resume")} data-control-id="ctrl-daemon-resume" tabIndex={-1}>
                  <div>
                    <div className="gm-setting-label">Resume chats on restart</div>
                    <div className="gm-setting-desc">
                      Continue chats that were running when Gomsoon stopped. Turn off to choose chats each time.
                    </div>
                  </div>
                  <ToggleSwitch label="Resume chats on restart" checked={resumeOnStartup} onChange={setResumeOnStartup} />
                </div>
              </div>
            )}

            {section === "messages" && (
              <div className="gm-setting-stack">
                <div className={rowClass("ctrl-messages", { col: true })} data-control-id="ctrl-messages" tabIndex={-1}>
                  <MessageSettings />
                </div>
                <WebLinksRow className={rowClass("ctrl-messages-web-links")} />
              </div>
            )}

            {section === "shortcuts" && <ShortcutsSettings />}

            {section === "plugins" && (
              <PluginsSettings
                key={remoteHost?.deviceId ?? "local"}
                revision={pluginsRevision}
                rowClass={rowClass}
                jumpTarget={pluginJump}
                onMobileBack={() => setMobilePane("list")}
              />
            )}

            {section === "notifications" &&
              (phone ? (
                <PhoneNotificationSettings phone={phone} rowClass={rowClass} />
              ) : noNotifications ? (
                <p className="gm-setting-desc">
                  {nativeMobile
                    ? "Pair this phone with a Mac to get notifications here."
                    : "Notifications are set up on the Mac itself."}
                </p>
              ) : (
                <NotificationSettings
                  rowClass={rowClass}
                  onConfigSynced={onConfigSynced}
                  pairedDevices={livePairedDevices}
                />
              ))}

            {/* ===================== REMOTE ACCESS ===================== */}
            {section === "remote" && (
              <MacComputers onPair={onPairingLink} reveal={jumpTarget?.section === "remote" ? jumpTarget.controlId : null}>
                <RemoteAccessSection
                  relayUrl={relayUrl}
                  relayUrlError={fieldErrors.relayUrl}
                  savingConfig={savingConfig}
                  liveRelayStatus={liveRelayStatus}
                  livePairedDevices={livePairedDevices}
                  rowClass={rowClass}
                  onRelayUrlChange={setRelayUrl}
                  onSaveRelayUrl={() => void handleSaveConfig()}
                  onBanner={setStatusBanner}
                  onScannedLink={onPairingLink}
                />
              </MacComputers>
            )}

            {/* ===================== IMPORT CLI SESSIONS ===================== */}
            {section === "import" && (
              <ImportSessionsSection
                rowClass={rowClass}
                onSessionsImported={onSessionsImported}
                onBackToWorkspace={onBackToWorkspace}
              />
            )}

            {hasUnsavedConfig && (
              <div className="gm-save-sticky" role="status">
                <span style={{ fontSize: 13, color: "var(--gm-accent-ink)", fontWeight: 550 }}>
                  Unsaved changes in daemon configuration.
                </span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="gm-ghost-btn"
                    disabled={savingConfig}
                    onClick={() => {
                      if (configBaseline) applyConfigToForm(configBaseline);
                      setStatusBanner(null);
                    }}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    className="gm-primary-btn"
                    disabled={savingConfig}
                    onClick={() => void handleSaveConfig()}
                  >
                    {savingConfig ? "Saving…" : "Save changes"}
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        <div className="gm-sr-only" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>
      </main>
    </div>
  );
}
