import { useUsage, UsagePercent } from "../usage/Usage";
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import {
  isBuiltinProvider,
  resolveSandboxMode,
  type ProviderId,
  type ChatSessionProvider,
  type ModelDescriptor,
  type PermissionMode,
  type ProviderCatalogSnapshot,
  type SandboxMode,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import {
  changeModel,
  isUnrestricted,
  modeChoices,
  modeText,
  pickedModel,
  pickRequest,
  usedMode,
  type ChatChoice,
} from "../lib/chat-options";
import { rememberedEffort } from "../lib/chat-preferences";
import { catalogProviders, effortLabel } from "../lib/providers";
import { providerName } from "../lib/provider-labels";
import { useBackHandler } from "../lib/back-stack";

export interface ChatSettingsProps {
  /** Shared workspaces use the host's catalog, never this device's accounts or preferences. */
  shared?: boolean;
  usageAccount?: (provider: ChatSessionProvider) => string | null | undefined;
  provider: ChatSessionProvider;
  /** What each provider's CLI reports, empty until the daemon has asked them. */
  catalogs: readonly ProviderCatalogSnapshot[];
  choice: ChatChoice;
  /** Room for the notice that a switch puts above the composer, which the panel must not cover. */
  leavesRoom: boolean;
  modeDisabled: boolean;
  /** Explicit per-chat OS write sandbox override; null/undefined inherits workspace default. */
  sandboxMode?: SandboxMode | null;
  /** Workspace default OS write sandbox mode (defaults to "off"). */
  workspaceSandboxMode?: SandboxMode;
  onPick: (provider: ChatSessionProvider, change: UpdateChatSettingsRequest) => void;
  onPickMode: (mode: PermissionMode) => void;
  onPickSandbox?: (mode: SandboxMode | null) => void;
}

/** The providers a chat can use now. A daemon that does not report its modes cannot move a chat. */
export function usableProviders(
  catalogs: readonly ProviderCatalogSnapshot[],
  current: ChatSessionProvider,
): ChatSessionProvider[] {
  return catalogProviders(catalogs, current).filter((id) => {
    if (id === current) return true;
    const catalog = catalogs.find((c) => c.provider === id);
    // An agent of the user's own may list no models, and then runs its default.
    return Boolean(
      catalog?.enabled && catalog.available && catalog.accessModes &&
        (catalog.models.length > 0 || !isBuiltinProvider(id)),
    );
  });
}

/** Two buttons under the message box: one for the AI, its model and effort, one for permissions. */
export function ChatSettings({
  shared = false,
  usageAccount,
  provider,
  catalogs,
  choice,
  leavesRoom,
  modeDisabled,
  sandboxMode,
  workspaceSandboxMode,
  onPick,
  onPickMode,
  onPickSandbox,
}: ChatSettingsProps) {
  const [open, setOpen] = useState<"model" | "mode" | null>(null);
  const personalUsage = useUsage();
  const usage = shared ? null : personalUsage;
  const [seen, setSeen] = useState(provider);
  const snapshot = (id: ChatSessionProvider) => catalogs.find((c) => c.provider === id);
  const models = snapshot(provider)?.models ?? [];
  const picked = pickedModel(provider, models, choice);
  const modes = modeChoices(provider, snapshot(provider), choice.mode, picked.model);
  const mode = usedMode(modes, choice.mode);
  const unrestricted = isUnrestricted(provider, mode);
  const effectiveSandbox = !shared
    ? resolveSandboxMode(sandboxMode, workspaceSandboxMode)
    : "off";
  const sandboxActive = effectiveSandbox === "workspace-write";
  const inheritedLabel = workspaceSandboxMode === "workspace-write" ? "Workspace-Write" : "Off";
  const effort = picked.effort && effortLabel(picked.effort, picked.model);

  const speeds = !shared ? picked.model?.speeds : undefined;
  const activeSpeed = speeds?.find(s => s.id === choice.speed);
  const pickModel = (model: ModelDescriptor) => {
    const change = changeModel(
      seen, model,
      seen === provider ? picked.effort : shared ? undefined : rememberedEffort(seen, snapshot(seen)),
      seen === provider ? picked.model?.id : undefined,
    );
    const keepsSpeed = seen === provider && model.speeds?.some(s => s.id === choice.speed);
    onPick(seen, choice.speed ? { ...change, speed: keepsSpeed ? choice.speed : null } : change);
  };
  const pickEffort = (level: string) => {
    if (picked.model) onPick(provider, pickRequest(provider, picked.model, level));
  };
  const seenModels = snapshot(seen)?.models ?? [];

  return (
    <>
      <button
        type="button"
        className="ws-select-pill ws-pick ws-pick-model"
        aria-haspopup="dialog"
        aria-label={`AI and model: ${[providerName(provider), picked.label, effort, activeSpeed?.label].filter(Boolean).join(", ")}`}
        onClick={() => {
          setSeen(provider);
          setOpen("model");
        }}
      >
        <ProviderMark provider={provider} />
        <span className="ws-pick-text">{picked.label}</span>
        {effort && <span className="ws-pick-rest"><span className="ws-pick-dot">· </span>{effort}</span>}
        <span className="ws-pick-caret" aria-hidden="true">▾</span>
        {activeSpeed && <span className="ws-speed-mark" title={activeSpeed.label}>
          <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8"
            strokeLinejoin="round" fill="none" aria-hidden="true"><path d="M14 2 4 14h7l-1 8 10-12h-7z" /></svg>
          <span>{activeSpeed.label}</span>
        </span>}
      </button>
      <button
        type="button"
        className={`ws-select-pill ws-pick ws-pick-mode${unrestricted ? " full" : ""}${sandboxActive ? " sandbox-on" : ""}`}
        aria-haspopup="dialog"
        aria-label={`Permissions: ${modeText(provider, mode).label}${sandboxActive ? ", OS write sandbox active" : ""}`}
        disabled={modeDisabled}
        onClick={() => setOpen("mode")}
      >
        {unrestricted ? <Warning /> : <Shield />}
        <span className="ws-pick-text">{modeText(provider, mode).label}</span>
        {sandboxActive && <span className="ws-pick-sandbox">· Sandbox</span>}
        <span className="ws-pick-caret" aria-hidden="true">▾</span>
      </button>

      <Panel
        open={open === "model"}
        className="ws-model-panel"
        title="AI and model"
        showDone
        reserve={leavesRoom ? 56 : 0}
        onClose={() => setOpen(null)}
      >
        <div className="ws-panel-two">
          <div className="ws-panel-list ws-panel-providers" role="group" aria-label="AI">
            {usage && <div className="usage-caption">AI · {usage.used ? "Used" : "Remaining"}</div>}
            {usableProviders(catalogs, provider).map((id) => (
              <button
                key={id}
                type="button"
                className="ws-panel-item"
                aria-pressed={seen === id}
                onClick={() => setSeen(id)}
              >
                <ProviderMark provider={id} />
                <span className="ws-panel-name">{providerName(id)}</span>
                {usage && isBuiltinProvider(id) && <UsagePercent provider={id} accountId={open === "model" ? usageAccount?.(id) : undefined}
                  model={id === provider ? picked.model?.id : snapshot(id)?.models[0]?.id} />}
              </button>
            ))}
          </div>
          <div
            key={seen}
            className="ws-panel-list"
            role="group"
            aria-label={`${providerName(seen)} models`}
          >
            {seenModels.map((model) => (
              <button
                key={model.id}
                type="button"
                className="ws-panel-item"
                aria-pressed={seen === provider && model.id === picked.model?.id}
                onClick={() => pickModel(model)}
              >
                <span className="ws-panel-name">{model.label}</span>
              </button>
            ))}
            {seenModels.length === 0 &&
              (!isBuiltinProvider(seen) && snapshot(seen)?.available ? (
                <button
                  type="button"
                  className="ws-panel-item"
                  aria-pressed={seen === provider}
                  onClick={() => onPick(seen, { model: null, reasoningEffort: null })}
                >
                  <span className="ws-panel-name">Default model</span>
                </button>
              ) : (
                <p className="ws-panel-note">
                  {snapshot(seen)?.error?.message ?? "The list of models is not here yet."}
                </p>
              ))}
          </div>
        </div>
        {usage && <button type="button" className="usage-link" onClick={(event) => {
          event.currentTarget.closest("dialog")?.close();
          usage.open();
        }}>Usage &amp; history →</button>}
        <div className="ws-panel-effort">
          <h3>{seen === provider && picked.model ? `Effort for ${picked.label}` : "Effort"}</h3>
          {!isBuiltinProvider(seen) && seenModels.length === 0 ? (
            <p>This agent has no effort setting</p>
          ) : seen !== provider || (!picked.model && picked.efforts.length === 0) ? (
            <p>Choose a model first</p>
          ) : picked.efforts.length === 0 ? (
            <p>This model has no effort setting</p>
          ) : (
            <div className="ws-panel-segments" role="group" aria-label="Effort">
              {picked.efforts.map((level) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={level === picked.effort}
                  onClick={() => pickEffort(level)}
                >
                  {effortLabel(level, picked.model)}
                </button>
              ))}
            </div>
          )}
        </div>
        {seen === provider && !!speeds?.length && picked.model && (
          <div className="ws-panel-effort ws-speed">
            <h3>Speed</h3>
            <div className="ws-panel-segments" role="group" aria-label="Speed">
              {[{ id: "", label: "Standard" }, ...speeds].map(({ id, label }) => (
                <button key={id} type="button" aria-pressed={id === (activeSpeed?.id ?? "")}
                  onClick={() => onPick(provider, { model: picked.model!.id, speed: id || null })}>
                  {label}
                </button>
              ))}
            </div>
            <p>{provider === "claude" ? "Fast uses separate usage credits." : "Higher speeds use more of your allowance."}</p>
          </div>
        )}
      </Panel>

      <Panel
        open={open === "mode"}
        className="ws-mode-panel"
        title={`${providerName(provider)} permissions`}
        reserve={0}
        onClose={() => setOpen(null)}
      >
        <div className="ws-panel-list" role="group" aria-label="Permissions">
          {modes.map((item) => (
            <button
              key={item}
              type="button"
              className={`ws-panel-item${isUnrestricted(provider, item) ? " full" : ""}`}
              aria-pressed={item === mode}
              onClick={(event) => {
                onPickMode(item);
                event.currentTarget.closest("dialog")?.close();
              }}
            >
              <span className="ws-panel-name">
                {isUnrestricted(provider, item) && <Warning />}
                {modeText(provider, item).label}
                <small>{modeText(provider, item).detail}</small>
              </span>
            </button>
          ))}
        </div>
        {!shared && onPickSandbox && (
          <div className="ws-sandbox-section">
            <h3>OS write sandbox (macOS)</h3>
            <div className="ws-panel-segments ws-sandbox-segments" role="group" aria-label="OS write sandbox">
              {(
                [
                  { value: null, label: `Inherit (${inheritedLabel})` },
                  { value: "off", label: "Off" },
                  { value: "workspace-write", label: "Workspace-Write" },
                ] as const
              ).map(({ value, label }) => {
                const selected = (sandboxMode ?? null) === value;
                return (
                  <button
                    key={value ?? "inherit"}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onPickSandbox(value)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="ws-sandbox-hint">
              Restricts disk writes to the active workspace, git metadata, and temp/cache dirs — not outbound internet access (including for Codex). Applies on next turn.
            </p>
          </div>
        )}
      </Panel>
    </>
  );
}

/** Over the composer on a wide screen, from the bottom edge on a phone. */
export function Panel({
  open,
  className,
  title,
  showDone,
  reserve,
  onClose,
  children,
}: {
  open: boolean;
  className: string;
  title: string;
  showDone?: boolean;
  reserve: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  useBackHandler(open, () => dialog.current?.close());

  useEffect(() => {
    const panel = dialog.current;
    if (!open || !panel) return;
    const button = panel.ownerDocument.activeElement?.getBoundingClientRect();
    const composer = panel.closest(".ws-composer-box");
    const place = () => {
      const box = composer?.getBoundingClientRect();
      if (!box) return;
      const left = Math.min(button?.left ?? box.left, window.innerWidth - panel.offsetWidth - 8);
      panel.style.setProperty("--panel-left", `${Math.max(8, left)}px`);
      panel.style.setProperty("--panel-bottom", `${window.innerHeight - box.top + 8 + reserve}px`);
    };
    if (!panel.open) panel.showModal();
    place();
    for (const chosen of panel.querySelectorAll('.ws-panel-item[aria-pressed="true"]')) {
      chosen.scrollIntoView({ block: "nearest" });
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
    // The room is the same for as long as the panel is open, so that picking does not move it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Safari has no closedby="any", so a tap on the backdrop is handled here.
  const outside = (event: PointerEvent<HTMLDialogElement>) => {
    if ("closedBy" in HTMLDialogElement.prototype) return false;
    const box = event.currentTarget.getBoundingClientRect();
    return (
      event.clientX < box.left ||
      event.clientX > box.right ||
      event.clientY < box.top ||
      event.clientY > box.bottom
    );
  };

  return (
    <dialog
      ref={dialog}
      className={`ws-panel ${className}`}
      aria-label={title}
      {...({ closedby: "any" } as object)}
      onClose={onClose}
      onPointerDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutside.current && outside(e)) e.currentTarget.close();
      }}
    >
      {open && (
        <div className="ws-panel-body">
          <div className="ws-panel-head">
            <h2>{title}</h2>
            {showDone && (
              <button type="button" onClick={() => dialog.current?.close()}>
                Done
              </button>
            )}
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

const MARKS: Record<ProviderId, string> = {
  claude: "Cl",
  codex: "Cx",
  antigravity: "Ag",
  gemini: "Ge",
};

export function ProviderMark({ provider }: { provider: ChatSessionProvider }) {
  return (
    <span className={`ws-mark ${provider}`} aria-hidden="true">
      {isBuiltinProvider(provider) ? MARKS[provider] : providerName(provider).slice(0, 2).toUpperCase()}
    </span>
  );
}

/** Stands for the permission where a phone has no room for its name. */
function Shield() {
  return (
    <svg className="ws-mode-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.8 13.2 3.7v3.9c0 3.1-2.1 5.4-5.2 6.6-3.1-1.2-5.2-3.5-5.2-6.6V3.7L8 1.8Z" />
    </svg>
  );
}

function Warning() {
  return (
    <svg className="ws-warn-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.5 15 14H1L8 1.5Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M8 6.2v3.6M8 11.6v.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
