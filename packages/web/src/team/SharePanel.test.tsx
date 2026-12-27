import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { canInvite, SharePanel, startSharing } from "./SharePanel";
import { Account, Connection, JoinPanel, signInAction } from "./JoinPanel";
import { Claim, Destination, roster } from "./MemberPanel";
import { covers, ownerIssue, issue, sendTeam, teamStatus, type Preview } from "./client";

afterEach(() => vi.unstubAllGlobals());
const preview: Preview = {
  preview: "rev01",
  policy: 0,
  trees: [{ tree: "tree", name: "main", chats: 5, archived: 2 }],
  files: [{ tree: "tree", path: ".env", excluded: "protected" }],
  attachments: [],
  omitted: 0,
  unplaced: 0,
  runs: 0,
  automations: 0,
  notices: ["history", "command_output", "future_worktrees", "linux_only"],
};
const noop = () => {};

it("keeps sharing off without consent or isolation", () => {
  expect(canInvite(false, true)).toBe(false);
  expect(canInvite(true, false)).toBe(false);
  expect(canInvite(true, true)).toBe(true);
});

it("shows the private scope and Linux limits with consent off", () => {
  const html = render(
    <SharePanel project={{ id: "p", name: "Demo" }} preview={preview} close={noop} started={noop} />
  );
  expect(html).toContain("5 chats");
  expect(html).toContain("2 archived");
  expect(html).toContain(".env");
  expect(html).toContain("Linux");
  expect(html).toMatch(/1 worktree</);
  expect(html).toMatch(/1 excluded file</);
  expect(html).toMatch(/disabled=""[^>]*>Start sharing/);
  expect(html).toContain("Cancel");
});

it("hides team access in the browser and without setup", async () => {
  expect(await teamStatus()).toBeNull();
  vi.stubGlobal("gomsoonDesktop", {
    team: { call: async () => ({ ok: true, value: { configured: false, owned: [], shares: [] } }) },
  });
  expect(await teamStatus()).toBeNull();
});

