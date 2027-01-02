/** `/api/schedules`, for the app on this computer and for paired devices. */
import { ScheduleError, type ScheduleService } from "./service.js";

type Response = { status: number; body: unknown };
type ReadBody = (options?: { allowEmpty?: boolean }) => Promise<unknown>;

const ITEM = /^\/api\/schedules\/([^/]+)(?:\/(pause|resume|run|cancel))?$/;

export async function handleScheduleApi(
  service: ScheduleService,
  method: string,
  pathname: string,
  readBody: ReadBody,
): Promise<Response | null> {
  if (pathname !== "/api/schedules" && !pathname.startsWith("/api/schedules/")) return null;
  const ok = (body: unknown, status = 200): Response => ({ status, body });
  try {
    if (pathname === "/api/schedules") {
      if (method === "GET") return ok({ schedules: service.list() });
      if (method === "POST") {
        const body = await readBody();
        return ok({ schedule: await service.create(body) }, 201);
      }
      return null;
    }
    const match = ITEM.exec(pathname);
    if (!match) return null;
    const id = match[1]!;
    const action = match[2];
    if (action) {
      if (method !== "POST") return null;
      if (action === "pause") return ok({ schedule: await service.pause(id) });
      if (action === "resume") return ok({ schedule: await service.resume(id) });
      if (action === "cancel") return ok({ schedule: await service.cancel(id) });
      return ok({ schedule: await service.runOnce(id) });
    }
    if (method === "GET") return ok({ schedule: service.get(id) });
    if (method === "PATCH") {
      const body = await readBody();
      return ok({ schedule: await service.update(id, body) });
    }
    if (method === "DELETE") {
      await service.delete(id);
      return ok({ deleted: true });
    }
    return null;
  } catch (error) {
    if (!(error instanceof ScheduleError)) throw error;
    const code = {
      400: "invalid_schedule",
      404: "schedule_not_found",
      409: "schedule_conflict",
      503: "schedules_unreadable",
    };
    return ok({ error: code[error.statusCode], message: error.message }, error.statusCode);
  }
}
