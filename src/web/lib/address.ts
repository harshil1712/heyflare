import type { Address } from "@shared/types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "Name <a@b>" or "a@b" → Address. Returns null when it doesn't parse. */
export function parseAddress(s: string): Address | null {
  const p = s.trim();
  if (!p) return null;
  const m = p.match(/^"?([^"<]*)"?\s*<([^>]+)>$/);
  if (m && EMAIL_RE.test(m[2]!.trim())) return { name: m[1]!.trim(), email: m[2]!.trim().toLowerCase() };
  if (EMAIL_RE.test(p)) return { name: "", email: p.toLowerCase() };
  return null;
}

export function formatAddress(a: Address): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}
