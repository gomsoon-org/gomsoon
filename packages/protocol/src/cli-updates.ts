import { z } from "zod";

export const CliUpdatesSchema = z.object({
  checkedAt: z.string().datetime().nullable(),
  items: z.array(
    z.object({
      provider: z.string(),
      name: z.string(),
      installed: z.string().nullable(),
      latest: z.string().nullable(),
      status: z.enum([
        "available",
        "current",
        "missing",
        "unsupported",
        "error",
        "updating",
        "failed",
        "updated",
      ]),
      message: z.string().nullable(),
    }),
  ),
});
export type CliUpdates = z.infer<typeof CliUpdatesSchema>;
