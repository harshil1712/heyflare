import type { QueryClient } from "@tanstack/react-query";
import type { Draft } from "@shared/types";
import { api, ApiError, invalidateMail } from "../api";
import { fmtFull } from "./format";
import { toast, toasts } from "./toast";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SendOptions {
  /** Schedule for this time instead of sending now. */
  sendAt?: number;
  /** Seconds the send can be taken back; 0 sends straight away. */
  undoSeconds: number;
  /** Open the draft again, after Undo or a failed send. */
  reopen: (draft: Draft) => void;
  /** The server has accepted the send, so the composer can close. */
  onQueued: () => void;
}

/** Send a saved draft and tell the user how it went. */
export async function sendDraft(qc: QueryClient, id: string, { sendAt, undoSeconds, reopen, onQueued }: SendOptions): Promise<void> {
  // On this device's clock, which may differ from the server's.
  const due = Date.now() + undoSeconds * 1000;
  const sent = await api.post<{ scheduled?: boolean }>("/api/send", {
    draft_id: id,
    ...(sendAt ? { send_at: sendAt } : undoSeconds ? { undo_seconds: undoSeconds } : {}),
  });
  onQueued();
  invalidateMail(qc);
  if (sendAt) return void toast.success(`Scheduled for ${fmtFull(sendAt)}`);
  if (!sent.scheduled) return void toast.success("Sent");

  let undone = false;
  const undo = async () => {
    try {
      await api.post("/api/send/cancel", { draft_id: id });
      undone = true;
      reopen(await api.get<Draft>(`/api/drafts/${id}`));
      invalidateMail(qc);
    } catch (e) {
      toast.error(e instanceof ApiError && e.status === 404 ? "Too late, it's already sent" : e);
    }
  };
  const sending = toast("Sending…", { timeout: undoSeconds * 1000, action: { label: "Undo", onClick: () => void undo() } });

  // The server deletes a draft once it is sent, and marks it failed when it can't be. Before it is
  // due, a missing draft was deleted by hand and one back in "draft" was cancelled by hand.
  while (!undone && Date.now() < due + 30_000) {
    await sleep(3000);
    try {
      const draft = await api.get<Draft>(`/api/drafts/${id}`);
      if (draft.status === "draft") return toasts.close(sending);
      if (draft.status !== "failed") continue;
      toasts.close(sending);
      if (!undone) toast.error(`Couldn't send: ${draft.error}`, { action: { label: "Open draft", onClick: () => reopen(draft) } });
      return invalidateMail(qc);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) continue;
      toasts.close(sending);
      if (Date.now() < due) return;
      if (!undone) toast.success("Sent");
      return invalidateMail(qc);
    }
  }
}
