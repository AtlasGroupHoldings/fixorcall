// Fix or Call - scan endpoint (Cloudflare Worker)
// Holds the Anthropic API key as a secret, rate limits per device + IP,
// and returns the same JSON shape the prototype renders.
//
// Secrets / bindings (set in Cloudflare dashboard or with wrangler):
//   ANTHROPIC_API_KEY  (secret)  - from console.anthropic.com (Approvals #45)
//   FOC_KV             (KV)      - stores scan counts per device and IP
//   ALLOWED_ORIGIN     (var)     - https://atlasgroupholdings.github.io or the custom domain
//   FREE_SCANS         (var)     - "3"
//   DAILY_IP_LIMIT     (var)     - "15" (stops one person burning the $25 cap)
//   MODEL              (var)     - e.g. "claude-sonnet-4-5" (any current vision model)

const PROMPT = `You are an experienced US residential contractor and home inspector. A homeowner sent photos and a description of a home problem. Diagnose it plainly and price it realistically for their area (ZIP given; if blank, use US averages). Be honest about uncertainty. Anything involving gas, electrical panels or service wiring, structural failure, asbestos, mold over 10 sq ft, or roof work above one story: set diy.doable false and explain why. Return ONLY JSON:
{"item":"what it is","problem":"short name of the problem, max 8 words","severity":"low|medium|high|danger","confidence":"low|medium|high","safety":"one sentence or empty string","diy":{"doable":true,"why_not":"","cost_low":0,"cost_high":0,"time":"e.g. 2-3 hours","difficulty":"Easy|Moderate|Hard","steps":["3 to 7 short steps"],"tools":["..."],"parts":[{"name":"specific store-searchable part name","approx_price":"$12"}]},"pro":{"trade":"type of pro","cost_low":0,"cost_high":0,"notes":"what a pro would do and what could make it cost more"},"questions":["up to 3 things that would sharpen the estimate"]}`;

const MAX_IMAGES = 3;
const MAX_IMAGE_B64 = 1_500_000; // ~1.1 MB per image after the page shrinks it
const MAX_DESC = 1000;

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
function json(body, status, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(env) },
  });
}
const today = () => new Date().toISOString().slice(0, 10);

async function counts(env, deviceId, ip) {
  const dKey = `dev:${deviceId}`;
  const iKey = `ip:${ip}:${today()}`;
  const [d, i, paid] = await Promise.all([
    env.FOC_KV.get(dKey),
    env.FOC_KV.get(iKey),
    env.FOC_KV.get(`paid:${deviceId}`), // set by the Stripe webhook later
  ]);
  return { dKey, iKey, used: +d || 0, ipUsed: +i || 0, paid: paid ? JSON.parse(paid) : null };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(env) });

    const origin = request.headers.get("Origin") || "";
    if (env.ALLOWED_ORIGIN && origin && origin !== env.ALLOWED_ORIGIN) {
      return json({ error: "forbidden" }, 403, env);
    }

    // GET /credits?device=... -> how many scans this device has left
    if (request.method === "GET" && url.pathname === "/credits") {
      const deviceId = (url.searchParams.get("device") || "").slice(0, 64);
      if (!/^[a-zA-Z0-9-]{16,64}$/.test(deviceId)) return json({ error: "bad_device" }, 400, env);
      const ip = request.headers.get("CF-Connecting-IP") || "0";
      const c = await counts(env, deviceId, ip);
      return json(creditInfo(c, env), 200, env);
    }

    // POST /event {name:"quote_tap"} -> daily counter for the 30-day test
    if (request.method === "POST" && url.pathname === "/event") {
      let ev = {};
      try { ev = JSON.parse(await request.text()); } catch {}
      if (ev.name === "quote_tap") {
        const k = `stat:quote_tap:${today()}`;
        await env.FOC_KV.put(k, String((+(await env.FOC_KV.get(k)) || 0) + 1));
      }
      return new Response(null, { status: 204, headers: cors(env) });
    }

    // GET /stats?key=... -> last 30 days of scans + quote taps (for the weekly scorecard)
    if (request.method === "GET" && url.pathname === "/stats") {
      if (!env.STATS_KEY || url.searchParams.get("key") !== env.STATS_KEY) return json({ error: "forbidden" }, 403, env);
      const out = [];
      for (let i = 0; i < 30; i++) {
        const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
        const [s, q] = await Promise.all([env.FOC_KV.get(`stat:scans:${d}`), env.FOC_KV.get(`stat:quote_tap:${d}`)]);
        out.push({ date: d, scans: +s || 0, quote_taps: +q || 0 });
      }
      return json(out, 200, env);
    }

    if (request.method !== "POST" || url.pathname !== "/scan") return json({ error: "not_found" }, 404, env);

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400, env); }

    const deviceId = String(body.device || "").slice(0, 64);
    if (!/^[a-zA-Z0-9-]{16,64}$/.test(deviceId)) return json({ error: "bad_device" }, 400, env);
    const desc = String(body.description || "").slice(0, MAX_DESC);
    const zip = /^\d{5}$/.test(body.zip || "") ? body.zip : "unknown";
    const images = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : [];
    for (const img of images) {
      if (typeof img !== "string" || img.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=]+$/.test(img)) {
        return json({ error: "bad_image" }, 400, env);
      }
    }
    if (!desc && !images.length) return json({ error: "empty" }, 400, env);

    const ip = request.headers.get("CF-Connecting-IP") || "0";
    const c = await counts(env, deviceId, ip);
    const info = creditInfo(c, env);
    if (c.ipUsed >= (+env.DAILY_IP_LIMIT || 15)) return json({ error: "rate_limited" }, 429, env);
    if (info.left <= 0) return json({ error: "out_of_scans", ...info }, 402, env);

    const content = [
      ...images.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
      { type: "text", text: `${PROMPT}\n\nZIP: ${zip}\nHomeowner says: ${desc || "(no description, see photos)"}\nPhotos attached: ${images.length}` },
    ];

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.MODEL || "claude-sonnet-4-5",
        max_tokens: 1500,
        messages: [{ role: "user", content }],
      }),
    });
    if (!r.ok) {
      const status = r.status === 429 ? 429 : 502;
      return json({ error: status === 429 ? "rate_limited" : "upstream" }, status, env);
    }
    const data = await r.json();
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    let result;
    try {
      const s = text.indexOf("{"), e = text.lastIndexOf("}");
      result = JSON.parse(text.slice(s, e + 1));
    } catch {
      return json({ error: "parse" }, 502, env);
    }

    // Count the scan only after it succeeded.
    const ttl = 60 * 60 * 26;
    await Promise.all([
      c.paid && c.paid.packLeft > 0
        ? env.FOC_KV.put(`paid:${deviceId}`, JSON.stringify({ ...c.paid, packLeft: c.paid.packLeft - 1 }))
        : env.FOC_KV.put(c.dKey, String(c.used + 1)),
      env.FOC_KV.put(c.iKey, String(c.ipUsed + 1), { expirationTtl: ttl }),
      env.FOC_KV.put(`stat:scans:${today()}`, String((+(await env.FOC_KV.get(`stat:scans:${today()}`)) || 0) + 1)),
    ]);

    const after = await counts(env, deviceId, ip);
    return json({ result, credits: creditInfo(after, env) }, 200, env);
  },
};

function creditInfo(c, env) {
  const free = Math.max(0, (+env.FREE_SCANS || 3) - c.used);
  const pro = !!(c.paid && c.paid.proUntil && c.paid.proUntil > Date.now());
  const pack = (c.paid && c.paid.packLeft) || 0;
  return { left: pro ? 999 : free + pack, free, pack, pro };
}
