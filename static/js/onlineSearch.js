// The one client of POST /api/search (#1089): the topbar search (search.js)
// asks through it, so a refusal is read the same way wherever a search is
// added. DJ Mode searches through the side library and the topbar.
//
// It never asks while online sources are off: the caller gets {off: true}
// without a request, and a 403 refusal from the server (turned off in another
// tab) records the setting as off and answers the same.

import { isOnlineSourcesRefusal, onlineSourcesOn, setOnlineSourcesState } from "./onlineSources.js";

/**
 * Search an online source.
 * @param {{query: string, source?: string, kind?: string, limit?: number, signal?: AbortSignal}} q
 * @returns {Promise<{off: true} | {off: false, items: object[], maxDurationSec: number|null}>}
 *   Throws on a failed request (and an AbortError when `signal` aborts it).
 */
export async function searchOnline({ query, source = "youtube", kind = "track", limit = 8, signal } = {}) {
  if (!onlineSourcesOn()) return { off: true };
  const r = await fetch("/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, source, kind, limit }),
    signal,
  });
  if (r.status === 403) {
    const body = await r.json().catch(() => null);
    if (isOnlineSourcesRefusal(body)) {
      setOnlineSourcesState(false);
      return { off: true };
    }
  }
  if (!r.ok) throw new Error(`POST /api/search -> ${r.status}`);
  const data = await r.json();
  return { off: false, items: Array.isArray(data?.items) ? data.items : [], maxDurationSec: data?.max_duration_sec ?? null };
}
