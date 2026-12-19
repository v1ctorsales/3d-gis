export const config = { runtime: "nodejs", regions: ["iad1"] };

// `overpass.osm.ch` is deliberately excluded: it responds in ~200ms with a
// valid-shape JSON body whose `elements` array is always empty and whose
// `timestamp_osm_base` is "114469" instead of an ISO date — i.e. the database
// behind it is broken. Because it's the fastest responder, including it makes
// it win every Promise.any race below and starves real layers of data.
const MIRRORS = [
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];

// maxDuration is 60 s (see vercel.json). Race all mirrors in parallel and
// let the fastest healthy one win; if every mirror exceeds this timeout we
// abort cleanly with a 504 instead of having Vercel kill the function.
// Must stay below the client's TIMEOUT_MS in src/services/osm.js.
const TIMEOUT_PER_MIRROR = 38000;

// Overpass mirrors rate-limit / reject requests without a meaningful
// User-Agent string. Vercel edge functions don't send one by default,
// which manifested as every query hanging until our own client timeout.
// Keep URLs out of it: overpass.openstreetmap.fr answers 403 to any UA
// containing "http" (and to curl's default UA).
const USER_AGENT = "gis-3d-webapp/1.0";

function shortName(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Mirrors sometimes answer HTTP 200 with a body that is not usable data:
 * - an XML/HTML "OSM3S Response" error page when their database is down
 *   (e.g. "runtime error: open64: 2 No such file or directory
 *   /opt/osm/db//osm3s_osm_base"),
 * - JSON whose `remark` reports a runtime error (timeout, out of memory),
 * - JSON with a bogus `timestamp_osm_base` (broken database, see above).
 * Returns a short reason string when the body must be rejected, else null.
 */
export function validateOverpassBody(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const m = /<strong[^>]*>Error<\/strong>:\s*([^<]{0,200})/i.exec(text);
    return m ? `non-JSON error: ${m[1].trim()}` : "non-JSON body";
  }
  if (!json || !Array.isArray(json.elements)) return "missing elements array";
  if (typeof json.remark === "string" && /error/i.test(json.remark)) {
    return `remark: ${json.remark.slice(0, 200)}`;
  }
  const base = json.osm3s?.timestamp_osm_base;
  if (base !== undefined && !/^\d{4}-\d{2}-\d{2}T/.test(String(base))) {
    return `invalid timestamp_osm_base: ${base}`;
  }
  return null;
}

/**
 * Fetch a single mirror. Resolves with the response text on 2xx, rejects
 * with a tagged error otherwise. The shared `winnerSignal` lets us abort
 * losers as soon as another mirror has won.
 */
async function tryMirror(url, body, winnerSignal, reqId) {
  const host = shortName(url);
  const started = Date.now();
  const ctrl = new AbortController();
  const onWin = () => ctrl.abort();
  winnerSignal.addEventListener("abort", onWin, { once: true });

  const timeoutHandle = setTimeout(() => {
    ctrl.abort(new Error(`timeout after ${TIMEOUT_PER_MIRROR}ms`));
  }, TIMEOUT_PER_MIRROR);

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
      },
      body,
      signal: ctrl.signal,
    });
    const elapsed = Date.now() - started;
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      console.log(
        `[overpass ${reqId}] ${host} → HTTP ${resp.status} in ${elapsed}ms (${text.length} bytes)`,
      );
      const err = new Error(`${host} → ${resp.status}`);
      err.host = host;
      err.status = resp.status;
      err.elapsed = elapsed;
      throw err;
    }
    const data = await resp.text();
    const problem = validateOverpassBody(data);
    if (problem) {
      console.log(
        `[overpass ${reqId}] ${host} → 200 but bad body in ${elapsed}ms: ${problem}`,
      );
      const err = new Error(`${host} → bad body: ${problem}`);
      err.host = host;
      err.status = resp.status;
      err.elapsed = elapsed;
      throw err;
    }
    console.log(
      `[overpass ${reqId}] ${host} → 200 in ${elapsed}ms (${data.length} bytes) ✓`,
    );
    return { data, host, elapsed };
  } catch (err) {
    const elapsed = Date.now() - started;
    if (winnerSignal.aborted) {
      // Another mirror won — quiet cancel, not a real failure.
      const cancel = new Error(`${host} cancelled (another mirror won)`);
      cancel.host = host;
      cancel.cancelled = true;
      cancel.elapsed = elapsed;
      throw cancel;
    }
    console.log(
      `[overpass ${reqId}] ${host} ✗ ${err.message || err} after ${elapsed}ms`,
    );
    if (!err.host) err.host = host;
    err.elapsed = elapsed;
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
    winnerSignal.removeEventListener("abort", onWin);
  }
}

async function handleOverpass(req) {
  const url = new URL(req.url, "http://localhost");
  let query;

  if (req.method === "GET") {
    query = url.searchParams.get("q");
  } else if (req.method === "POST") {
    query = await req.text();
  } else {
    return new Response("Method not allowed", { status: 405 });
  }

  if (!query) {
    return new Response("Missing query", { status: 400 });
  }

  const reqId = Math.random().toString(36).slice(2, 8);
  const body = `data=${encodeURIComponent(query)}`;
  const overallStart = Date.now();

  console.log(
    `[overpass ${reqId}] dispatching ${MIRRORS.length} mirrors in parallel (query ${query.length} chars)`,
  );

  // Shared "someone won" signal — when any mirror succeeds, the rest abort.
  const winnerCtrl = new AbortController();

  const attempts = MIRRORS.map((m) =>
    tryMirror(m, body, winnerCtrl.signal, reqId),
  );

  try {
    const winner = await Promise.any(attempts);
    // Tell the losers to stop. We don't await them — let them fall off.
    winnerCtrl.abort();
    const totalElapsed = Date.now() - overallStart;
    console.log(
      `[overpass ${reqId}] winner: ${winner.host} in ${winner.elapsed}ms (total ${totalElapsed}ms)`,
    );
    return new Response(winner.data, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "X-Overpass-Mirror": winner.host,
        "Cache-Control":
          "public, s-maxage=604800, stale-while-revalidate=2592000",
      },
    });
  } catch (aggregate) {
    // Promise.any throws AggregateError when every attempt rejects.
    const totalElapsed = Date.now() - overallStart;
    const details = (aggregate.errors || [aggregate]).map((e) => ({
      host: e.host || "unknown",
      message: e.message || String(e),
      status: e.status,
      elapsed: e.elapsed,
    }));
    console.log(
      `[overpass ${reqId}] all mirrors failed in ${totalElapsed}ms:`,
      JSON.stringify(details),
    );
    return new Response(
      JSON.stringify({
        error: "All Overpass mirrors failed",
        elapsedMs: totalElapsed,
        details,
      }),
      {
        status: 504,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      },
    );
  }
}

export async function GET(req) {
  return handleOverpass(req);
}

export async function POST(req) {
  return handleOverpass(req);
}
