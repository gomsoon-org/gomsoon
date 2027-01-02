import { Fragment, memo } from "react";
import type { ActivityDisplay, ChatMessage, ChatSessionProvider } from "@gomsoon/protocol";
import type { groupSwitchesByMessage } from "../accounts/chat-account-view";

import { formatMessageTimestamp } from "../lib/format-timestamp";
import { providerName } from "../lib/provider-labels";
import { AccountSwitchNotice } from "./AccountSwitchNotice";
import { SentAttachments } from "./attachments/SentAttachments";
import { workLabel, type conversation } from "./conversation";
import { ForkMenu } from "./ForkMenu";
import { InterruptedNotice } from "./InterruptedNotice";
import { MarkdownContent } from "./MarkdownContent";
import { SecretRevealProvider } from "./MaskedText";
import { MessageCopy } from "./MessageCopy";
import { ReplyFiles } from "./ReplyFiles";
import { InlineScheduleCards } from "../schedules/InlineScheduleCard";
import { ToolActivity } from "./ToolActivity";

type Notices = NonNullable<ReturnType<ReturnType<typeof groupSwitchesByMessage>["get"]>>;

interface TimelineMessageProps {
  msg: ChatMessage;
  sourceId?: string;
  sessionId: string;
  cwd: string;
  /** The person who wrote the message or asked for the reply, in a shared chat. */
  author?: string;
  /** The chat's provider, for a message that does not name its own. */
  provider: ChatSessionProvider;
  reply: ReturnType<ReturnType<typeof conversation>["replies"]["get"]>;
  /** The IDs of the parts that still wait for an answer, as text so that they compare by value. */
  unanswered: string;
  movedFrom?: ChatSessionProvider;
  movedTo?: ChatSessionProvider;
  /** A waiting turn is not streaming, although its reply is still open. */
  isStreaming: boolean;
  isPaused?: boolean;
  pausedAt?: string;
  activityDisplay?: ActivityDisplay;
  onRewind?: (message: ChatMessage) => void;
  /** Absent where this message cannot be forked from. */
  onFork?: (message: ChatMessage) => void;
  onEdit?: () => void;
  notices?: Notices;
  /** Times of an earlier day also show the date, so a new day draws the messages again. */
  today: string;
}

const NO_NOTICES: Notices = [];

/** The account notices are grouped anew with every change, so they compare one by one. */
function sameProps(before: TimelineMessageProps, after: TimelineMessageProps): boolean {
  const { notices: old = NO_NOTICES, ...was } = before;
  const { notices = NO_NOTICES, ...is } = after;
  return old.length === notices.length && old.every((notice, i) => notice === notices[i]) &&
    (Object.keys({ ...was, ...is }) as (keyof typeof was)[]).every((key) => Object.is(was[key], is[key]));
}

/** One message. While a reply streams, the messages before it are not drawn again. */
export const TimelineMessage = memo(function TimelineMessage({
  msg, sourceId, sessionId, cwd, author, provider, reply, unanswered, movedFrom, movedTo, isStreaming, isPaused, pausedAt, activityDisplay, onRewind, onFork, onEdit, notices,
}: TimelineMessageProps) {
  const waits = unanswered.split(",");
  const work = workLabel(msg.toolCalls, reply?.notes.length ?? 0);
  if (msg.plugin) {
    return (
      <p className="pl-note" data-message-id={msg.id}>
        {msg.plugin.name} · {msg.text} · {formatMessageTimestamp(msg.timestamp)}
      </p>
    );
  }
  const hasActivity = Boolean(
    work.text || msg.toolCalls.length > 0 || msg.thoughts?.length || msg.plan?.entries.length,
  );
  const content = (<>
    {(hasActivity || isStreaming || isPaused) && (
      <ToolActivity
        agentId={sessionId}
        calls={msg.toolCalls}
        thoughts={msg.thoughts}
        plan={msg.plan}
        streaming={isStreaming}
        paused={Boolean(isPaused)}
        hasText={Boolean(msg.text.trim())}
        work={work}
        notes={reply?.notes ?? []}
        cwd={cwd}
        displayMode={activityDisplay}
        startedAt={msg.startedAt ?? msg.timestamp}
        endedAt={msg.endedAt}
        pausedAt={pausedAt}
        interrupted={msg.interrupted}
        hostError={msg.hostError}
      />
    )}
    {msg.role === "assistant" && msg.toolCalls.length > 0 && (
      <InlineScheduleCards calls={msg.toolCalls} />
    )}
    {reply ? reply.visible.map(part => part.question ? (
      <section key={part.id} className="ws-question" data-pending-question={waits.includes(part.id) ? "" : undefined} tabIndex={-1}>
        <MarkdownContent text={part.text} cwd={cwd} />
      </section>
    ) : <MarkdownContent key={part.id} text={part.text} cwd={cwd} />) :
      msg.role === "user" ? <div className="ws-user-text">{msg.text}</div> :
      <MarkdownContent text={msg.text} cwd={cwd} />}
  </>);
  const body = (
    <Fragment>
      {movedFrom && movedTo && (
        <p className="ws-moved">
          Switched from {providerName(movedFrom)} to{" "}
          {providerName(movedTo)}
        </p>
      )}
      <article
        data-message-id={msg.id}
        className={`ws-msg ${msg.role === "user" ? "ws-msg-user" : "ws-msg-assistant"}`}
      >
        {(msg.role !== "user" || author) && (
          <div className="ws-msg-head">
            <strong className={`ws-msg-author ${msg.role}`}>
              {[msg.role !== "user" &&
                // Nobody knows which one wrote a shared reply from before sharing.
                (author && !msg.provider ? "Assistant" : providerName(msg.provider ?? provider)), author].filter(Boolean).join(" · ")}
            </strong>
            {msg.role !== "user" && (
              <span className="gm-mono">
                {formatMessageTimestamp(msg.timestamp)}
              </span>
            )}
          </div>
        )}

        {msg.attachments?.length ? (
          <SentAttachments sessionId={sessionId} attachments={msg.attachments} />
        ) : null}

        {msg.role === "assistant" ? (
          <ReplyFiles sessionId={sessionId} messageId={sourceId ?? msg.id}>{content}</ReplyFiles>
        ) : content}
        {msg.role === "user" && (
          <div className="ws-user-actions">
            <span>{formatMessageTimestamp(msg.timestamp)}</span>
            {onRewind && msg.rewind && !msg.omitted && (
              <button type="button" aria-label="Rewind to here" title="Rewind to here"
                onClick={() => onRewind(msg)}>
                <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 4v6h6M3 10a9 9 0 1 1 2.5 8" />
                </svg>
              </button>
            )}
            {!msg.streaming && msg.text.trim() && <MessageCopy text={msg.text} user />}
            {onFork && <ForkMenu onFork={() => onFork(msg)} />}
          </div>
        )}
      </article>
      {msg.role !== "user" && (onFork ? (
        <div className="ws-reply-actions">
          {!msg.streaming && msg.text.trim() && <MessageCopy text={msg.text} user={false} />}
          <ForkMenu onFork={() => onFork(msg)} />
        </div>
      ) : !msg.streaming && msg.text.trim() && (
        <MessageCopy text={msg.text} user={false} />
      ))}
      {msg.interrupted && (
        <InterruptedNotice onEdit={onEdit ?? null} />
      )}
      {notices?.map((notice) => (
        <AccountSwitchNotice key={notice.id} notice={notice} />
      ))}
    </Fragment>
  );
  return msg.role === "assistant" ? <SecretRevealProvider>{body}</SecretRevealProvider> : body;
}, sameProps);
