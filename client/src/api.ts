// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import { createActionClient, spaceQueryClient } from "@hatch/space-sdk/client";

// Cloud reads get a hard 20s ceiling (2026-12-19: on the NAS the cloud
// page sat on a bare 加载中… indefinitely — the fetch had no timeout
// and the view had no error state). Scoped by action name so long
// refresh stages are never cut off; the cloud view turns the abort
// into a visible error + retry button.
const TIMEOUT_MS = 20_000;
const TIMEOUT_ACTIONS = new Set(["getCloud", "getStockDetail"]);

function actionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let action = "";
  try {
    if (typeof init?.body === "string") {
      action = (JSON.parse(init.body) as { action?: string }).action ?? "";
    }
  } catch {
    // Non-JSON body: pass through untouched.
  }
  if (!TIMEOUT_ACTIONS.has(action) || typeof AbortSignal === "undefined" || !("timeout" in AbortSignal)) {
    return fetch(input, init);
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal =
    init?.signal && "any" in AbortSignal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
}

export const api = createActionClient<typeof Actions>({ fetch: actionFetch as typeof fetch });

// Idle-prefetch the cloud snapshot into the same react-query cache the
// cloud view reads (key ["cloud"], 5-minute staleTime — the same
// contract App's cloudQ uses), so opening 云图 paints from cache
// instead of starting the fetch on click. App already idle-prefetches
// it, but last in a sequential queue behind the slow live
// watchlist-PE read; this starts it as soon as the tab is idle and
// react-query dedupes the two. The lazy CloudView chunk needs no
// warming today: the production build has no code splitting, so the
// module is already in the entry bundle. Skipped on save-data / 2g;
// failures are silent (the view fetches on entry, as before).
if (typeof window !== "undefined") {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!conn?.saveData && conn?.effectiveType !== "slow-2g" && conn?.effectiveType !== "2g") {
    const kick = () => {
      if (document.visibilityState !== "visible") return;
      void spaceQueryClient
        .prefetchQuery({ queryKey: ["cloud"], queryFn: () => api.getCloud({}), staleTime: 5 * 60_000 })
        .catch(() => undefined);
    };
    window.setTimeout(() => {
      if ("requestIdleCallback" in window) {
        (window as Window & { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback(kick, {
          timeout: 5000,
        });
      } else {
        kick();
      }
    }, 2000);
  }
}

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";
