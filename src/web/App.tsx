import { useEffect, useMemo, useState, createContext, useContext } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { useMe } from "./api";
import { ToastProvider } from "./components/Toast";
import { Shell } from "./components/Shell";
import { Composer, type ComposeSeed } from "./components/Composer";
import FolderPage from "./pages/FolderPage";
import ThreadPage from "./pages/ThreadPage";
import SearchPage from "./pages/SearchPage";
import DraftsPage from "./pages/DraftsPage";
import ScheduledPage from "./pages/ScheduledPage";
import SettingsPage from "./pages/SettingsPage";
import Login from "./pages/Login";
import Setup from "./pages/Setup";
import NotFound from "./pages/NotFound";
import { Skeleton } from "@/components/ui/skeleton";

export interface ComposeRequest {
  seed: ComposeSeed;
}
export const ComposeContext = createContext<{ open: (seed: ComposeSeed) => void }>({ open: () => {} });
export const useCompose = () => useContext(ComposeContext);

function useTheme(theme: "light" | "dark" | "system" | undefined) {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const dark = theme === "dark" || (theme !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      root.classList.toggle("dark", dark);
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
  const ctx = useMemo(() => ({ open: (seed: ComposeSeed) => setCompose({ seed }) }), []);

  return (
    <ComposeContext.Provider value={ctx}>
      <ToastProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/setup" element={<Setup />} />
          <Route
            path="/*"
            element={
              me.isLoading ? (
                <div className="p-8 space-y-3 max-w-md mx-auto">
                  <Skeleton className="h-8 w-48" />
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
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
        {compose && <Composer seed={compose.seed} onClose={() => setCompose(null)} />}
      </ToastProvider>
    </ComposeContext.Provider>
  );
}
