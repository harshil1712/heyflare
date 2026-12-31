import { useQueryClient } from "@tanstack/react-query";
import { snapshotThreads, undoActions, useThreadAction, type ThreadAction } from "../api";
import { toast } from "./toast";

/** Run an action on threads, with a toast that can undo it. `act` is the same without the toast. */
export function useThreadActions() {
  const act = useThreadAction();
  const qc = useQueryClient();
  const run = (a: ThreadAction, message: string, onDone?: () => void) => {
    const undos = undoActions(a, snapshotThreads(qc, a.ids));
    act.mutateAsync(a).then(() => {
      toast(message, undos.length ? { action: { label: "Undo", onClick: () => undos.forEach((u) => act.mutateAsync(u).catch(toast.error)) } } : undefined);
      onDone?.();
    }, toast.error);
  };
  return { act, run };
}
