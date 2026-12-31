import { createKumoToastManager } from "@cloudflare/kumo";

/** Mounted by <Toasty> in main.tsx; usable from anywhere. */
export const toasts = createKumoToastManager();

interface ToastOptions {
  timeout?: number;
  action?: { label: string; onClick: () => void };
}

function show(title: string, variant: "default" | "success" | "error", { timeout, action }: ToastOptions = {}) {
  const id: string = toasts.add({
    title,
    variant,
    // Anything with a button stays long enough to reach it.
    timeout: timeout ?? (action || variant === "error" ? 8000 : 4000),
    actions: action && [{ children: action.label, onClick: () => { toasts.close(id); action.onClick(); } }],
  });
  return id;
}

export const toast = (title: string, options?: ToastOptions) => show(title, "default", options);
toast.success = (title: string, options?: ToastOptions) => show(title, "success", options);
toast.error = (e: unknown, options?: ToastOptions) => show(e instanceof Error ? e.message : String(e), "error", options);
