import type { QueryClient } from "@tanstack/react-query";
import type { Draft } from "@shared/types";
import { api, ApiError, invalidateMail } from "../api";
import { fmtFull } from "./format";
import { toast } from "./toast";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SendOptions {
  /** Schedule for this time instead of sending now. */
  sendAt?: number;
  /** Seconds the send can be taken back; 0 sends straight away. */
  undoSeconds: number;
  /** Open the draft again, after Undo or a failed send. */
  reopen: (draft: Draft) => void;
}

/** Send a saved draft and tell the user how it went. Lives outside the composer, which is closed by then. */
export async function sendDraft(qc: QueryClient, id: string, { sendAt, undoSeconds, reopen }: SendOptions): Promise<void> {
  const sent = await api.post<{ scheduled: boolean; send_at?: number }>("/api/send", {
    draft_id: id,
    ...(sendAt ? { send_at: sendAt } : undoSeconds ? { undo_seconds: undoSeconds } : {}),
  });
  invalidateMail(qc);
  if (sendAt) return void toast.success(`Scheduled for ${fmtFull(sendAt)}`);
  if (!sent.scheduled) return void toast.success("Sent");

  let undone = false;
  const undo = async () => {
    undone = true;
    try {
      await api.post("/api/send/cancel", { draft_id: id });
      reopen(await api.get<Draft>(`/api/drafts/${id}`));
      invalidateMail(qc);
    } catch (e) {
      toast.error(e instanceof ApiError && e.status === 404 ? "Too late, it's already sent" : e);
    }
  };
  toast("Sending…", { timeout: undoSeconds * 1000, action: { label: "Undo", onClick: () => void undo() } });

  // The server deletes a draft once it is sent, and marks it failed when it can't be.
  await sleep(sent.send_at! - Date.now());
  for (let i = 0; i < 10 && !undone; i++) {
    await sleep(3000);
    try {
      const draft = await api.get<Draft>(`/api/drafts/${id}`);
      if (draft.status !== "failed") continue;
      if (!undone) toast.error(`Couldn't send: ${draft.error}`, { action: { label: "Open draft", onClick: () => reopen(draft) } });
      return invalidateMail(qc);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) continue;
      if (!undone) toast.success("Sent");
      return invalidateMail(qc);
    }
  }
}
