// Tiny local HTTP relay run by Bun (via the installed OpenCode binary with
// BUN_BE_BUN=1, or system bun) so requests to stock OpenCode endpoints use
// Bun's TLS/HTTP stack — the OpenCode gateway rejects other clients' requests
// to free-tier models.
//
// POST /proxy  {url, headers, body}  -> upstream response (streamed)

const port = Number(process.env.OC_FETCH_PORT || 0);
if (!port) {
  console.error("OC_FETCH_PORT is required");
  process.exit(1);
}

function corsHeaders(extra) {
  return { "Content-Type": "application/json", ...(extra || {}) };
}

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (req.method === "GET" && u.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders() });
    }
    if (req.method !== "POST" || u.pathname !== "/proxy") {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: corsHeaders() });
    }
    let payload;
    try {
      payload = await req.json();
    } catch {
      return new Response(JSON.stringify({ error: "bad JSON" }), { status: 400, headers: corsHeaders() });
    }
    const target = String(payload.url || "");
    if (!target.startsWith("https://opencode.ai/")) {
      return new Response(JSON.stringify({ error: "blocked target" }), { status: 400, headers: corsHeaders() });
    }
    const headers = payload.headers && typeof payload.headers === "object" ? payload.headers : {};
    try {
      const upstream = await fetch(target, {
        method: "POST",
        headers,
        body: typeof payload.body === "string" ? payload.body : JSON.stringify(payload.body ?? {}),
      });
      const outHeaders = { "Content-Type": upstream.headers.get("content-type") || "application/json" };
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err && err.message ? err.message : err) }), {
        status: 502,
        headers: corsHeaders(),
      });
    }
  },
});

console.log(JSON.stringify({ ok: true, port: server.port }));

// Exit with the parent shim: its stdin pipe closes when the shim exits.
try {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
} catch { /* ignore */ }
