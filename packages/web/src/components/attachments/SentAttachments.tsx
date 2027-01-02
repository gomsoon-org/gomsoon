import { useEffect, useState } from "react";
import type { ChatAttachment } from "@gomsoon/protocol";
import { loadAttachmentBlob } from "../../attachments/download";
import { cachedPreview, loadPreview } from "../../attachments/previews";
import { AttachmentList, VISIBLE_ROWS } from "./AttachmentList";

export function SentAttachments({
  sessionId,
  attachments,
}: {
  sessionId: string;
  attachments: readonly ChatAttachment[];
}) {
  const [showAll, setShowAll] = useState(false);
  const [, setLoaded] = useState(0);
  const shown = showAll ? attachments : attachments.slice(0, VISIBLE_ROWS);

  useEffect(() => {
    let active = true;
    for (const attachment of shown) {
      if (!attachment.mimeType.startsWith("image/")) continue;
      void loadPreview(sessionId, attachment.id).then((changed) => {
        if (active && changed) setLoaded((n) => n + 1);
      });
    }
    return () => {
      active = false;
    };
  }, [sessionId, attachments, showAll]);

  return (
    <AttachmentList
      rows={attachments.map((a) => ({
        ...a,
        preview: cachedPreview(a.id),
        loadImage: a.mimeType.startsWith("image/")
          ? (signal) => loadAttachmentBlob(sessionId, a.id, { signal })
          : undefined,
      }))}
      showAll={showAll}
      onShowAllChange={setShowAll}
    />
  );
}
