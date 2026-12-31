import { registerServiceWorker } from "./lib/push";
import { installSwMessageListener } from "./lib/sw-events";
import { toasts } from "./lib/toast";
import React, { forwardRef } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Link } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LinkProvider, Toasty, TooltipProvider, type LinkComponentProps } from "@cloudflare/kumo";
import App from "./App";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 10_000, refetchOnWindowFocus: true },
  },
});

/** Kumo renders in-app links with this, so they navigate without a page load. */
const RouterLink = forwardRef<HTMLAnchorElement, LinkComponentProps>(({ href, to, ...props }, ref) => <Link ref={ref} to={href ?? to ?? ""} {...props} />);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <LinkProvider component={RouterLink}>
          <Toasty toastManager={toasts}>
            <TooltipProvider>
              <App />
            </TooltipProvider>
          </Toasty>
        </LinkProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);
installSwMessageListener(queryClient);
void registerServiceWorker();
