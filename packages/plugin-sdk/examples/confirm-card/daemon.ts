import type { PluginEntry } from "@gomsoon/plugin-sdk";
import { z } from "zod";

/** A tool call ends after ten minutes, so the question is taken back before that. */
const WAIT_MS = 9 * 60_000;

type Answer = "confirmed" | "declined" | "not answered";

interface Question {
  id: string;
  agentId: string;
  question: string;
  detail: string;
  finish: (answer: Answer) => void;
}

export default ((gomsoon) => {
  const waiting = new Map<string, Question>();
  let asked = 0;

  const changed = () => gomsoon.publish("changed");

  gomsoon.tools.add({
    name: "ask_user_to_confirm",
    description:
      "Shows the user a card with a question and two buttons in this chat, and waits for the answer. Use it before an action that cannot be undone.",
    access: "read",
    input: z.object({ question: z.string().min(1).max(200), detail: z.string().max(2000).default("") }),
    run: ({ question, detail }, call) =>
      new Promise<Answer>((resolve) => {
        const id = `${Date.now().toString(36)}-${(asked += 1)}`;
        const finish = (answer: Answer) => {
          if (!waiting.delete(id)) return;
          clearTimeout(timer);
          resolve(answer);
          changed();
        };
        const timer = setTimeout(() => finish("not answered"), WAIT_MS);
        call.signal.addEventListener("abort", () => finish("not answered"), { once: true });
        waiting.set(id, { id, agentId: call.agent.id, question, detail, finish });
        changed();
        void gomsoon.notify({ title: question, body: call.agent.title, agentId: call.agent.id }).catch(() => {});
      }),
  });

  // A reply that ended, was stopped or failed no longer waits for the answer.
  gomsoon.on("agent.turn.finished", ({ agent }) => {
    for (const entry of [...waiting.values()]) if (entry.agentId === agent.id) entry.finish("not answered");
  });

  gomsoon.requests.handle("waiting", (input) => {
    const { agentId } = input as { agentId: string };
    return [...waiting.values()]
      .filter((entry) => entry.agentId === agentId)
      .map(({ id, question, detail }) => ({ id, question, detail }));
  });

  gomsoon.requests.handle("answer", async (input) => {
    const { id, confirmed } = input as { id: string; confirmed: boolean };
    const entry = waiting.get(id);
    // Only the first answer counts, wherever it comes from.
    if (!entry) return { taken: false };
    entry.finish(confirmed ? "confirmed" : "declined");
    await gomsoon.agents.note(entry.agentId, {
      text: `${entry.question} — ${confirmed ? "Confirmed" : "Declined"}`,
    });
    return { taken: true };
  });
}) satisfies PluginEntry;
