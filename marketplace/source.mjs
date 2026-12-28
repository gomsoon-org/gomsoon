/** Read public Git objects as data. No checkout, import, package manager or setup commands. */
import { createHash } from "node:crypto";
import { check, hex, number, relative, repoName, version } from "./catalog.mjs";

export async function repositoryInfo(read, repository, author) {
  check(repoName(repository));
  const repo = await read("/repos/" + repository);
  check(repo.private === false && repo.visibility === "public" && number(repo.id) && number(repo.owner.id));
  check(repo.full_name === repository && repo.owner.login === repository.split("/")[0]);
  if (author) {
    check(author.type === "User" && number(author.id));
    if (repo.owner.type === "Organization") {
      check(/^[a-zA-Z0-9-]{1,39}$/.test(author.login));
      const member = await read(`/orgs/${repo.owner.login}/memberships/${author.login}`);
      check(member.state === "active" && member.role === "admin" && member.user.id === author.id);
    } else check(repo.owner.type === "User" && repo.owner.id === author.id);
  }
  return repo;
}

export async function releases(read, repo) {
  const tags = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await read(`/repos/${repo.full_name}/tags?per_page=100&page=${page}`);
    check(Array.isArray(batch));
    for (const { name, commit } of batch) {
      const match = /^(v|[a-z0-9][a-z0-9-]{0,63}-v)([0-9.]+)$/.exec(name);
      if (match && version(match[2]) && hex(commit?.sha)) {
        tags.push({ prefix: match[1], version: match[2], commit: commit.sha });
      }
    }
    if (batch.length < 100) return tags;
  }
  throw new Error("Tag list too large for automatic review");
}

function media(name, bytes) {
  if (/\.png$/i.test(name) && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (/\.jpe?g$/i.test(name) && bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "jpeg";
  if (/\.webp$/i.test(name) && bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
}

/** Never send a partial review. The repository's other plugins are not part of this installation. */
export async function snapshot(read, { repository, commit, path }) {
  check(repoName(repository) && hex(commit) && (path === "" || relative(path)));
  const base = `/repos/${repository}/git`;
  const object = await read(`${base}/commits/${commit}`);
  check(object.sha === commit && hex(object.tree.sha));
  const tree = await read(`${base}/trees/${object.tree.sha}?recursive=1`);
  check(tree.truncated === false && tree.sha === object.tree.sha && Array.isArray(tree.tree));
  const prefix = path ? path + "/" : "";
  const files = Object.create(null), images = Object.create(null);
  const names = new Set();
  let total = 0, text = 0;
  const selected = [];
  for (const item of tree.tree) {
    if (!item.path.startsWith(prefix)) continue;
    const name = item.path.slice(prefix.length);
    check(relative(name) && !names.has(name.toLowerCase()));
    names.add(name.toLowerCase());
    if (item.type === "tree" && item.mode === "040000") continue;
    check(item.type === "blob" && ["100644", "100755"].includes(item.mode) && hex(item.sha));
    check(Number.isSafeInteger(item.size) && item.size >= 0 && (total += item.size) <= 3 * 1024 * 1024);
    selected.push({ ...item, name });
  }
  check(selected.length > 0 && selected.length <= 64);
  for (const { name, size, sha } of selected) {
    const blob = await read(`${base}/blobs/${sha}`);
    check(blob.sha === sha && blob.encoding === "base64" && typeof blob.content === "string");
    const bytes = Buffer.from(blob.content, "base64");
    check(bytes.length === size && createHash("sha1").update(`blob ${size}\0`).update(bytes).digest("hex") === sha);
    const type = media(name, bytes);
    if (type) {
      images[name] = `data:image/${type};base64,${bytes.toString("base64")}`;
    } else {
      check((text += size) <= 128 * 1024 && !bytes.includes(0));
      files[name] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      check(!files[name].startsWith("version https://git-lfs.github.com/spec/"));
    }
  }
  check(files["daemon.ts"]?.trim() || files["daemon.js"]?.trim());
  const manifest = JSON.parse(files["gomsoon-plugin.json"]);
  return { files, images, manifest };
}
