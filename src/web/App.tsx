import { useEffect, useMemo, useState, createContext, useContext } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { SkeletonLine } from "@cloudflare/kumo";
import { useMe } from "./api";
import { Shell } from "./components/Shell";
import { Composer, type ComposeSeed } from "./components/Composer";
import Login from "./pages/Login";
import Setup from "./pages/Setup";
import Consent from "./pages/Consent";

interface ComposeRequest {
  seed: ComposeSeed;
  /** Fresh key per open so a second open always resets the composer. */
  key: number;
}
const ComposeContext = createContext<{ open: (seed: ComposeSeed) => void }>({ open: () => {} });
export const useCompose = () => useContext(ComposeContext);

function useTheme(theme: "light" | "dark" | "system" | undefined) {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const dark = theme === "dark" || (theme !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      root.setAttribute("data-mode", dark ? "dark" : "light");
    };
    apply();
    if (theme === "system" || theme === undefined) {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      mql.addEventListener("change", apply);
      return () => mql.removeEventListener("change", apply);
    }
  }, [theme]);
}

export default function App() {
  const me = useMe();
  const [compose, setCompose] = useState<ComposeRequest | null>(null);
  useTheme(me.data?.user?.settings.theme);
  const ctx = useMemo(
    () => ({ open: (seed: ComposeSeed) => setCompose((c) => ({ seed, key: (c?.key ?? 0) + 1 })) }),
    [],
  );

  return (
    <ComposeContext.Provider value={ctx}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/setup" element={<Setup />} />
        {/* The Worker's /authorize serves this page with the consent payload embedded. */}
        <Route path="/authorize" element={<Consent />} />
        <Route
          path="/*"
          element={
            me.isLoading ? (
              <div className="mx-auto max-w-md space-y-3 p-8">
                <SkeletonLine className="h-8 w-48" />
                <SkeletonLine className="h-12 w-full" />
                <SkeletonLine className="h-12 w-full" />
              </div>
            ) : me.data?.setup_required ? (
              <Navigate to="/setup" replace />
            ) : !me.data?.user ? (
              <Navigate to="/login" replace />
            ) : (
              <Shell />
            )
          }
        />
      </Routes>
      {compose && <Composer key={compose.key} seed={compose.seed} onClose={() => setCompose((c) => (c === compose ? null : c))} />}
    </ComposeContext.Provider>
  );
}
