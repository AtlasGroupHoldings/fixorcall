# Fix or Call - web version

Snap a photo of something broken around the house: see what it is, how urgent it is, the DIY cost with a parts list, and what a pro would charge. Buffalo-area quote requests go to Blitz Home Services.

- `index.html`, `privacy.html`, `terms.html` - static site served by GitHub Pages from the root of `main`.
- `worker/` - Cloudflare Worker scan endpoint. Holds the Anthropic API key as a secret, gives each device 3 free scans, caps scans per IP per day, and returns the same JSON the prototype renders. It also counts scans and quote taps for the 30-day test.

## Go-live checklist
1. Anthropic API account (Approvals #45): create key `fix-or-call-worker`, set the $25/month limit.
2. Free Cloudflare account: `npx wrangler login`, `npx wrangler kv namespace create FOC_KV`, paste the id into `worker/wrangler.toml`, `npx wrangler secret put ANTHROPIC_API_KEY`, `npx wrangler secret put STATS_KEY`, `npx wrangler deploy`.
3. Put the worker URL in `SCAN_URL` at the top of the script in `index.html`.
4. Stripe (Approvals #46): create 3 Payment Links ($2.99 5-pack, $5.99/mo Pro, $4.99 report) and paste them into `PAY`. A Stripe webhook that credits the device (`paid:<device>` in KV) comes next.

Atlas Group Holdings LLC
