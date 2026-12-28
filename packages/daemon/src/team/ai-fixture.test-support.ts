import type { Actor } from "@gomsoon/protocol";
import { randomUUID } from "node:crypto";
import { perform } from "./commands.js";

export async function setRunAccess(owner: Actor, member: Actor, allowed = true) {
  await perform(owner, {
    version: 1, share: owner.share, action: "aiAccess", request: randomUUID(),
    body: { member: member.member, allowed },
  }, { answer() {}, event() {} });
  return member;
}
