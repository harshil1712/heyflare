import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@cloudflare/kumo";

export interface SwipeAction {
  /** Short label next to the icon, e.g. "Trash". */
  label: string;
  icon: ReactNode;
  /** The reveal layer's colour once releasing would commit. */
  tone: "danger" | "info";
  /** Slide the row fully out before running (a move); false springs it back first. */
  slideOut: boolean;
  run: () => void;
}

const HYSTERESIS = 10;
const EDGE_GUARD = 24; // iOS back swipe
const COMMIT = 0.35;
const VELOCITY_MS = 100; // velocity window, and the projection horizon in ms-equivalent
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const armed = (tone: SwipeAction["tone"]) => (tone === "danger" ? "data-armed:bg-kumo-danger" : "data-armed:bg-kumo-info");

const xOf = (el: HTMLElement) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41 || 0;

/**
 * A list row that can be swiped (touch only): left for `left`, right for `right`.
 * The finger is tracked by writing transform directly; React only mounts/unmounts.
 */
export function SwipeRow({ left, right, children }: { left: SwipeAction; right: SwipeAction; children: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const underLeft = useRef<HTMLDivElement>(null);
  const underRight = useRef<HTMLDivElement>(null);
  const anim = useRef<Animation | null>(null);
  const g = useRef({
    active: false, // pointer down, axis not decided yet
    dragging: false,
    decided: false,
    x: 0, // the row's current offset, including where an interrupted settle left it
    downX: 0,
    downY: 0,
    anchor: 0, // clientX that maps to x = 0
    moves: [] as { x: number; t: number }[],
    suppressClick: false,
  });

  useEffect(() => () => anim.current?.cancel(), []);

  const paint = (x: number) => {
    row.current!.style.transform = `translateX(${x}px)`;
    underLeft.current!.hidden = x <= 0;
    underRight.current!.hidden = x >= 0;
    if (x !== 0) {
      // The action colour shows where releasing right now would commit (offset + projection).
      const w = wrap.current!.clientWidth;
      const commit = Math.abs(x + velocity() * 120) > w * COMMIT;
      (x < 0 ? underRight : underLeft).current!.toggleAttribute("data-armed", commit);
    }
  };

  const velocity = (): number => {
    const m = g.current.moves;
    const now = performance.now();
    const past = m.filter((p) => now - p.t <= VELOCITY_MS);
    if (past.length < 2) return 0;
    return (past[past.length - 1].x - past[0].x) / (past[past.length - 1].t - past[0].t); // px/ms
  };

  /** Animate to `to` and call `then` at the end; a cancelled animation never runs `then`. */
  const settle = (to: number, then?: () => void) => {
    const el = row.current;
    if (!el) return void then?.();
    const from = xOf(el);
    anim.current?.cancel();
    el.style.transform = `translateX(${to}px)`;
    g.current.x = to;
    const done = () => {
      if (to === 0) paint(0);
      then?.();
    };
    if (from === to) return done();
    const a = el.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], { duration: 250, easing: EASE, fill: "backwards" });
    anim.current = a;
    a.onfinish = done;
  };

  /** A touch that never became a swipe may have stopped the row halfway. */
  const rest = () => {
    if (g.current.x !== 0) settle(0);
  };

  const end = (e: React.PointerEvent) => {
    const s = g.current;
    if (!s.active && !s.dragging) return;
    s.active = false;
    if (!s.dragging) return rest();
    s.dragging = false;
    row.current!.releasePointerCapture(e.pointerId);
    const x = s.x;
    const projected = x + velocity() * 120;
    const w = wrap.current!.clientWidth;
    const a = projected < -w * COMMIT && x < 0 ? left : projected > w * COMMIT && x > 0 ? right : null;
    if (!a) return settle(0);
    s.suppressClick = true;
    if (a.slideOut && !reduced()) {
      settle(x < 0 ? -w : w, () => {
        a.run();
        // Success unmounts the row; a failed action re-shows it, so it must sit at 0.
        requestAnimationFrame(() => row.current && paint(0));
      });
    } else {
      settle(0, a.run);
    }
  };

  const down = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    if (e.clientX < EDGE_GUARD) return;
    const s = g.current;
    // Interrupt a settle where the row is now, so read before cancelling. Its `then` never runs.
    s.x = xOf(row.current!);
    anim.current?.cancel();
    row.current!.style.transform = `translateX(${s.x}px)`;
    s.active = true;
    s.decided = false;
    s.downX = e.clientX;
    s.downY = e.clientY;
    s.anchor = e.clientX - s.x;
    s.moves = [{ x: e.clientX, t: performance.now() }];
    s.suppressClick = false;
  };

  const move = (e: React.PointerEvent) => {
    const s = g.current;
    if (!s.active && !s.dragging) return;
    s.moves.push({ x: e.clientX, t: performance.now() });
    if (s.moves.length > 40) s.moves.shift();
    if (!s.dragging) {
      if (s.decided) return;
      const dx = e.clientX - s.downX;
      const dy = e.clientY - s.downY;
      if (Math.abs(dx) < HYSTERESIS && Math.abs(dy) < HYSTERESIS) return;
      s.decided = true;
      if (Math.abs(dy) >= Math.abs(dx)) {
        s.active = false; // vertical scroll wins — give up on this gesture
        return rest();
      }
      // The hysteresis already travelled: re-anchor so the row doesn't jump by it.
      s.anchor = e.clientX - s.x;
      s.dragging = true;
      row.current!.setPointerCapture(e.pointerId);
    }
    s.x = e.clientX - s.anchor;
    paint(s.x);
  };

  const cancel = () => {
    g.current.active = g.current.dragging = false;
    rest();
  };

  return (
    <div ref={wrap} className="relative">
      <div aria-hidden>
        <div ref={underLeft} hidden className={cn("absolute inset-0 flex items-center gap-1.5 bg-kumo-recessed pl-4 text-kumo-subtle [&[hidden]]:hidden data-armed:text-white", armed(right.tone))}>
          {right.icon}
          <span className="text-sm font-medium">{right.label}</span>
        </div>
        <div ref={underRight} hidden className={cn("absolute inset-0 flex items-center justify-end gap-1.5 bg-kumo-recessed pr-4 text-kumo-subtle [&[hidden]]:hidden data-armed:text-white", armed(left.tone))}>
          <span className="text-sm font-medium">{left.label}</span>
          {left.icon}
        </div>
      </div>
      <div
        ref={row}
        style={{ touchAction: "pan-y" }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onClickCapture={(e) => {
          if (g.current.suppressClick) {
            g.current.suppressClick = false;
            e.stopPropagation();
            e.preventDefault();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
