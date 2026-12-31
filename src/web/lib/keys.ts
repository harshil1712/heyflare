import { useEffect, useRef } from "react";

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

type KeyMap = Record<string, (e: KeyboardEvent) => void>;

/** Global keyboard shortcuts. Ignored while typing in inputs or with modifiers. */
export function useKeys(map: KeyMap, enabled = true) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!enabled) return;
    const fn = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Shortcuts pause while a dialog, menu or list is open. Toasts are dialogs too, but not modal.
      if (document.querySelector('[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      if (isTyping(e) && e.key !== "Escape") return;
      const el = e.target as HTMLElement | null;
      // Don't swallow Enter/Space that a focused button or link needs for its own activation.
      if ((e.key === "Enter" || e.key === " ") && el?.closest?.('button, a, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"]')) return;
      const h = ref.current[e.key];
      if (h) {
        e.preventDefault();
        h(e);
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [enabled]);
}
