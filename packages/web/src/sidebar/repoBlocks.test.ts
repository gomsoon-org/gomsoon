import { describe, expect, it } from "vitest";
import {
  branchLabel,
  gitPlaces,
  projectOrder,
  projectWorkspaceIds,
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

it("includes hidden sibling workspaces without including unrelated projects", () => {
  const projects = ["notes", "fix", "docs", "shop", "coupons"].map(id => ({ id }));
  expect(projectWorkspaceIds("fix", projects, places)).toEqual(["fix", "shop", "coupons"]);
  expect(projectWorkspaceIds("notes", projects, places)).toEqual(["notes"]);
});

describe("managed worktrees whose folder was removed on disk", () => {
  const gonePlaces = gitPlaces([
    {
      id: "gone",
      worktree: { commonDir: "/shop/.git", base: "origin/main", baseCommit: "abc1234" },
    },
    {
      id: "shop",
      git: { repositoryId: "/shop/.git", repository: "shop", branch: "main", linked: false, root: true },
    },
    {
      id: "fix",
      git: { repositoryId: "/shop/.git", repository: "shop", branch: "fix/total", linked: true, root: true },
      worktree: { commonDir: "/shop/.git", base: "origin/main", baseCommit: "abc1234" },
    },
  ]);

  it("groups a missing-folder worktree into its repository instead of showing it as a standalone project", () => {
    const blocks = repositoryBlocks([group("gone"), group("fix"), group("shop")], gonePlaces);
    expect(blocks.map((b) => b.id)).toEqual(["repo:/shop/.git"]);
    const shop = blocks[0]!;
    expect(shop.kind).toBe("repository");
    expect(shop.kind === "repository" && shop.name).toBe("shop");
    expect(shop.kind === "repository" && shop.groups.map((g) => g.project.id)).toEqual([
      "shop",
      "fix",
      "gone",
    ]);
  });

  it("derives the repository block name from commonDir when only missing worktrees remain", () => {
    const blocks = repositoryBlocks([group("gone")], gonePlaces);
    expect(blocks).toEqual([
      { kind: "repository", id: "repo:/shop/.git", name: "shop", groups: [group("gone")] },
    ]);
  });

  it("includes missing-folder worktrees in projectWorkspaceIds for the same repository", () => {
    const projects = ["notes", "gone", "shop", "fix"].map((id) => ({ id }));
    expect(projectWorkspaceIds("shop", projects, gonePlaces)).toEqual(["gone", "shop", "fix"]);
    expect(projectWorkspaceIds("gone", projects, gonePlaces)).toEqual(["gone", "shop", "fix"]);
  });
});
