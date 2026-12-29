import { expect, it } from "vitest";
import { latestLoad } from "./latest-load";

function setup() {
  const answers: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  const used: string[] = [];
  const load = latestLoad(
    () => new Promise<string>((resolve, reject) => { answers.push({ resolve, reject }); }),
    (value) => { used.push(value); },
  );
  return { answers, used, load };
}

it("drops an older answer that arrives last", async () => {
  const { answers, used, load } = setup();
  const both = [load(), load()];
  answers[1]!.resolve("new");
  answers[0]!.resolve("old");
  await Promise.all(both);
  expect(used).toEqual(["new"]);
});

it("ends an older call only when the newest list is in use", async () => {
  const { answers, used, load } = setup();
  const first = load().then(() => [...used]);
  void load();
  answers[0]!.resolve("old");
  answers[1]!.resolve("new");
  expect(await first).toEqual(["new"]);
});

it("fails only when the newest load fails", async () => {
  const { answers, used, load } = setup();
  const first = load();
  const second = load();
  answers[0]!.reject(new Error("offline"));
  answers[1]!.resolve("new");
  await Promise.all([first, second]);
  expect(used).toEqual(["new"]);
  const third = load();
  answers[2]!.reject(new Error("offline"));
  await expect(third).rejects.toThrow("offline");
});
