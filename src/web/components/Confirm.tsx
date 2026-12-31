import { LayerDialog } from "@cloudflare/kumo";
import type { ReactNode } from "react";

/** Ask before something that can't be undone. */
export function Confirm({ open, onClose, onConfirm, title, children, action, destructive = true }: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  children: ReactNode;
  /** Label of the confirming button. */
  action: string;
  destructive?: boolean;
}) {
  return (
    <LayerDialog.Alert open={open} onOpenChange={(o) => !o && onClose()}>
      <LayerDialog.Content size="sm">
        <LayerDialog.Title>{title}</LayerDialog.Title>
        <LayerDialog.Body><LayerDialog.Description>{children}</LayerDialog.Description></LayerDialog.Body>
        <LayerDialog.Actions dismissLabel="Cancel">
          <LayerDialog.Action variant={destructive ? "destructive" : "primary"} onClick={() => { onClose(); onConfirm(); }}>{action}</LayerDialog.Action>
        </LayerDialog.Actions>
      </LayerDialog.Content>
    </LayerDialog.Alert>
  );
}
