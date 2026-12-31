import { DOMAIN_PALETTE } from "../lib/domains";
import { cn } from "@/lib/utils";

/** The signature mark: a small rounded-square tile with the domain's first letter. */
export function DomainTile({ name, index = 0, size = 16, className }: { name: string; index?: number; size?: number; className?: string }) {
  const bg = DOMAIN_PALETTE[index % DOMAIN_PALETTE.length];
  return (
    <span
      aria-hidden
      className={cn("inline-flex items-center justify-center rounded-[4px] text-white font-semibold select-none shrink-0", className)}
      style={{ backgroundColor: bg, width: size, height: size, fontSize: size * 0.62, lineHeight: 1 }}
    >
      {(name || "?").trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** Tile for an email address — finds its domain tile by the domain part. */
export function domainIndexForEmail(domains: { id: string; name: string }[], email: string): number {
  const d = email.split("@")[1] ?? "";
  const i = domains.findIndex((x) => x.name.toLowerCase() === d.toLowerCase());
  return i;
}
