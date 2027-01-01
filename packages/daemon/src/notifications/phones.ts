/**
 * Notifications on paired phones while their app is closed. Each is encrypted with a key that only
 * the phone and this Mac hold, and goes through the hosted relay to the push service, which keeps
 * it while the phone is offline.
 */
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  PhoneNotificationPreferencesSchema,
  PushRegistrationSchema,
  type PhoneNotificationPreferences,
  type PushPayload,
  type PushPreferencesPatch,
  type PushRegistration,
} from "@gomsoon/protocol";
import { isEnoentError, writePrivateJsonAtomic } from "../relay/private-files.js";
import {
  wantsKind,
  type Notification,
  type NotificationDelivery,
  type NotificationKind,
} from "./types.js";

const FILENAME = "push-devices.json";
/** Bound into every message, so that a phone reads nothing made for another purpose. */
const CONTEXT = Buffer.from("gomsoon-push-v1");
const NONCE_BYTES = 12;
/** Messages are filled up to a multiple of this, so that their length says little about them. */
const PADDING_BYTES = 256;
/** What fits in the 3800 base64 characters the relay takes, in whole paddings. */
const MAX_PAYLOAD_BYTES = 11 * PADDING_BYTES;
const MAX_TITLE_CHARS = 200;
const REQUEST_TIMEOUT_MS = 25_000;
/**
 * Two minutes in all, for a relay that restarts or a Mac that has just woken up. Later messages for
 * the same phone wait behind, so no single wait is long.
 */
const RETRY_DELAYS_MS = [1_000, 4_000, 10_000, ...Array<number>(7).fill(15_000)];
/** Retries when an agent, a plugin or the user waits to hear whether it was sent. */
const AWAITED_RETRIES = 2;
/** Notifications remembered for each phone, to be taken back once the user has seen them. */
const MAX_SHOWN = 100;
/** Ids that fit in one message. */
const MAX_DISMISSED = 60;
/** How long closing waits for what is being sent. */
const CLOSE_WAIT_MS = 3_000;

interface Shown {
  kind?: NotificationKind;
  /** Still awaiting a quiet dismissal, but no longer actionable. */
  settled?: boolean;
  id: string;
  chatId?: string;
  requestId?: string;
}

interface Phone {
  deviceId: string;
  preferences: PhoneNotificationPreferences;
  /** Absent once the push service no longer knows the phone. */
  registration?: PushRegistration;
  shown: Shown[];
}

function parseShown(raw: unknown): Shown {
  const { id, chatId, requestId } = raw as Record<string, unknown>;
  const isText = (value: unknown) => value === undefined || typeof value === "string";
  if (typeof id !== "string" || !isText(chatId) || !isText(requestId)) {
    throw new Error("Invalid push-devices notification");
  }
  return raw as Shown;
}

function parsePhones(raw: unknown): Phone[] {
  const { v, phones } = raw as { v?: unknown; phones?: unknown };
  if (v !== 1 || !Array.isArray(phones)) throw new Error("Invalid push-devices schema");
  return phones.map((phone: Partial<Phone>) => {
    if (typeof phone.deviceId !== "string" || !Array.isArray(phone.shown)) {
      throw new Error("Invalid push-devices entry");
    }
    return {
      deviceId: phone.deviceId,
      preferences: PhoneNotificationPreferencesSchema.parse(phone.preferences),
      ...(phone.registration
        ? { registration: PushRegistrationSchema.parse(phone.registration) }
        : {}),
      shown: phone.shown.map(parseShown),
    };
  });
}

/** Which notifications: one, all about a chat, or the one about a permission request. */
export type Seen = { id: string } | { chatId: string } | { requestId: string };

export function isSeen(item: Shown, seen: Seen): boolean {
  if ("id" in seen) return item.id === seen.id;
  if ("chatId" in seen) return item.chatId === seen.chatId;
  return item.requestId === seen.requestId;
}

