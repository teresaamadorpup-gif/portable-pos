import assert from "node:assert/strict";
import test from "node:test";
import { createClient, isAuthRetryableFetchError } from "@supabase/supabase-js";
import { authFetch } from "../src/lib/client";
import { authenticatedOwner } from "../src/server/auth";

/** What Supabase answers for a project over its plan. */
const restricted = () => Response.json({ message: "Service for this project is restricted" }, { status: 402 });
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (expiresAt: number) => [encode({ alg: "HS256", typ: "JWT" }), encode({ sub: "one", exp: expiresAt, iat: expiresAt - 3600 }), "c2ln"].join(".");

test("the server calls a restricted project an outage, not a bad login", async (t) => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "test";
  t.mock.method(globalThis, "fetch", async () => restricted());
  const request = new Request("http://localhost/api/pos", { headers: { authorization: "Bearer " + token(Math.floor(Date.now() / 1000) + 3600) } });
  await assert.rejects(authenticatedOwner(request), { status: 503 });
});

test("a phone keeps its saved login while the project is restricted", async (t) => {
  let ahead = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + ahead);
  // Each try takes long enough that the library stops retrying.
  t.mock.method(globalThis, "fetch", async () => { ahead += 60_000; return restricted(); });
  const expiresAt = Math.floor(now() / 1000) - 60;
  const session = JSON.stringify({ access_token: token(expiresAt), refresh_token: "refresh", token_type: "bearer", expires_in: 3600, expires_at: expiresAt, user: { id: "one" } });
  const saved = new Map([["login", session]]);
  const client = createClient("http://127.0.0.1:1", "test", {
    global: { fetch: authFetch },
    auth: { storageKey: "login", autoRefreshToken: false, detectSessionInUrl: false, persistSession: true,
      storage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => { saved.set(key, value); }, removeItem: (key) => { saved.delete(key); } } },
  });
  const { error } = await client.auth.getSession();
  assert.ok(isAuthRetryableFetchError(error));
  assert.equal(saved.get("login"), session);
});
