import { useId, useRef, useState, type PointerEvent } from "react";
import type {
  ChatSessionProvider,
  ModelDescriptor,
  PermissionMode,
  UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { changeModel, chatOptions, modeText, type ChatChoice } from "../lib/chat-options";
import { effortLabel } from "../lib/providers";
import { useBackHandler } from "../lib/back-stack";

export interface ChatSettingsProps {
  provider: ChatSessionProvider;
  /** The provider's CLI model list, empty when the CLI could not give one. */
  catalog: ModelDescriptor[];
  choice: ChatChoice;
  disabled: boolean;
  onChange: (change: UpdateChatSettingsRequest) => void;
}

const NO_MODEL = "Default model";

function effortName(level: string): string {
  return level ? effortLabel(level) : "Default effort";
}

/** Separate controls on a wide screen; on a phone one button that opens all of them. */
export function ChatSettings({ provider, catalog, choice, disabled, onChange }: ChatSettingsProps) {
  const options = chatOptions(provider, catalog, choice);
  const { models, modes, mode } = options;
  const model = models.find((m) => m.id === options.model);
  const effort = options.effort ?? "";
  // Leaving the effort to the CLI is what an unsaved effort means, and a choice of its own where
  // the list names no default.
  const offersDefault = options.efforts.length > 0 && (!effort || !model?.defaultReasoningLevel);
  const efforts = offersDefault ? ["", ...options.efforts] : options.efforts;
  const full = mode === "full";

  const dialog = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const id = useId();
  const [sheetOpen, setSheetOpen] = useState(false);
  useBackHandler(sheetOpen, () => dialog.current?.close());

  const pickModel = (next: string) => onChange(changeModel(provider, catalog, choice, next));
  // The effort alone, so that a model the chat only reports is not remembered as the person's pick.
  const pickEffort = (level: string) => onChange({ reasoningEffort: level || null });
  const pickMode = (next: PermissionMode) => onChange({ mode: next });

  const open = () => {
    const sheet = dialog.current;
    if (!sheet) return;
    sheet.showModal();
    setSheetOpen(true);
    // Also scrolls a long model list to the chosen model.
    sheet.querySelector<HTMLInputElement>("input:checked")?.focus();
  };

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
    <>
      {models.length > 0 && (
        <select
          aria-label="Model"
          className="ws-select-pill ws-wide-only ws-model-pill gm-mono"
          value={model?.id ?? ""}
          title={model?.label ?? NO_MODEL}
          disabled={disabled}
          onChange={(e) => pickModel(e.target.value)}
        >
          {!model && (
            <option value="" disabled>
              {NO_MODEL}
            </option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      )}
      {efforts.length > 0 && (
        <select
          aria-label="Effort"
          className="ws-select-pill ws-wide-only ws-fit-pill gm-mono"
          value={effort}
          disabled={disabled}
          onChange={(e) => pickEffort(e.target.value)}
        >
          {efforts.map((level) => (
            <option key={level} value={level}>
              {effortName(level)}
            </option>
          ))}
        </select>
      )}
      <span className={`ws-wide-only ws-access${full ? " full" : ""}`}>
        {full && <Warning />}
        <select
          aria-label="Access mode"
          className="ws-select-pill"
          title={modeText(provider, mode).detail}
          value={mode}
          disabled={disabled}
          onChange={(e) => pickMode(e.target.value as PermissionMode)}
        >
          {modes.map((item) => (
            <option key={item} value={item}>
              {modeText(provider, item).label}
            </option>
          ))}
        </select>
      </span>

      <button
        type="button"
        className={`ws-select-pill ws-phone-only ws-settings-button${full ? " full" : ""}`}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={open}
      >
        {full && <Warning />}
        <span className="sr-only">Chat settings: </span>
        {/* A long model name gives way, so that the access mode stays readable. */}
        <span className="ws-settings-model">{model?.label ?? NO_MODEL}</span>
        <span className="ws-settings-rest">
          {[efforts.length > 0 && effortName(effort), modeText(provider, mode).label]
            .filter(Boolean)
            .map((part) => ` · ${part}`)
            .join("")}
        </span>
        <span aria-hidden="true">▾</span>
      </button>
      <dialog
        ref={dialog}
        className="ws-settings-sheet"
        aria-label="Chat settings"
        {...({ closedby: "any" } as object)}
        onClose={() => setSheetOpen(false)}
        onPointerDown={(e) => {
          pressedOutside.current = outside(e);
        }}
        onPointerUp={(e) => {
          if (pressedOutside.current && outside(e)) e.currentTarget.close();
        }}
      >
        <form method="dialog" className="ws-sheet-body">
          {models.length > 0 && (
            <fieldset disabled={disabled}>
              <legend>Model</legend>
              <div className="ws-sheet-list ws-sheet-models">
                {models.map((m) => (
                  <label key={m.id}>
                    <input
                      type="radio"
                      name={`${id}-model`}
                      checked={m.id === model?.id}
                      onChange={() => pickModel(m.id)}
                    />
                    <span>{m.label}</span>
                    {m.isDefault && <em>default</em>}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {efforts.length > 0 && (
            <fieldset disabled={disabled}>
              <legend>Effort</legend>
              <div className="ws-segments">
                {efforts.map((level) => (
                  <label key={level}>
                    <input
                      type="radio"
                      name={`${id}-effort`}
                      checked={level === effort}
                      onChange={() => pickEffort(level)}
                    />
                    {effortName(level)}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <fieldset disabled={disabled}>
            <legend>Access</legend>
            <div className="ws-sheet-list">
              {modes.map((item) => (
                <label key={item} className={item === "full" ? "full" : undefined}>
                  <input
                    type="radio"
                    name={`${id}-access`}
                    checked={item === mode}
                    onChange={() => pickMode(item)}
                  />
                  <span>
                    {item === "full" && <Warning />}
                    {modeText(provider, item).label}
                    <small>{modeText(provider, item).detail}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <button type="submit" className="ws-btn primary">
            Done
          </button>
        </form>
      </dialog>
    </>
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
