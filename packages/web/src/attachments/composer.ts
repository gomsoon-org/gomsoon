import { useSyncExternalStore } from "react";
import { attachmentUploadApi, removeAttachment } from "../api";
import { newRequestId } from "../failed-sends";
import { sharedRemoteClient } from "../remote-client";
import { AttachmentDrafts } from "./drafts";
import { prepareFile } from "./prepare";
import { uploadAttachment } from "./upload";

/** One store for the app, so picked files survive switching chats and views. */
export const attachmentDrafts = new AttachmentDrafts({
  newId: newRequestId,
  prepare: prepareFile,
  upload: (sessionId, file, options) =>
    uploadAttachment(attachmentUploadApi, sessionId, file, options),
  remove: removeAttachment,
  reconnection: () => sharedRemoteClient.reconnection(),
});

export function useAttachmentDrafts(sessionId: string) {
  const items = useSyncExternalStore(
    attachmentDrafts.subscribe,
    () => attachmentDrafts.items(sessionId),
    () => attachmentDrafts.items(sessionId),
  );
  const notice = useSyncExternalStore(
    attachmentDrafts.subscribe,
    () => attachmentDrafts.notice(sessionId),
    () => attachmentDrafts.notice(sessionId),
  );
  return { items, notice };
}

export function carriesFiles(data: DataTransfer | null): boolean {
  return Boolean(data?.types.includes("Files"));
}
