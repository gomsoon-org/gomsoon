import { describe, expect, it } from "vitest";
import {
  branchLabel,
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