/** What a notification is remembered by. */
export function shownFrom({ id, kind, target, requestId }: Notification): Shown {
  return {
    id,
    kind,
    ...(target?.type === "chat" ? { chatId: target.chatId } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

const encode = (payload: PushPayload) => Buffer.from(JSON.stringify(payload), "utf8");

/** The payload as JSON, with the end of a long text left out. */
function fit(payload: PushPayload): Buffer {
  let bytes = encode(payload);
  if (payload.type !== "show") return bytes;
  let { body } = payload;
  const title = payload.title.slice(0, MAX_TITLE_CHARS);
  while (bytes.byteLength > MAX_PAYLOAD_BYTES && body) {
    // A cut must not leave half of a character behind.
    body = body.slice(0, Math.floor(body.length * 0.9)).replace(/[\ud800-\udbff]$/, "");
    bytes = encode({ ...payload, title, body: `${body}…` });
  }
  return bytes;
}

function encrypt(payload: PushPayload, key: string): string {
  const json = fit(payload);
  // Spaces after JSON are not part of it.
  const padded = Buffer.alloc(Math.ceil(json.byteLength / PADDING_BYTES) * PADDING_BYTES, " ");
  json.copy(padded);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), nonce);
  cipher.setAAD(CONTEXT);
  return Buffer.concat([nonce, cipher.update(padded), cipher.final(), cipher.getAuthTag()]).toString(
    "base64",
  );
}

export interface PhonesOptions {
  homeDir: string;
  /** Where the hosted relay takes notifications. */
  url: string;
  isPaired(deviceId: string): boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  /** Tests shorten the waits between tries. */
  retryDelaysMs?: number[];
  /** Tests shorten the wait of `close`. */
  closeWaitMs?: number;
}

/** A notification on its way to one phone. */
interface Sending {
  deviceId: string;
  item: Shown;
}

/** `stopped`: the phone was unpaired, or the user has seen the notification. */
type Outcome = "sent" | "gone" | "refused" | "unreachable" | "stopped";

const REASONS: Record<Exclude<Outcome, "sent">, string> = {
  gone: "The phone no longer has the app or a valid registration",
  refused: "The push service refused the notification",
  unreachable: "The push service could not be reached",
  stopped: "The phone is no longer paired, or the user has already seen it",
};

export class Phones {
  private readonly phones = new Map<string, Phone>();
  /** One message at a time for each phone, so that one is never taken back before it is sent. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly sending = new Set<Sending>();
  /** A reply may be lost after a tap was accepted. Remember only the latest per pairing. */
  private readonly lastTap = new Map<string, { tapId: string; item: Shown }>();
  /** Ends the wait before the next try to a phone. */
  private readonly waits = new Map<string, () => void>();
  /** Set once the daemon closes: every message still gets a try, but no more retries. */
  private ending = false;
  private writing: Promise<void> = Promise.resolve();
  private readonly closing = new AbortController();

  private constructor(private readonly options: PhonesOptions) {}

  static async create(options: PhonesOptions): Promise<Phones> {
    const phones = new Phones(options);
    const file = join(options.homeDir, FILENAME);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isEnoentError(error)) return phones;
      throw error;
    }
    try {
      for (const phone of parsePhones(JSON.parse(text))) {
        if (options.isPaired(phone.deviceId)) phones.phones.set(phone.deviceId, phone);
      }
    } catch {
      // Phones register again when they next connect, so this must not keep the daemon from starting.
      console.warn("[gomsoon] the phones' notification settings could not be read and start afresh");
      await rename(file, `${file}.damaged`);
      return phones;
    }
    await phones.save();
    return phones;
  }

  private save(): Promise<void> {
    const write = () =>
      writePrivateJsonAtomic(join(this.options.homeDir, FILENAME), {
        v: 1,
        phones: [...this.phones.values()],
      });
    const written = this.writing.then(write);
    this.writing = written.catch(() => undefined);
    return written;
  }

  /** What was shown is only remembered to be taken back, so failing to save it is no failure. */
  private saveShown(): void {
    void this.save().catch(() => {
      console.warn("[gomsoon] the phones' notification settings could not be saved");
    });
  }

  private enqueue<T>(deviceId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(deviceId) ?? Promise.resolve()).then(work);
    // What waits to be tried again would hold this up.
    this.waits.get(deviceId)?.();
    const settled = run.catch(() => undefined);
    this.queues.set(deviceId, settled);
    void settled.then(() => {
      if (this.queues.get(deviceId) === settled) this.queues.delete(deviceId);
    });
    return run;
  }

  private reachable(): Array<Phone & { registration: PushRegistration }> {
    return [...this.phones.values()].filter(
      (phone): phone is Phone & { registration: PushRegistration } =>
        phone.preferences.enabled &&
        phone.registration !== undefined &&
        this.options.isPaired(phone.deviceId),
    );
  }

  /** Whether any phone can be told anything. */
  registered(): boolean {
    return this.reachable().length > 0;
  }

  private eligible(
    kind: NotificationKind,
    atMac = false,
  ): Array<Phone & { registration: PushRegistration }> {
    return this.reachable().filter(
      (phone) => wantsKind(phone.preferences, kind) && !(atMac && phone.preferences.onlyWhenAway),
    );
  }

  wants(kind: NotificationKind, options: { atMac?: boolean } = {}): boolean {
    return this.eligible(kind, options.atMac).length > 0;
  }

  preferences(deviceId: string): PhoneNotificationPreferences {
    return (
      this.phones.get(deviceId)?.preferences ??
      PhoneNotificationPreferencesSchema.parse({ enabled: false })
    );
  }

  /** A push can reach the phone before the relay answers us. */
  private active(deviceId: string): Shown[] {
    const phone = this.phones.get(deviceId);
    if (!phone?.preferences.enabled || !this.options.isPaired(deviceId)) return [];
    const items = [...phone.shown];
    for (const sending of this.sending) {
      if (sending.deviceId === deviceId) items.push(sending.item);
    }
    return items.filter(({ settled, kind }) =>
      !settled && kind !== "test" && (!kind || wantsKind(phone.preferences, kind)),
    );
  }

  activeIds(deviceId: string): string[] {
    return this.active(deviceId).map(({ id }) => id);
  }

  /** Claim synchronously, before another tap can open the same alert. */
  open(deviceId: string, id: string, tapId: string): boolean {
    const last = this.lastTap.get(deviceId);
    if (last?.tapId === tapId && last.item.id === id) {
      const prefs = this.preferences(deviceId);
      return this.options.isPaired(deviceId) && prefs.enabled &&
        (!last.item.kind || wantsKind(prefs, last.item.kind));
    }
    const item = this.active(deviceId).find((entry) => entry.id === id);
    if (!item) return false;
    void this.settle({ id }, deviceId);
    this.lastTap.set(deviceId, { tapId, item });
    return true;
  }

  private async change(
    deviceId: string,
    update: (phone: Phone) => Phone,
  ): Promise<PhoneNotificationPreferences> {
    if (!this.options.isPaired(deviceId)) throw new Error("This device is not paired");
    const phone = update(
      this.phones.get(deviceId) ?? {
        deviceId,
        preferences: this.preferences(deviceId),
        shown: [],
      },
    );
    this.phones.set(deviceId, phone);
    await this.save();
    return phone.preferences;
  }

  /** Turns notifications on for a phone, or tells its new address. */
  register(deviceId: string, registration: PushRegistration): Promise<PhoneNotificationPreferences> {
    return this.change(deviceId, (phone) => {
      // One phone has one address, so an older pairing of the same phone is replaced.
      for (const other of this.phones.values()) {
        if (other !== phone && other.registration?.token === registration.token) {
          delete other.registration;
          other.shown = [];
          this.lastTap.delete(other.deviceId);
        }
      }
      if (phone.registration && phone.registration.key !== registration.key) {
        phone.shown = [];
        this.lastTap.delete(deviceId);
      }
      return { ...phone, registration, preferences: { ...phone.preferences, enabled: true } };
    });
  }

  unregister(deviceId: string): Promise<PhoneNotificationPreferences> {
    this.lastTap.delete(deviceId);
    return this.change(deviceId, (phone) => ({
      deviceId,
      preferences: { ...phone.preferences, enabled: false },
      shown: [],
    }));
  }

  setPreferences(deviceId: string, patch: PushPreferencesPatch): Promise<PhoneNotificationPreferences> {
    return this.change(deviceId, (phone) => ({
      ...phone,
      preferences: { ...phone.preferences, ...patch, enabled: phone.preferences.enabled },
    }));
  }

  /** Called once a pairing is revoked. The phone removes what it shows and the key. */
  async forget(deviceId: string): Promise<void> {
    const phone = this.phones.get(deviceId);
    if (!phone) return;
    this.lastTap.delete(deviceId);
    this.phones.delete(deviceId);
    const saved = this.save();
    const { registration } = phone;
    if (registration) {
      await this.enqueue(deviceId, () => this.post(deviceId, registration, { type: "unpair" }));
    }
    await saved;
  }

  async forgetAll(): Promise<void> {
    await Promise.all([...this.phones.keys()].map((deviceId) => this.forget(deviceId)));
  }

  /**
   * Sends to every phone that wants it. Sent when any phone's push service took it. `awaited` gives
   * up sooner, for a caller that waits for the answer.
   */
  async send(
    notification: Notification,
    options: { awaited?: boolean; atMac?: boolean } = {},
  ): Promise<NotificationDelivery> {
    const wanting = this.eligible(notification.kind, options.atMac);
    return this.show(wanting, notification, options.awaited ? AWAITED_RETRIES : undefined);
  }

  /** Shows a test on the phone that asked for it. */
  sendTest(deviceId: string): Promise<NotificationDelivery> {
    return this.show(
      this.reachable().filter((phone) => phone.deviceId === deviceId),
      {
        id: randomUUID(),
        kind: "test",
        title: "Gomsoon",
        body: "Notifications work on this phone.",
      },
      AWAITED_RETRIES,
    );
  }

  private async show(
    phones: ReadonlyArray<{ deviceId: string }>,
    notification: Notification,
    retries?: number,
  ): Promise<NotificationDelivery> {
    const { id, kind, title, body, target } = notification;
    const payload: PushPayload = {
      type: "show",
      id,
      kind,
      title,
      body,
      at: (this.options.now ?? Date.now)(),
      ...(target ? { target } : {}),
    };
    const outcomes = await Promise.all(
      phones.map(({ deviceId }) => {
        const key = this.phones.get(deviceId)?.registration?.key;
        const sending: Sending = { deviceId, item: shownFrom(notification) };
        this.sending.add(sending);
        return this.enqueue(deviceId, async () => {
          if (sending.item.settled) return "stopped";
          const outcome = await this.deliver(deviceId, payload, {
            wanted: () => {
              const current = this.phones.get(deviceId);
              return !sending.item.settled && !!current && current.registration?.key === key &&
                wantsKind(current.preferences, kind);
            },
            retries,
          });
          const phone = this.phones.get(deviceId);
          // An answer that got lost may still have reached the phone.
          const mayBeThere = outcome === "sent" || outcome === "unreachable" || sending.item.settled;
          if (phone && phone.registration?.key === key && kind !== "test" && mayBeThere) {
            phone.shown = [...phone.shown, sending.item].slice(-MAX_SHOWN);
            this.saveShown();
          }
          return outcome;
        }).finally(() => this.sending.delete(sending));
      }),
    );
    if (outcomes.includes("sent")) return { sent: true };
    const failed = outcomes.find((outcome) => outcome !== "sent");
    return {
      sent: false,
      reason: failed ? REASONS[failed] : "No phone is set up for notifications",
    };
  }

  /** Takes back what the user has seen elsewhere. `seenOn` clears its own notifications itself. */
  async settle(seen: Seen, seenOn?: string): Promise<void> {
    for (const [deviceId, tap] of this.lastTap) {
      if (isSeen(tap.item, seen)) this.lastTap.delete(deviceId);
    }
    const waiting = [...this.sending].filter((sending) => isSeen(sending.item, seen));
    for (const sending of waiting) {
      sending.item.settled = true;
    }
    const isAbout = ({ deviceId, shown }: Phone) =>
      shown.some((item) => isSeen(item, seen)) ||
      waiting.some((sending) => sending.deviceId === deviceId);
    const about = [...this.phones.values()].filter(isAbout);
    for (const phone of about) {
      for (const item of phone.shown) {
        if (isSeen(item, seen)) item.settled = true;
      }
    }
    if (about.length) this.saveShown();
    await Promise.all(
      about.map(({ deviceId }) =>
        this.enqueue(deviceId, async () => {
          const phone = this.phones.get(deviceId);
          const ids = phone?.shown.filter((item) => isSeen(item, seen)).map((item) => item.id);
          if (!phone || !ids?.length) return;
          for (let from = 0; from < ids.length; from += MAX_DISMISSED) {
            const some = ids.slice(from, from + MAX_DISMISSED);
            if (deviceId !== seenOn) {
              const result = await this.deliver(deviceId, { type: "dismiss", ids: some });
              // Keep the remaining ids so the next visit can retry the dismissal.
              if (result !== "sent") return;
            }
            const current = this.phones.get(deviceId);
            if (!current) return;
            current.shown = current.shown.filter((item) => !some.includes(item.id));
            this.saveShown();
          }
        }),
      ),
    );
  }

  /** Sends to a phone for as long as it is paired and registered, and `wanted` holds. */
  private async deliver(
    deviceId: string,
    payload: PushPayload,
    { wanted = () => true, retries }: { wanted?: () => boolean; retries?: number } = {},
  ): Promise<Outcome> {
    const current = () =>
      this.options.isPaired(deviceId) ? this.phones.get(deviceId)?.registration : undefined;
    const registration = current();
    if (!registration) return "stopped";
    const allowed = () => current()?.key === registration.key && wanted();
    const address = () => current()?.token ?? registration.token;
    return this.post(deviceId, registration, payload, { allowed, retries, address });
  }

  private async post(
    deviceId: string,
    { token, key }: PushRegistration,
    payload: PushPayload,
    { allowed = () => true, retries, address = () => token }: {
      allowed?: () => boolean;
      retries?: number;
      address?: () => string;
    } = {},
  ): Promise<Outcome> {
    // Every try carries the same message, which the phone shows once.
    const message = {
      data: encrypt(payload, key),
      ...(payload.type === "dismiss" ? { quiet: true } : {}),
    };
    const delays = (this.options.retryDelaysMs ?? RETRY_DELAYS_MS).slice(0, retries);
    const until = Date.now() + delays.reduce((sum, delay) => sum + delay, 0);
    let refreshed = false;
    for (let waited = 0; ; ) {
      if (!allowed()) return waited || refreshed ? "unreachable" : "stopped";
      const destination = address();
      try {
        const res = await (this.options.fetch ?? fetch)(this.options.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // Followed, a redirect could make this Mac call its own local services.
          redirect: "error",
          body: JSON.stringify({ token: destination, ...message }),
          signal: AbortSignal.any([this.closing.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        void res.body?.cancel().catch(() => undefined);
        if (res.ok) return "sent";
        if (res.status === 410 && address() === destination) {
          const phone = this.phones.get(deviceId);
          if (phone?.registration?.token === destination && phone.registration.key === key) {
            // Token expiry stops delivery. Earlier notifications can still be on screen.
            delete phone.registration;
            this.saveShown();
          }
          return "gone";
        }
        if (res.status === 400 || res.status === 413) return "refused";
      } catch {
        // tried again below
      }
      // A lost reply may mean the phone already displayed this alert.
      if (!allowed()) return "unreachable";
      if (!refreshed && !this.ending && address() !== destination) {
        refreshed = true;
        continue;
      }
      const delay = delays[waited];
      if (delay === undefined || this.ending) return "unreachable";
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waited += 1;
          resolve();
        }, delay);
        this.waits.set(deviceId, () => {
          clearTimeout(timer);
          // Tries that come early are extra, but only for as long as all the waits would take.
          if (Date.now() >= until) waited = delays.length;
          resolve();
        });
      });
      this.waits.delete(deviceId);
    }
  }

  /** Lets what is being sent go out first, unless that takes long. */
  async close(): Promise<void> {
    this.ending = true;
    for (const endWait of this.waits.values()) endWait();
    const sent = Promise.all(this.queues.values());
    const timer = setTimeout(() => this.closing.abort(), this.options.closeWaitMs ?? CLOSE_WAIT_MS);
    await sent;
    clearTimeout(timer);
    this.closing.abort();
    await this.writing;
  }
}
