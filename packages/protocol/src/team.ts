import { z } from "zod";
import { AttachmentIdSchema, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from "./attachments.js";
import type { ChatSessionProvider, PermissionMode } from "./index.js";

/**
 * Who sent a request. The host derives it from the authenticated connection and its own member
 * list, so there is no schema for it and no message carries one.
 */
export interface Actor {
  share: string;
  member: string;
  role: "owner" | "member";
  /** Rises when access changes, so work accepted under an earlier membership can be told apart. */
  epoch: number;
}

/** How long an invite can be claimed and approved, from when it was issued. */
const INVITE_LIFETIME_MS = 24 * 60 * 60 * 1000;

export interface Invite {
  /** Host time in milliseconds since 1970. */
  issued: number;
  state: "open" | "pending" | "closed";
  /** The authenticated device that asked first. No other device can be approved. */
  claimant?: string;
}

/** Fails closed: a clock that is unusable or behind the issue time proves nothing. */
function validTime(i: Invite, now: number): boolean {
  return Number.isFinite(now) && now >= i.issued;
}

/**
 * Whether approving right now makes `device` a member. Check this first: `transition` also returns a
 * closed invite when the approval came too late.
 */
export function canApprove(i: Invite, device: string, now: number): boolean {
  return (
    i.state === "pending" &&
    !!i.claimant &&
    i.claimant === device &&
    validTime(i, now) &&
    now < i.issued + INVITE_LIFETIME_MS
  );
}

/**
 * The invite after an action. An expired invite closes whatever the action was; a closed one never
 * opens again. Throws, changing nothing, when the action does not fit the invite. The host decides
 * beforehand who may act: only the owner approves, rejects and cancels.
 */
export function transition(
  i: Invite,
  action: "claim" | "approve" | "reject" | "cancel",
  device: string,
  now: number,
): Invite {
  if (i.state === "closed") throw new Error("This invite is closed");
  if (!validTime(i, now)) throw new Error("The time is not valid for this invite");
  if (now >= i.issued + INVITE_LIFETIME_MS || action === "cancel") return { ...i, state: "closed" };
  if (!device) throw new Error("A device is required");
  if (action === "claim" && i.state === "open") return { ...i, state: "pending", claimant: device };
  if (i.state !== "pending" || i.claimant !== device) {
    throw new Error("Another device claimed this invite, or none did");
  }
  return action === "claim" ? i : { ...i, state: "closed" };
}


/** Opaque and stable. Never a path, a name or a provider's own ID. */
export const TeamIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

/** Relative to the shared tree, with `/` between its parts. The host still resolves links itself. */
export const TeamPathSchema = z
  .string()
  .max(1024)
  .regex(/^[^\\\p{Cc}]+$/u)
  .refine(
    (path) =>
      !path.startsWith("~/") &&
      path !== "~" &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    { message: "Expected a path inside the shared tree" },
  );

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** An exact origin. Whether its address is public is for the host to check when it connects. */
export const TeamOriginSchema = z
  .string()
  .max(300)
  .regex(/^https:\/\/[a-z0-9.-]+(:\d+)?$/)
  .refine((origin) => parseUrl(origin)?.origin === origin, {
    message: "Expected an exact https origin",
  });

/** Shown when the owner decides whom to approve, so nothing invisible or reordering is allowed. */
const MemberNameSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
  .refine((name) => name === name.trim(), { message: "Expected no space around the name" });
const TitleSchema = z.string().max(200).regex(/^[^\p{Cc}]*\S[^\p{Cc}]*$/u);
const TextSchema = z.string().max(256 * 1024);
const CounterSchema = z.number().int().nonnegative().safe();
const InviteSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
/** The number that the owner compares with the one on the other person's screen. */
const ClaimCodeSchema = z.string().regex(/^\d{6}$/);

const TeamProviderSchema = z.enum([
  "claude",
  "codex",
  "gemini",
  "antigravity",
] as const satisfies readonly ChatSessionProvider[]);
const TeamModeSchema = z.enum(["full", "auto", "review", "edits", "ask", "plan"] as const satisfies readonly PermissionMode[]);

/** Only model choices travel to a member. Never include CLI paths, diagnostics or free-form descriptions. */
const ModelChoiceSchema = TitleSchema.refine((value) => !/[\\/]/.test(value));
const TeamModelSchema = z.object({
  id: ModelChoiceSchema,
  label: ModelChoiceSchema,
  provider: TeamProviderSchema,
  isDefault: z.boolean(),
  supportsReasoningEffort: z.boolean(),
  reasoningLevels: z.array(ModelChoiceSchema).max(32),
  defaultReasoningLevel: ModelChoiceSchema.optional(),
  aliases: z.array(ModelChoiceSchema).max(32).optional(),
  supportsAutoMode: z.boolean().optional(),
}).strict();

export const TeamProviderCatalogSchema = z.object({
  provider: TeamProviderSchema,
  enabled: z.literal(true),
  available: z.literal(true),
  binaryPath: z.null(),
  models: z.array(TeamModelSchema).max(1_000),
  discoveredAt: z.string().datetime(),
  accessModes: z.array(TeamModeSchema).max(TeamModeSchema.options.length),
}).strict().refine(({ models, provider }) => models.every((model) => model.provider === provider));
export type TeamProviderCatalog = z.infer<typeof TeamProviderCatalogSchema>;

const place = { tree: TeamIdSchema, chat: TeamIdSchema };
const envelope = { version: z.literal(1), share: TeamIdSchema, request: TeamIdSchema };

const request = <Action extends string, Body extends z.ZodTypeAny>(action: Action, body: Body) =>
  z.object({ ...envelope, action: z.literal(action), body }).strict();

/**
 * What a client asks of the host. The request ID is chosen by the client and kept on a retry, so
 * the host answers a repeat with what it already did. It is unique only within one member.
 */
export const TeamRequestSchema = z.discriminatedUnion("action", [
  request(
    "share",
    z.discriminatedUnion("op", [
      z.object({ op: z.literal("preview"), project: TeamIdSchema }).strict(),
      /** `preview` names exactly the file list that the owner was shown. */
      z.object({ op: z.literal("start"), project: TeamIdSchema, preview: TeamIdSchema }).strict(),
    ]),
  ),
  request(
    "invite",
    z.discriminatedUnion("op", [
      z.object({ op: z.literal("create") }).strict(),
      z.object({ op: z.literal("cancel"), invite: TeamIdSchema }).strict(),
    ]),
  ),
  /** The device is the one the connection authenticated. The name is only a label. */
  request(
    "claim",
    z.object({ invite: TeamIdSchema, secret: InviteSecretSchema, name: MemberNameSchema }).strict(),
  ),
  /** Names the device the owner was shown, so another claimant can never be approved instead. */
  request(
    "approve",
    z
      .object({ op: z.enum(["approve", "reject"]), invite: TeamIdSchema, device: TeamIdSchema })
      .strict(),
  ),
  request("revoke", z.object({ member: TeamIdSchema }).strict()),
  request("leave", z.object({}).strict()),
  request("end", z.object({}).strict()),
  /** Read one's own access. Only the owner can name a member to inspect or change. */
  request("aiAccess", z.union([
    z.object({}).strict(),
    z.object({ member: TeamIdSchema, allowed: z.boolean().optional() }).strict(),
  ])),
  request("login", z.object({ provider: TeamProviderSchema }).strict()),
  request("logout", z.object({ provider: TeamProviderSchema }).strict()),
  request(
    "history",
    z.discriminatedUnion("of", [
      z
        .object({
          of: z.literal("context"),
          tree: TeamIdSchema.optional(),
          chat: TeamIdSchema.optional(),
          /** The client can tell its user that file records are unreadable, and have that acknowledged. */
          recover: z.literal(true).optional(),
        })
        .strict(),
      /** Events after the last sequence number this client has. */
      z
        .object({
          of: z.literal("events"),
          after: CounterSchema,
          limit: z.number().int().min(1).max(500),
        })
        .strict(),
      /**
       * What still waits for this member alone, told again on this connection:
       * for a page that was not there when it was first said.
       */
      z.object({ of: z.literal("pending") }).strict(),
      /** Older messages of one chat; a null cursor starts at the newest. */
      z
        .object({
          of: z.literal("chat"),
          ...place,
          cursor: TeamIdSchema.nullable(),
          limit: z.number().int().min(1).max(500),
        })
        .strict(),
    ]),
  ),
  request(
    "send",
    z
      .object({
        /** The host refuses the message when the chat is not in this tree. */
        tree: TeamIdSchema,
        /** Null starts a new chat. */
        chat: TeamIdSchema.nullable(),
        provider: TeamProviderSchema,
        text: TextSchema,
        mode: TeamModeSchema.optional(),
        checked: TeamIdSchema.nullable().optional(),
        model: TitleSchema.optional(),
        reasoningEffort: TitleSchema.optional(),
        attachments: z.array(AttachmentIdSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
      })
      .strict()
      .refine((body) => /\S/.test(body.text) || (body.attachments?.length ?? 0) > 0, {
        message: "A message needs text or an attachment",
      }),
  ),
  request("typing", z.object({ ...place, active: z.boolean() }).strict()),
  request("cancel", z.object({ run: TeamIdSchema }).strict()),
  /** What members agree to for themselves, as against what the owner grants. */
  request(
    "consent",
    z.discriminatedUnion("to", [
      z
        .object({
          to: z.literal("permission"),
          run: TeamIdSchema,
          permission: TeamIdSchema,
          decision: z.enum(["allow_once", "deny"]),
        })
        .strict(),
      /** `notice` is the version of the text about trusting the host that the member read. */
      z
        .object({ to: z.literal("host_trust"), provider: TeamProviderSchema, notice: CounterSchema })
        .strict(),
    ]),
  ),
  /** Sent without a confirmation first; the host answers with one when runs would stop. */
  request("archive", z.object({ ...place, confirmation: TeamIdSchema.optional() }).strict()),
  request("restore", z.object(place).strict()),
  request("download", z.object({ tree: TeamIdSchema, path: TeamPathSchema }).strict()),
  /** A file sent with a message of that chat, by the reference its history gave. */
  request("attachment", z.object({ ...place, attachment: TeamIdSchema }).strict()),
  request("createTree", z.object({ name: TitleSchema, from: TeamIdSchema }).strict()),
  /** Acts on a held change only in the revision that was shown. */
  request(
    "resolve",
    z
      .object({
        tree: TeamIdSchema,
        change: TeamIdSchema,
        revision: CounterSchema,
        resolution: z.enum(["retry", "discard"]),
      })
      .strict(),
  ),
  /** `policy` is the version of the share's grants that the owner was looking at. */
  request(
    "grantFile",
    z
      .object({
        op: z.enum(["grant", "withdraw"]),
        tree: TeamIdSchema,
        path: TeamPathSchema,
        policy: CounterSchema,
      })
      .strict(),
  ),
  request(
    "grantOrigin",
    z.discriminatedUnion("op", [
      z
        .object({
          op: z.literal("grant"),
          origin: TeamOriginSchema,
          purpose: TitleSchema,
          policy: CounterSchema,
        })
        .strict(),
      z
        .object({ op: z.literal("withdraw"), origin: TeamOriginSchema, policy: CounterSchema })
        .strict(),
      /** Declines a destination that is waiting to be approved. Nothing is allowed by it. */
      z
        .object({ op: z.literal("dismiss"), origin: TeamOriginSchema, policy: CounterSchema })
        .strict(),
    ]),
  ),
  request("retry", z.object({ run: TeamIdSchema }).strict()),
  /** The shared files of a tree, one page at a time: those after `cursor` in the list's order. */
  request("files", z.object({ tree: TeamIdSchema, cursor: TeamPathSchema.nullable() }).strict()),
  /**
   * What a held change is, for its requester or the owner. The files come one
   * page at a time: those after `cursor` in the list's order.
   */
  request(
    "held",
    z.object({ tree: TeamIdSchema, change: TeamIdSchema, cursor: TeamPathSchema.nullable().optional() }).strict(),
  ),
  /** One file of a held change as the run left it, in the version of the change that was shown. */
  request(
    "heldFile",
    z.object({ tree: TeamIdSchema, change: TeamIdSchema, revision: CounterSchema, path: TeamPathSchema }).strict(),
  ),
]);
export type TeamRequest = z.infer<typeof TeamRequestSchema>;

/** Codes only: a message from the host could carry a path or an account. */
const TeamErrorCodeSchema = z.enum([
  "invalid",
  "not_allowed",
  "not_found",
  "stale",
  "expired",
  "sign_in_required",
  "unsupported",
  "isolation_failed",
  "interrupted",
  "unavailable",
  "failed",
]);

/** A file sent with a message. The reference means something in this share only. */
const TeamAttachmentSchema = z
  .object({
    attachment: TeamIdSchema,
    name: TitleSchema.regex(/^[^/\\]*$/),
    mimeType: z.string().max(127).regex(/^[a-z0-9][\w!#$&^.+-]*\/[a-z0-9][\w!#$&^.+-]*$/i),
    size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  })
  .strict();

const FileChangeSchema = z.object({ path: TeamPathSchema, change: z.enum(["added", "modified", "deleted"]) }).strict();
const FileChangesSchema = z.array(FileChangeSchema).max(10_000);
const HeldReasonSchema = z.enum(["conflict", "excluded", "unsupported", "interrupted", "requester_removed"]);

const ChatEventBodySchema = z.discriminatedUnion("of", [
  z
    .object({
      of: z.literal("chat"),
      ...place,
      title: TitleSchema,
      archived: z.boolean(),
      /** The host does not have the start of this chat. */
      truncated: z.boolean(),
    })
    .strict(),
  z
    .object({
      of: z.literal("message"),
      ...place,
      message: TeamIdSchema,
      /** Null in chats from before sharing. */
      member: TeamIdSchema.nullable(),
      run: TeamIdSchema.nullable(),
      role: z.enum(["user", "assistant"]),
      text: TextSchema,
      createdAt: z.string().datetime(),
      attachments: z.array(TeamAttachmentSchema).min(1).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    })
    .strict(),
  /** More text at the end of a message. */
  z
    .object({
      of: z.literal("delta"),
      ...place,
      message: TeamIdSchema,
      run: TeamIdSchema,
      text: TextSchema,
    })
    .strict(),
  z
    .object({
      of: z.literal("tool"),
      ...place,
      run: TeamIdSchema.nullable(),
      call: TeamIdSchema,
      name: TitleSchema,
      status: z.enum(["pending", "running", "done", "error"]),
      /** Null when the host hides it because it cannot tell whether it stays inside the share. */
      detail: TextSchema.nullable(),
    })
    .strict(),
]);

const change = {
  of: z.literal("change"),
  tree: TeamIdSchema,
  change: TeamIdSchema,
  run: TeamIdSchema,
  revision: CounterSchema,
};

const event = <Type extends string, Body extends z.ZodTypeAny>(type: Type, body: Body) =>
  z
    .object({
      ...envelope,
      /** The host's order within a share, without gaps. */
      seq: CounterSchema.min(1),
      type: z.literal(type),
      body,
    })
    .strict();

/**
 * The shared history, which every approved member can read. Sign-in, invites, usage and what the
 * owner decides on are in `TeamResponseSchema`. `request` is the request that caused the event; the
 * host makes one for what it does on its own.
 */
export const TeamEventSchema = z.discriminatedUnion("type", [
  event(
    "state",
    z.union([
      z.object({ of: z.literal("share"), state: z.literal("active"), name: TitleSchema }).strict(),
      z.object({ of: z.literal("share"), state: z.literal("ended") }).strict(),
      z
        .object({
          of: z.literal("member"),
          member: TeamIdSchema,
          name: MemberNameSchema,
          role: z.enum(["owner", "member"]),
          state: z.enum(["joined", "left", "removed"]),
        })
        .strict(),
      z
        .object({
          of: z.literal("tree"),
          tree: TeamIdSchema,
          name: TitleSchema,
          revision: CounterSchema,
          state: z.enum(["active", "removed"]),
        })
        .strict(),
      /** Finishing a run does not mean its changes were applied; `file` events tell that. */
      z
        .object({
          of: z.literal("run"),
          ...place,
          run: TeamIdSchema,
          member: TeamIdSchema,
          provider: TeamProviderSchema,
          state: z.enum(["queued", "running", "completed", "failed", "cancelled", "interrupted"]),
        })
        .strict(),
    ]),
  ),
  event("chat", ChatEventBodySchema),
  event(
    "file",
    z.union([
      z.object({ ...change, state: z.literal("applied"), files: FileChangesSchema }).strict(),
      /** Without file names, which may be of files that are not shared. */
      z.object({ ...change, state: z.literal("held"), reason: HeldReasonSchema }).strict(),
      z.object({ ...change, state: z.literal("discarded") }).strict(),
      z
        .object({
          of: z.literal("access"),
          tree: TeamIdSchema,
          path: TeamPathSchema,
          shared: z.boolean(),
        })
        .strict(),
    ]),
  ),
  event(
    "permission",
    z
      .object({
        run: TeamIdSchema,
        permission: TeamIdSchema,
        state: z.enum(["waiting", "resolved"]),
      })
      .strict(),
  ),
  event("limit", z.object({ run: TeamIdSchema, state: z.enum(["waiting", "cleared"]) }).strict()),
  event("error", z.object({ code: TeamErrorCodeSchema, run: TeamIdSchema.nullable() }).strict()),
]);
export type TeamEvent = z.infer<typeof TeamEventSchema>;

/** Who is typing. Sent to connected members only and never recorded, so it has no sequence number. */
export const TeamTypingSchema = z
  .object({
    version: z.literal(1),
    share: TeamIdSchema,
    type: z.literal("typing"),
    body: z.object({ ...place, member: TeamIdSchema, active: z.boolean() }).strict(),
  })
  .strict();
export type TeamTyping = z.infer<typeof TeamTypingSchema>;

const VerificationUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (value) => {
      const url = parseUrl(value);
      return url?.protocol === "https:" && !url.username && !url.password;
    },
    { message: "Expected an https page" },
  );

const response = <Type extends string, Body extends z.ZodTypeAny>(type: Type, body: Body) =>
  z.object({ ...envelope, type: z.literal(type), body }).strict();

/**
 * What the host tells one device about its own request, or the owner about a decision to make. It
 * must reach nobody else and must not be recorded in the shared history.
 */
export const TeamResponseSchema = z.discriminatedUnion("type", [
  /** `seq` is the last event the request caused so far. */
  response("context", z.object({
    member: TeamIdSchema, paths: z.array(TeamPathSchema), version: TeamIdSchema.nullable(), latest: CounterSchema.optional(),
    /** Some of what this chat read cannot be checked: `version` names that, and a message has to name it. */
    unreadable: z.literal(true).optional(),
  }).strict()),
  response("aiAccess", z.object({
    member: TeamIdSchema,
    allowed: z.boolean(),
    catalogs: z.array(TeamProviderCatalogSchema).max(TeamProviderSchema.options.length),
  }).strict()),
  response("accepted", z.object({ seq: CounterSchema, run: TeamIdSchema.nullable() }).strict()),
  response("error", z.object({ code: TeamErrorCodeSchema }).strict()),
  /** For the owner, before sharing starts. */
  response(
    "preview",
    z
      .object({
        preview: TeamIdSchema,
        policy: CounterSchema,
        /** The project's folders now. A worktree added later is shared too. */
        trees: z
          .array(
            z
              .object({ tree: TeamIdSchema, name: TitleSchema, chats: CounterSchema, archived: CounterSchema })
              .strict(),
          )
          .max(1_000),
        /** The files sent with those chats' messages. */
        attachments: z.array(TeamAttachmentSchema.extend(place).strict()).max(10_000),
        files: z
          .array(
            z
              .object({
                tree: TeamIdSchema,
                path: TeamPathSchema,
                excluded: z.enum(["protected", "ignored", "outside", "owner"]).nullable(),
              })
              .strict(),
          )
          .max(10_000),
        /** How many files are not in the list. */
        omitted: CounterSchema,
        /** Workspaces whose folder is gone, so that nothing says whether they are part of the project. */
        unplaced: CounterSchema,
        /** Private runs and automations that have to end first. */
        runs: CounterSchema,
        automations: CounterSchema,
        /** What the owner has to be told before agreeing. */
        notices: z.array(z.enum(["history", "command_output", "linux_only", "future_worktrees"])).max(4),
      })
      .strict(),
  ),
  response(
    "invite",
    z
      .object({ invite: TeamIdSchema, secret: InviteSecretSchema, expiresAt: z.string().datetime() })
      .strict(),
  ),
  /** For the claimant, who learns nothing about the workspace before the approval. */
  response(
    "claim",
    z.discriminatedUnion("state", [
      z.object({ state: z.literal("pending"), code: ClaimCodeSchema }).strict(),
      z.object({ state: z.literal("approved"), member: TeamIdSchema }).strict(),
      z.object({ state: z.literal("closed") }).strict(),
    ]),
  ),
  /** For the owner: who claimed the invite. */
  response(
    "claimant",
    z
      .object({
        invite: TeamIdSchema,
        device: TeamIdSchema,
        name: MemberNameSchema,
        code: ClaimCodeSchema,
      })
      .strict(),
  ),
  response(
    "login",
    z.discriminatedUnion("state", [
      z
        .object({
          state: z.literal("consent_required"),
          provider: TeamProviderSchema,
          notice: CounterSchema,
        })
        .strict(),
      z
        .object({
          state: z.literal("pending"),
          provider: TeamProviderSchema,
          verificationUrl: VerificationUrlSchema,
          userCode: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
        })
        .strict(),
      z.object({ state: z.literal("ready"), provider: TeamProviderSchema }).strict(),
      z.object({ state: z.literal("unavailable"), provider: TeamProviderSchema }).strict(),
      z.object({ state: z.literal("signed_out"), provider: TeamProviderSchema }).strict(),
    ]),
  ),
  response(
    "limit",
    z
      .object({
        run: TeamIdSchema,
        provider: TeamProviderSchema,
        /** Null when the provider does not say. */
        resumeAt: z.string().datetime().nullable(),
      })
      .strict(),
  ),
  /** What the run wants to do, for the member who started it. */
  response(
    "permission",
    z
      .object({ run: TeamIdSchema, permission: TeamIdSchema, tool: TitleSchema, detail: TextSchema })
      .strict(),
  ),
  response(
    "held",
    z
      .object({
        tree: TeamIdSchema,
        change: TeamIdSchema,
        revision: CounterSchema,
        reason: HeldReasonSchema,
        files: z.array(FileChangeSchema.extend({ conflict: z.boolean().optional() })).max(10_000),
        /** Null on the last page. */
        next: TeamPathSchema.nullable(),
        /** The host could not tell which of the names are shared, so none is given. */
        unlisted: z.literal(true).optional(),
      })
      .strict(),
  ),
  /** A held version of a file; its bytes follow separately, under the transfer's ID. */
  response(
    "heldFile",
    z
      .object({
        transfer: TeamIdSchema,
        tree: TeamIdSchema,
        change: TeamIdSchema,
        revision: CounterSchema,
        path: TeamPathSchema,
        size: CounterSchema,
      })
      .strict(),
  ),
  /** For the owner: a run asks for an address that is not allowed yet. */
  response(
    "origin",
    z
      .object({
        origin: TeamOriginSchema,
        run: TeamIdSchema,
        member: TeamIdSchema,
        policy: CounterSchema,
      })
      .strict(),
  ),
  /** A page of one chat. A null `next` is the start of what the host has. */
  response(
    "history",
    z
      .object({ ...place, items: z.array(ChatEventBodySchema).max(500), next: TeamIdSchema.nullable() })
      .strict()
      .refine(
        (page) => page.items.every((item) => item.tree === page.tree && item.chat === page.chat),
        "A history page holds one chat",
      ),
  ),
  /** The file's bytes follow separately, under the transfer's ID. */
  response(
    "download",
    z
      .object({
        transfer: TeamIdSchema,
        tree: TeamIdSchema,
        path: TeamPathSchema,
        size: CounterSchema,
        revision: CounterSchema,
      })
      .strict(),
  ),
  /** A message's file; its bytes follow separately, under the transfer's ID. */
  response(
    "attachment",
    z.object({ transfer: TeamIdSchema, ...place, attachment: TeamIdSchema, size: CounterSchema }).strict(),
  ),
  /** What archiving would stop. The confirmation is good for exactly these runs. */
  response(
    "archive",
    z
      .object({
        ...place,
        confirmation: TeamIdSchema,
        runs: z.array(z.object({ run: TeamIdSchema, member: TeamIdSchema }).strict()).max(1_000),
      })
      .strict(),
  ),
  /** One page of a tree's shared files. A null `next` is the last page. */
  response(
    "files",
    z
      .object({ tree: TeamIdSchema, files: z.array(TeamPathSchema).max(1_000), next: TeamPathSchema.nullable() })
      .strict(),
  ),
  /** The tree that a `createTree` made. */
  response("tree", z.object({ tree: TeamIdSchema }).strict()),
  /** How a download or attachment ended. Nothing of it follows. */
  response(
    "transfer",
    z.discriminatedUnion("state", [
      z.object({ transfer: TeamIdSchema, state: z.literal("done") }).strict(),
      z.object({ transfer: TeamIdSchema, state: z.literal("failed"), code: TeamErrorCodeSchema }).strict(),
    ]),
  ),
]);
export type TeamResponse = z.infer<typeof TeamResponseSchema>;
