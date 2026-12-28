import { z } from "zod";

/** Stable keys survive removal. Registration is checked by the host at launch. */
export const ChatSessionProviderSchema = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Invalid provider ID")
  .refine(id => !Object.hasOwn(Object.prototype, id), "Reserved provider ID");
export type ChatSessionProvider = z.infer<typeof ChatSessionProviderSchema>;
