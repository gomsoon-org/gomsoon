import { expect, it } from "vitest";
import { bindingResponse, responder } from "./stun.js";

const binding = Buffer.from("000100002112a4420102030405060708090a0b0c", "hex");
it("returns only a binding for the sender, with the same transaction", () => {
  expect(bindingResponse(binding, "192.0.2.1", 5000)?.toString("hex"))
    .toBe("0101000c2112a4420102030405060708090a0b0c002000080001329ae112a643");
  for (const packet of [binding.subarray(0, 19), Buffer.alloc(516), Buffer.from(binding).fill(3, 1, 2),
    Buffer.from(binding).fill(1, 4, 5), Buffer.from(binding).fill(8, 3, 4)]) {
    expect(bindingResponse(packet, "192.0.2.1", 5000)).toBeUndefined();
  }
  expect(bindingResponse(binding, "192.0.2.1", 53)).toBeUndefined();
});
it("bounds replies per address and across addresses", () => {
  const answer = responder();
  for (let i = 0; i < 12; i++) expect(answer(binding, "192.0.2.1", 5000, 0)).toBeDefined();
  expect(answer(binding, "192.0.2.1", 5000, 1)).toBeUndefined();
  for (let i = 2; i < 22; i++) expect(answer(binding, "192.0.2." + i, 5000, 1)).toBeDefined();
  expect(answer(binding, "192.0.2.99", 5000, 2)).toBeUndefined();
  expect(answer(binding, "192.0.2.1", 5000, 1000)).toBeDefined();
});
