// Scheduled sends: each one gets a Workflow instance that sleeps until its moment.
// The daily cron stays as the backstop for timers that never fired.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "./env";
import { runDueSend } from "./send";

export type TimerParams = { draftId: string; at: number };

export class TimerWorkflow extends WorkflowEntrypoint<Env, TimerParams> {
  async run(event: WorkflowEvent<TimerParams>, step: WorkflowStep) {
    const { draftId, at } = event.payload;
    await step.sleepUntil("wait", at);
    await step.do("fire", async () => (await runDueSend(this.env, draftId, at)).status);
  }
}

/** Instance id encodes `at`, so a reschedule creates a new instance; stale ones no-op when they fire. */
export async function scheduleTimer(env: Env, p: TimerParams): Promise<void> {
  const id = `send-${p.draftId}-${Math.trunc(p.at)}`;
  try {
    await env.TIMERS.create({ id, params: p });
  } catch (e) {
    if (!/already exists/i.test(String((e as Error)?.message ?? e))) throw e;
  }
}
