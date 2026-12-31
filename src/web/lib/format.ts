const DAY = 86_400_000;

export function fmtTime(n: number): string {
  const d = new Date(n);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const diff = now.getTime() - d.getTime();
  if (diff > 0 && diff < 6 * DAY) return d.toLocaleDateString([], { weekday: "short" });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { month: "short", day: "numeric" });
  return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function fmtFull(n: number): string {
  return new Date(n).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export function fmtDate(n: number): string {
  return new Date(n).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function fmtSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function textToHtml(s: string): string {
  return escapeHtml(s).replace(/\r?\n/g, "<br>");
}

export function unsubscribeTarget(header: string): { url?: string; mailto?: string } {
  const out: { url?: string; mailto?: string } = {};
  const m = header.match(/<?(https?:\/\/[^>,\s]+)>?/i);
  if (m) out.url = m[1];
  const mm = header.match(/<?mailto:([^>,\s?]+)/i);
  if (mm) out.mailto = mm[1];
  return out;
}