it("sends only the agreed revision after preparation, never on cancellation", async () => {
  const calls: unknown[] = [];
  let ready = false;
  vi.stubGlobal("gomsoonDesktop", {
    team: {
      call: async (input: { op: string; message?: { request: string } }) => {
        calls.push(input);
        return {
          ok: true,
          value:
            input.op === "owner.prepare"
              ? { ready }
              : [
                  {
                    type: "accepted",
                    version: 1,
                    request: input.message?.request,
                    share: "created",
                    body: { seq: 1, run: null },
                  },
                ],
        };
      },
    },
  });
  await expect(startSharing("p", preview, false, () => true)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  await expect(startSharing("p", preview, true, () => true)).rejects.toThrow();
  ready = true;
  await expect(startSharing("p", preview, true, () => false)).rejects.toThrow();
  expect(calls).toEqual([{ op: "owner.prepare" }, { op: "owner.prepare" }]);
  await expect(startSharing("p", preview, true, () => true)).resolves.toEqual("created");
  expect(calls.at(-1)).toMatchObject({
    op: "owner.request",
    message: { action: "share", body: { op: "start", project: "p", preview: "rev01" } },
  });
});

it("requires separate verification before approval", () => {
  const html = render(<Claim claim={{ name: "Sam", invite: "i", device: "d", code: "012345" }} decide={noop} />);
  expect(html).toContain("012 345");
  expect(html).toMatch(/disabled=""[^>]*>Approve/);
  expect(html).toContain("Reject");
});

it("shows a number alone before admission and allows cancellation", () => {
  const html = render(<JoinPanel link="private-link" close={noop} joined={noop} waiting="123456" />);
  expect(html).toContain("123 456");
  expect(html).toContain("Cancel request");
  expect(html).not.toMatch(/private-link|Manage members|Invite another/);
});

it.each(["expired", "refused", "not_allowed"])("explains a closed invitation (%s)", (code) => {
  expect(issue(code)).toMatch(/new invitation/i);
});

it("offers a manual retry without restoring a pending leave", () => {
  const html = render(<Connection entry={{ share: "s", connected: false, stopped: true }} refresh={noop} />);
  expect(html).toContain("Try again");
  expect(html).toMatch(/host/i);
  const leaving = render(<Connection entry={{ share: "s", connected: false, leaving: true }} refresh={noop} />);
  expect(leaving).toContain("Retry leave");
  expect(leaving).not.toMatch(/Try again|Sign in/);
});

it("removes former members by identity, even with the same name", () => {
  const events = ["a", "b", "a"].map((member, i) => ({
    version: 1 as const,
    share: "s",
    request: "r",
    seq: i + 1,
    type: "state" as const,
    body: {
      of: "member" as const,
      name: "Pat",
      role: "member" as const,
      member,
      state: i === 2 ? ("removed" as const) : ("joined" as const),
    },
  }));
  expect(roster(events).map((m) => m.member)).toEqual(["b"]);
});

it("rejects a failed history page instead of showing an empty roster", async () => {
  vi.stubGlobal("gomsoonDesktop", {
    team: {
      call: async () => ({
        ok: true,
        value: [{ version: 1, share: "s", request: "r", type: "error", body: { code: "not_allowed" } }],
      }),
    },
  });
  await expect(
    sendTeam({
      version: 1,
      share: "s",
      request: "r",
      action: "history",
      body: { of: "events", after: 0, limit: 500 },
    })
  ).rejects.toThrow();
});

it.each(["connections", "rate", "capacity"])("explains a setup limit (%s)", (code) => {
  expect(issue(code)).toMatch(/busy|limit/i);
  expect(issue(code)).toMatch(/try again/i);
});

it.each([true, false])("warns about trust before sign-in (owner %s)", (owner) => {
  const html = render(<Account owner={owner} share="s" />);
  expect(html).toContain("1 GiB");
  expect(html).toContain("administrator");
  expect(html).not.toContain("Allow file");
});
it.each([true, false])("routes sign-in to the right live connection (owner %s)", async (owner) => {
  const sent: unknown[] = [];
  vi.stubGlobal("gomsoonDesktop", {
    team: {
      call: async (input: unknown) => {
        sent.push(input);
        return { ok: true, value: null };
      },
    },
  });
  await signInAction(owner, {
    version: 1,
    share: "s",
    request: "r",
    action: "login",
    body: { provider: "codex" },
  });
  expect(sent).toEqual([
    owner
      ? {
          op: "owner.send",
          share: "s",
          message: { version: 1, share: "s", request: "r", action: "login", body: { provider: "codex" } },
        }
      : { op: "request", share: "s", request: "r", action: "login", body: { provider: "codex" } },
  ]);
});

it("shows a private wait without mixing in credentials", () => {
  const html = render(
    <Account owner={false} share="s" limits={[{ provider: "codex", run: "r", resumeAt: null }]} />
  );
  expect(html).toMatch(/limit/i);
  expect(html).toMatch(/unknown/i);
});

it("labels temporary access and keeps leave available", () => {
  const html = render(<Connection entry={{ share: "s", connected: true, unsaved: true }} refresh={noop} />);
  expect(html).toMatch(/temporary/i);
  expect(html).toMatch(/restart/i);
  expect(html).toContain("Leave project");
});

it("does not mistake a status failure for disabled setup", async () => {
  vi.stubGlobal("gomsoonDesktop", {team: {call: async () => ({ok:false, code:"unavailable"})}});
  await expect(teamStatus()).rejects.toThrow("unavailable");
});
it("recognizes covered worktrees and leaves ended trees available", () => {
  const active = {share:"s",project:"main",covered:["side"],policy:0,ended:false};
  expect(covers(active,"side")).toBe(true);
  expect(covers(active,"elsewhere")).toBe(false);
  expect(covers({...active,ended:true},"side")).toBe(false);
  expect(ownerIssue(new Error("not_allowed"))).not.toMatch(/invitation/i);
});
it("targets cancellation after submission and reports a late success", async () => {
  const controller = new AbortController();
  const sent: string[] = [];
  let finish!: () => void;
  let id = "";
  vi.stubGlobal("gomsoonDesktop", {team:{call:async (input:{op:string;message?:{request:string};request?:string})=>{
    if(input.op==="owner.prepare") return {ok:true,value:{ready:true}};
    if(input.op==="owner.cancelStart") {
      sent.push(input.request!);
      return {ok:true,value:false};
    }
    id=input.message!.request;
    await new Promise<void>(resolve=>{finish=resolve;});
    return {ok:true,value:[{type:"accepted",version:1,request:id,share:"late",body:{seq:1,run:null}}]};
  }}});
  const pending=startSharing("p",preview,true,()=>!controller.signal.aborted,controller.signal);
  await vi.waitFor(()=>expect(id).not.toBe(""));
  controller.abort();
  finish();
  expect(await pending).toBe("late");
  expect(sent).toEqual([id]);
});

it("offers a status retry for a missing desktop reply", async () => {
  vi.stubGlobal("gomsoonDesktop", {team:{call:async ()=>undefined}});
  await expect(teamStatus()).rejects.toThrow("unavailable");
});

it("lets the owner deny a waiting destination without giving it a purpose", () => {
  const decisions: boolean[] = [];
  const card = (purpose: string) => (
    <Destination
      origin="https://api.example.com"
      requester="Sam"
      run="run-1"
      purpose={purpose}
      decide={(allow) => decisions.push(allow)}
    />
  );
  const html = render(card(""));
  expect(html).toContain("Requested by Sam · Run run-1");
  expect(html).toMatch(/<button class="ws-btn danger">Deny destination<\/button>/);
  expect(html).toMatch(/<button class="ws-btn" disabled="">Allow destination<\/button>/);
  const press = (label: string) => {
    const find = (node: any): any => Array.isArray(node) ? node.map(find).find(Boolean)
      : node?.props?.children === label ? node : node?.props && find(node.props.children);
    find(Destination(card("Test data").props)).props.onClick();
  };
  press("Deny destination");
  press("Allow destination");
  expect(decisions).toEqual([false, true]);
});
