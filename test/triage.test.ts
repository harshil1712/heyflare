import { describe, it, expect } from "vitest";
import { triage, DEFAULT_LABELS, SPAM_THRESHOLD, IMPORTANT_THRESHOLD, LABEL_MIN_PROBABILITY } from "../src/worker/ai/triage";
import { fakeAi, makeParsed, addr } from "./helpers";
import type { Env } from "../src/worker/env";

const envWith = (answers: any): Env => ({ AI: fakeAi(() => ({ answers })) }) as unknown as Env;

const labels = DEFAULT_LABELS.map((l, i) => ({ id: `l${i}`, name: l.name, description: l.description }));
const msg = makeParsed({ from: addr("x@y.z"), subject: "hi" });

describe("triage", () => {
  it("returns untriaged when AI is missing or throws", async () => {
    expect(await triage({} as Env, msg, "me@x.com", labels)).toEqual({ spam: false, spamScore: null, important: false, labelId: null });
    const bad = { AI: fakeAi(() => { throw new Error("boom"); }) } as unknown as Env;
    expect((await triage(bad, msg, "me@x.com", labels)).spamScore).toBeNull();
  });

  it("applies the spam threshold at the boundary", async () => {
    const at = await triage(envWith({ spam: { noul: SPAM_THRESHOLD }, priority: { score: 0 } }), msg, "me@x.com", labels);
    expect(at.spam).toBe(true);
    const under = await triage(envWith({ spam: { noul: SPAM_THRESHOLD - 0.01 }, priority: { score: 0 } }), msg, "me@x.com", labels);
    expect(under.spam).toBe(false);
    expect(under.spamScore).toBeCloseTo(SPAM_THRESHOLD - 0.01);
  });

  it("marks important at the priority threshold and not when spam", async () => {
    const imp = await triage(envWith({ spam: { noul: 0 }, priority: { score: IMPORTANT_THRESHOLD } }), msg, "me@x.com", labels);
    expect(imp.important).toBe(true);
    const notImp = await triage(envWith({ spam: { noul: 0 }, priority: { score: IMPORTANT_THRESHOLD - 1 } }), msg, "me@x.com", labels);
    expect(notImp.important).toBe(false);
    // Spam mail is never important.
    const spamImp = await triage(envWith({ spam: { noul: 1 }, priority: { score: 3 } }), msg, "me@x.com", labels);
    expect(spamImp.important).toBe(false);
  });

  it("maps a confident label choice to its id, ignoring low probability or unknown choices", async () => {
    const supportKey = "support"; // "Support" → key
    const yes = await triage(envWith({ spam: { noul: 0 }, priority: { score: 0 }, label: { choice: supportKey, probabilities: { [supportKey]: LABEL_MIN_PROBABILITY } } }), msg, "me@x.com", labels);
    expect(yes.labelId).toBe("l0");
    const low = await triage(envWith({ spam: { noul: 0 }, priority: { score: 0 }, label: { choice: supportKey, probabilities: { [supportKey]: LABEL_MIN_PROBABILITY - 0.01 } } }), msg, "me@x.com", labels);
    expect(low.labelId).toBeNull();
    const unknown = await triage(envWith({ spam: { noul: 0 }, priority: { score: 0 }, label: { choice: "not_a_real_key", probabilities: { not_a_real_key: 0.99 } } }), msg, "me@x.com", labels);
    expect(unknown.labelId).toBeNull();
  });

  it("a user label literally named 'None' still works (key collision)", async () => {
    const weird = [{ id: "none-id", name: "None", description: "nothing" }];
    const r = await triage(envWith({ spam: { noul: 0 }, priority: { score: 0 }, label: { choice: "none_2", probabilities: { none_2: 0.9 } } }), msg, "me@x.com", weird);
    expect(r.labelId).toBe("none-id");
  });

  it("malformed model output degrades to untriaged, not a crash", async () => {
    const weird = envWith({ spam: { noul: "yes" }, priority: { score: "high" }, label: { choice: 42, probabilities: "nope" } });
    const r = await triage(weird, msg, "me@x.com", labels);
    expect(r).toEqual({ spam: false, spamScore: null, important: false, labelId: null });
  });
});
