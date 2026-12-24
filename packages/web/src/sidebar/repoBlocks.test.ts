import { describe, expect, it } from "vitest";
import {
  archiveLabel,
  branchLabel,
  gitPlaces,
  projectOrder,
  repositoryBlocks,
} from "./repoBlocks";

const group = (id: string, name = id) => ({ project: { id, name } });

const place = (repositoryId: string, branch: string | null, linked = false, root = true) => ({
  git: { repositoryId, repository: repositoryId.split("/")[1]!, branch, linked, root },
  managed: linked,
});

const places = new Map([
  ["fix", place("/shop/.git", "fix/total", true)],
  ["shop", place("/shop/.git", "main")],
  ["docs", place("/docs/.git", "main")],
  ["coupons", place("/shop/.git", "feat/coupons", true)],
]);

describe("repositoryBlocks", () => {
  it("shows a repository once, where its first project was, with the main checkout first", () => {
    const blocks = repositoryBlocks(
      [group("notes"), group("fix"), group("docs"), group("shop"), group("coupons")],
      places,
    );
    expect(blocks.map((b) => b.id)).toEqual(["notes", "repo:/shop/.git", "repo:/docs/.git"]);
    const shop = blocks[1]!;
    expect(shop.kind === "repository" && shop.name).toBe("shop");
    expect(shop.kind === "repository" && shop.groups.map((g) => g.project.id)).toEqual([
      "shop",
      "fix",
      "coupons",
    ]);
  });

  it("leaves folders without git as they are", () => {
    expect(repositoryBlocks([group("notes")], places)).toEqual([
      { kind: "project", id: "notes", group: group("notes") },
    ]);
  });

  it("turns a new order of blocks back into an order of projects", () => {
    const blocks = repositoryBlocks([group("notes"), group("fix"), group("shop")], places);
    expect(projectOrder(blocks, ["repo:/shop/.git", "notes"])).toEqual(["shop", "fix", "notes"]);
  });

  it("labels a branch, a detached checkout, and a folder inside a checkout", () => {
    expect(branchLabel(places.get("fix")!, "shop")).toBe("fix/total");
    expect(branchLabel(place("/shop/.git", null), "shop")).toBe("No branch");
    expect(branchLabel(place("/shop/.git", "main", false, false), "web")).toBe("main · web");
  });
});

describe("archiveLabel", () => {
  const git = { repositoryId: "/shop/.git", repository: "shop", branch: "topic", root: true };
  const made = { commonDir: "/shop/.git", base: "main", baseCommit: null };

  it("keeps a Gomsoon worktree removable when git no longer recognises it", () => {
    // The source repository was moved, or the folder was deleted.
    const moved = gitPlaces([{ id: "a", git: { ...git, linked: false }, worktree: made }]);
    const gone = gitPlaces([{ id: "a", worktree: made }]);
    expect(archiveLabel(moved.get("a"))).toBe("Archive worktree");
    expect(archiveLabel(gone.get("a"))).toBe("Archive worktree");
    expect(repositoryBlocks([group("a")], gone)).toMatchObject([{ kind: "project", id: "a" }]);
  });

  it("only takes a worktree made elsewhere off the list, and offers nothing for a checkout", () => {
    const found = gitPlaces([
      { id: "outside", git: { ...git, linked: true } },
      { id: "main", git: { ...git, linked: false } },
      { id: "notes" },
    ]);
    expect(archiveLabel(found.get("outside"))).toBe("Remove from list");
    expect(archiveLabel(found.get("main"))).toBeNull();
    expect(archiveLabel(found.get("notes"))).toBeNull();
  });
});
