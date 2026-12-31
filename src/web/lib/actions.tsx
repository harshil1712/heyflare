import type { ReactNode } from "react";
import { ArchiveIcon, FlagIcon, TrashIcon, TrayIcon } from "@phosphor-icons/react";
import type { ThreadAction } from "../api";

export interface ActionDef {
  label: string;
  icon: ReactNode;
  toast: string;
  action: Omit<ThreadAction, "ids">;
}

export const ACTIONS = {
  archive: { label: "Archive", icon: <ArchiveIcon />, toast: "Archived", action: { action: "move", folder: "archive" } },
  trash: { label: "Move to trash", icon: <TrashIcon />, toast: "Moved to trash", action: { action: "move", folder: "trash" } },
  spam: { label: "Mark as spam", icon: <FlagIcon />, toast: "Marked as spam. The sender is blocked.", action: { action: "spam" } },
  notSpam: { label: "Not spam", icon: <TrayIcon />, toast: "Moved to inbox. The sender is allowed.", action: { action: "not_spam" } },
  toInbox: { label: "Move to inbox", icon: <TrayIcon />, toast: "Moved to inbox", action: { action: "move", folder: "inbox" } },
  /** Asks first, since it can't be undone. */
  delete: { label: "Delete permanently", icon: <TrashIcon />, toast: "Deleted", action: { action: "delete" } },
} satisfies Record<string, ActionDef>;

/** What can be done with a thread, given the folder it is in. */
export function folderActions(folder: string): ActionDef[] {
  if (folder === "spam") return [ACTIONS.notSpam, ACTIONS.delete];
  if (folder === "trash") return [ACTIONS.toInbox, ACTIONS.delete];
  return [ACTIONS.archive, ACTIONS.trash, ACTIONS.spam];
}
