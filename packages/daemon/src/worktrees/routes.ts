/** `/api/workspaces/:id/...` for worktrees, for this computer and for paired devices. */
import {
  ARCHIVE_NEEDS_CONFIRMATION,
  ArchiveWorkspaceRequestSchema,
  CreateWorktreeRequestSchema,
  WorkspaceSetupDecisionSchema,
} from "@gomsoon/protocol";
import { WorkspaceMismatchError } from "../sessions/session-importer.js";
import { WorktreeError } from "./errors.js";
import { WorktreeRequestError, type WorktreeService } from "./service.js";

type Response = { status: number; body: unknown };
type ReadBody = (options?: { allowEmpty?: boolean }) => Promise<unknown>;

interface Schema<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
}

const ROUTE = /^\/api\/workspaces\/([^/]+)\/(worktrees|removal|archive|restore|restore-folder|setup)$/;

export async function handleWorktreeApi(
  service: WorktreeService,
  method: string,
  pathname: string,
  readBody: ReadBody,
): Promise<Response | null> {
  if (method === "GET" && pathname === "/api/archived-workspaces") {
    return { status: 200, body: { workspaces: service.archivedWorkspaces() } };
  }
  const match = ROUTE.exec(pathname);
  if (!match) return null;
  const [, encoded, route] = match;
  const ok = (body: unknown, status = 200): Response => ({ status, body });
  const invalid = (status: number, message: string): Response => ({
    status,
    body: { error: "invalid_worktree_request", message },
  });
  const parse = async <T>(schema: Schema<T>, allowEmpty = false): Promise<T> => {
    const parsed = schema.safeParse((await readBody({ allowEmpty })) ?? {});
    if (parsed.success) return parsed.data;
    throw new WorktreeRequestError(400, parsed.error.issues[0]?.message ?? "Invalid request");
  };
  try {
    const id = decodeURIComponent(encoded!);
    if (route === "worktrees" && method === "GET") return ok(await service.options(id));
    if (route === "removal" && method === "GET") return ok(await service.shownRemoval(id));
    if (method !== "POST") return null;
    if (route === "worktrees") {
      const request = await parse(CreateWorktreeRequestSchema);
      const { cwd } = service.workspace(id);
      const result = await service.create(cwd, request);
      return ok(result, result.created ? 201 : 200);
    }
    if (route === "restore" || route === "restore-folder") {
      await service.restore(id, route === "restore-folder");
      return ok({ restored: true });
    }
    if (route === "setup") {
      return ok({ setup: await service.decideSetup(id, await parse(WorkspaceSetupDecisionSchema)) });
    }
    if (route === "archive") {
      const { confirm, teardown } = await parse(ArchiveWorkspaceRequestSchema, true);
      const result = await service.archive(id, { confirm, teardown });
      if (result.status === "archived") return ok(result);
      return {
        status: 409,
        body: {
          error: "confirmation_required",
          message: ARCHIVE_NEEDS_CONFIRMATION,
          removal: result.removal,
        },
      };
    }
    return null;
  } catch (error) {
    if (error instanceof WorktreeRequestError) return invalid(error.statusCode, error.message);
    if (error instanceof URIError) return invalid(400, "Invalid workspace id");
    if (error instanceof WorktreeError || error instanceof WorkspaceMismatchError) {
      return invalid(400, error.message);
    }
    throw error;
  }
}
