import type { Config } from "@netlify/functions";
import { createHmac, timingSafeEqual } from "node:crypto";

declare const Netlify: any;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export default async (req: Request) => {
  const user = Netlify.env.get("ADMIN_USER");
  const pass = Netlify.env.get("ADMIN_PASS");
  const secret = Netlify.env.get("TOKEN_SECRET");
  if (!user || !pass || !secret) return json({ error: "server_not_configured" }, 500);

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const okUser = same(String(body.user ?? "").trim().toLowerCase(), user.toLowerCase());
  const okPass = same(String(body.pass ?? ""), pass);
  if (!okUser || !okPass) {
    await new Promise((r) => setTimeout(r, 800));
    return json({ error: "bad_credentials" }, 401);
  }
  const exp = Date.now() + 12 * 60 * 60 * 1000;
  const sig = createHmac("sha256", secret).update(String(exp)).digest("hex");
  return json({ token: `${exp}.${sig}` });
};

export const config: Config = {
  path: "/api/login",
  method: "POST",
  rateLimit: { windowLimit: 8, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
