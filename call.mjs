// request.json: { "id": "...", "calls": [ { "method": "GET", "path": "/api/v1/report", "body": {...} } ] }
// response.json: { "id", "at", "results": [ { "method", "path", "status", "body" } ] }
import { readFileSync, writeFileSync } from "node:fs";

const req = JSON.parse(readFileSync("request.json", "utf8"));
const base = process.env.ADMIN_URL;

async function oidc() {
  const r = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=smm-admin`, {
    headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  return (await r.json()).value;
}

const results = [];
for (const c of req.calls ?? []) {
  const method = (c.method ?? "GET").toUpperCase();
  if (!String(c.path).startsWith("/api/")) {
    results.push({ method, path: c.path, status: 0, body: "only /api/* paths" });
    continue;
  }
  try {
    const r = await fetch(base + c.path, {
      method,
      headers: { authorization: `Bearer ${await oidc()}`, "content-type": "application/json" },
      body: c.body === undefined ? undefined : JSON.stringify(c.body),
      signal: AbortSignal.timeout(300_000),
    });
    const text = await r.text();
    let body = text;
    try { body = JSON.parse(text); } catch {}
    results.push({ method, path: c.path, status: r.status, body });
  } catch (e) {
    results.push({ method, path: c.path, status: 0, body: String(e) });
  }
  console.log(`${method} ${c.path} -> ${results.at(-1).status}`);
}
writeFileSync("response.json", JSON.stringify({ id: req.id, at: new Date().toISOString(), results }, null, 1));
