import { cn } from "@cloudflare/kumo";
import { DOMAIN_PALETTE } from "../lib/domains";

/** The signature mark: a small rounded-square tile with the domain's first letter. */
export function DomainTile({ name, index = 0, size = 16, className }: { name: string; index?: number; size?: number; className?: string }) {
  const bg = DOMAIN_PALETTE[index % DOMAIN_PALETTE.length];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 select-none items-center justify-center rounded-[4px] font-semibold text-white", className)}
      style={{ backgroundColor: bg, width: size, height: size, fontSize: size * 0.62, lineHeight: 1 }}
    >
      {(name || "?").trim().charAt(0).toUpperCase()}
    </span>
  );
}
