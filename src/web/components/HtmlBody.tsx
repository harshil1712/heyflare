import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { CaretDownIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import { Button, SkeletonLine, cn } from "@cloudflare/kumo";
import { textToHtml } from "@shared/html";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer nofollow");
  }
});

// Elements that mail clients use to wrap the quoted history of a thread.
const QUOTE_SELECTOR = [".gmail_quote", "blockquote[type=cite]", ".yahoo_quoted", "#divRplyFwdMsg", "#appendonsend", ".moz-cite-prefix", ".protonmail_quote", "div[id^='yiv'] blockquote", ".hey-quote"].join(",");

/** Reads the app's theme so the iframe can follow it. */
function readTheme() {
  const cs = getComputedStyle(document.body);
  const get = (n: string, fb = "") => cs.getPropertyValue(n).trim() || fb;
  return {
    dark: document.documentElement.getAttribute("data-mode") === "dark",
    fg: get("--text-color-kumo-default") || "#37352f",
    bg: get("--color-kumo-base") || "#ffffff",
    muted: get("--text-color-kumo-subtle") || "rgba(55,53,47,.65)",
    border: get("--color-kumo-line") || "rgba(55,53,47,.09)",
  };
}

function useTheme() {
  const [t, setT] = useState(readTheme);
  useEffect(() => {
    const mo = new MutationObserver(() => setT(readTheme()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
    return () => mo.disconnect();
  }, []);
  return t;
}

/** True when the email paints its own backgrounds; then dark mode must not recolor it. */
function paintsOwnBackground(html: string): boolean {
  return /background(?:-color)?\s*:\s*(?!transparent|inherit|none)[^;"']+/i.test(html) || /\bbgcolor\s*=/i.test(html);
}

export function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "input", "button", "meta", "link", "base"],
    FORBID_ATTR: ["onerror", "onload", "onclick", "formaction"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}

function baseStyle(t: ReturnType<typeof readTheme>, ownBg: boolean) {
  // Plain messages follow the app theme. Designed (painted) messages keep their light canvas.
  // The iframe's color-scheme must match the page, otherwise browsers paint an opaque white canvas in dark mode.
  const scheme = ownBg ? "light" : t.dark ? "dark" : "light";
  const fg = ownBg ? "#37352f" : t.fg;
  const muted = ownBg ? "rgba(55,53,47,.65)" : t.muted;
  const border = ownBg ? "rgba(55,53,47,.12)" : t.border;
  return `
  html{color-scheme:${scheme};}
  html,body{margin:0;padding:0;background:transparent;-webkit-text-size-adjust:100%;text-size-adjust:100%;}
  body{display:flow-root;font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6;color:${fg};word-wrap:break-word;overflow-wrap:anywhere;}
  img{max-width:100% !important;height:auto;}
  table{max-width:100% !important;}
  a{color:${fg};text-decoration:underline;text-underline-offset:2px;}
  blockquote{border-left:2px solid ${border};margin:.5em 0;padding-left:1em;color:${muted};}
  pre{white-space:pre-wrap;font-family:ui-monospace,Menlo,monospace;font-size:12.5px;}
  ::selection{background:${fg};color:${ownBg ? "#ffffff" : t.bg};}
  .hey-quoted-hidden{display:none !important;}
`;
}

/** Renders email HTML in a sandboxed iframe that auto-sizes to its content. */
export function HtmlBody({ html, text, trackers = [] }: { html: string; text?: string; trackers?: string[] }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(48);
  const [ready, setReady] = useState(false);
  const [quoted, setQuoted] = useState<{ count: number; shown: boolean }>({ count: 0, shown: false });
  const theme = useTheme();

  const usePlain = !html;
  const ownBg = !usePlain && paintsOwnBackground(html);
  // Painted emails get a light slab only in dark mode; everything else sits directly on the page.
  const slab = ownBg && theme.dark;

  const srcdoc = useMemo(() => {
    const body = usePlain ? `<div style="white-space:pre-wrap">${sanitizeEmailHtml(textToHtml(text || ""))}</div>` : sanitizeEmailHtml(html);
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${baseStyle(theme, ownBg)}</style></head><body>${body}</body></html>`;
  }, [html, text, usePlain, ownBg, theme]);

  const resize = useCallback(() => {
    const doc = ref.current?.contentDocument;
    if (!doc?.body) return;
    doc.body.style.zoom = "1";
    // Fixed-width mail (e.g. 640px newsletters) is scaled down to fit instead of being clipped.
    const fit = doc.documentElement.clientWidth / doc.body.scrollWidth;
    if (fit < 1) doc.body.style.zoom = String(fit);
    // Under zoom, Safari reports offsetHeight/scrollHeight unscaled; the rect may be too, so take the smallest scaled estimate.
    const r = doc.body.getBoundingClientRect().height;
    const h = fit < 1 ? Math.min(r, doc.body.offsetHeight * fit, doc.body.scrollHeight * fit) : Math.max(r, doc.body.offsetHeight, doc.body.scrollHeight);
    if (h > 0) setHeight(Math.min(Math.ceil(h) + 2, 20000));
  }, []);

  const applyQuotes = useCallback((show: boolean) => {
    const doc = ref.current?.contentDocument;
    if (!doc) return 0;
    const nodes = Array.from(doc.querySelectorAll<HTMLElement>(QUOTE_SELECTOR));
    const top = nodes.filter((n) => !nodes.some((o) => o !== n && o.contains(n)));
    for (const n of top) n.classList.toggle("hey-quoted-hidden", !show);
    return top.length;
  }, []);

  const onLoad = useCallback(() => {
    const doc = ref.current?.contentDocument;
    if (!doc) return;
    if (!usePlain) {
      // Start collapsed: pass the *current* state, not its inverse (that left the quotes visible
      // while the button still said "Show quoted text", so the first click appeared to do nothing).
      const count = applyQuotes(quoted.shown);
      setQuoted((q) => ({ count, shown: q.shown }));
    }
    resize();
    setReady(true);
    try {
      const ro = new ResizeObserver(() => resize());
      if (doc.body) ro.observe(doc.body);
    } catch {
      /* ignore */
    }
    doc.querySelectorAll("img").forEach((img) => img.addEventListener("load", resize));
    setTimeout(resize, 300);
    setTimeout(resize, 1500);
    // Links inside the sandbox can't navigate the page — open them in a new tab instead.
    doc.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    });
    doc.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      const a = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a) return;
      const raw = (a.getAttribute("href") ?? "").trim();
      if (!raw || raw.startsWith("#") || /^(javascript|data|cid|blob):/i.test(raw)) {
        ev.preventDefault();
        return;
      }
      let href: string;
      if (/^(mailto|tel):/i.test(raw)) {
        href = raw;
      } else {
        try {
          href = new URL(raw, location.href).toString();
        } catch {
          ev.preventDefault();
          return;
        }
      }
      ev.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resize, usePlain, applyQuotes]);

  useEffect(() => {
    const onWin = () => resize();
    window.addEventListener("resize", onWin);
    return () => window.removeEventListener("resize", onWin);
  }, [resize]);

  const toggleQuotes = () => {
    const show = !quoted.shown;
    applyQuotes(show);
    setQuoted((q) => ({ ...q, shown: show }));
    setTimeout(resize, 30);
  };

  return (
    <div className="relative">
      {trackers.length > 0 && (
        <div className="mb-2">
          <span
            className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-kumo-recessed px-2 py-1 text-xs text-kumo-subtle"
            title={trackers.join(", ")}
          >
            <ShieldCheckIcon className="shrink-0" />
            <span className="truncate">
              Blocked {trackers.length} tracker{trackers.length === 1 ? "" : "s"} · {trackers.slice(0, 2).join(", ")}
              {trackers.length > 2 ? ` +${trackers.length - 2}` : ""}
            </span>
          </span>
        </div>
      )}
      <div className={cn("relative overflow-hidden", slab && "rounded-md bg-white px-3 py-2", !ready && "opacity-0")} style={{ minHeight: ready ? undefined : 48 }}>
        <iframe
          ref={ref}
          title="message"
          className="email-body"
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          srcDoc={srcdoc}
          onLoad={onLoad}
          style={{ height, colorScheme: slab ? "light" : "normal" }}
        />
      </div>
      {!ready && (
        <div className="absolute inset-x-0 top-0 space-y-2 pt-1">
          <SkeletonLine className="h-3 w-4/5" />
          <SkeletonLine className="h-3 w-3/5" />
        </div>
      )}
      {quoted.count > 0 && (
        <Button variant="ghost" size="xs" className="mt-2 text-kumo-subtle" icon={<CaretDownIcon className={cn(quoted.shown && "rotate-180")} />} onClick={toggleQuotes}>
          {quoted.shown ? "Hide quoted text" : "Show quoted text"}
        </Button>
      )}
    </div>
  );
}
