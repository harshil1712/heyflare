import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { cn } from "@cloudflare/kumo";

export interface SwipeAction {
  label: string;
  icon: ReactNode;
  /** Classes once letting go would run it. */
  armed: string;
  run: () => void;
}

const EDGE = 24; // left to iOS's back swipe
const SLOP = 10;

/** A list row that can be swiped (touch only): left runs `left`, right runs `right`. */
export function SwipeRow({ left, right, children }: { left: SwipeAction; right: SwipeAction; children: ReactNode }) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; t: number; w: number; dragging: boolean } | null>(null);

  const reset = () => {
    start.current = null;
    setDx(0);
  };

  const down = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || !e.isPrimary || e.clientX < EDGE) return;
    start.current = { x: e.clientX, y: e.clientY, t: e.timeStamp, w: e.currentTarget.clientWidth, dragging: false };
  };

  const move = (e: PointerEvent) => {
    const s = start.current;
    if (!s) return;
    if (!s.dragging) {
      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      if (Math.abs(dy) > SLOP && Math.abs(dy) >= Math.abs(dx)) return void (start.current = null);
      if (Math.abs(dx) < SLOP) return;
      s.x += Math.sign(dx) * SLOP; // start from the end of the slop, so the row doesn't jump
      s.dragging = true;
    }
    setDx(e.clientX - s.x);
  };

  const up = (e: PointerEvent) => {
    const s = start.current;
    if (!s?.dragging) return reset();
    // Compute the offset from the event: a fast flick can deliver up before state catches up.
    const x = e.clientX - s.x;
    const a = x < 0 ? left : right;
    const commit = Math.abs(x) > s.w * 0.35 || (Math.abs(x) > 30 && Math.abs(x) / (e.timeStamp - s.t) > 0.5);
    reset();
    if (commit) a.run();
  };

  const action = dx < 0 ? left : right;
  const armed = dx !== 0 && start.current && Math.abs(dx) > start.current.w * 0.35;

  return (
    <div className="relative">
      {dx !== 0 && (
        <div
          aria-hidden
          className={cn("absolute inset-0 flex items-center gap-1.5 bg-kumo-recessed px-4 text-sm font-medium text-kumo-subtle", dx < 0 && "justify-end", armed && action.armed)}
        >
          {dx < 0 && <span>{action.label}</span>}
          {action.icon}
          {dx > 0 && <span>{action.label}</span>}
        </div>
      )}
      <div
        className={cn("relative", dx === 0 && "transition-transform duration-200 motion-reduce:transition-none")}
        style={{ transform: dx !== 0 ? `translateX(${dx}px)` : undefined, touchAction: "pan-y" }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={reset}
      >
        {children}
      </div>
    </div>
  );
}
