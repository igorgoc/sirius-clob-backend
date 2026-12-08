# Switching From Tailscale Funnel to Cloudflare Tunnel — Operator Checklist

> Follow this checklist right before Mainnet launch when moving from your free Testnet Funnel URL (`https://sirius-server.tail4843ae.ts.net`) to your own domain behind **Cloudflare Tunnel (`cloudflared`)** (`https://api.<your-domain>`).

---

## Why Switch Before Mainnet
- **DDoS & WAF shield:** Cloudflare blocks abusive traffic at its global edge before it ever touches your home internet.
- **Unforgeable client IP:** Cloudflare overwrites `CF-Connecting-IP` at the edge; setting `TRUST_CLOUDFLARE_PROXY=true` ensures the rate limiter keys on the real visitor IP even if an attacker injects fake `X-Forwarded-For` headers.
- **Clean separation:** **Tailscale** becomes 100% private (SSH only), while **Cloudflare Tunnel** handles only public HTTPS.

---

## Step-by-Step Cutover Checklist

### 1. Register Domain & Create Cloudflare Tunnel (5 min)
- [ ] In **Cloudflare Dashboard** (`dash.cloudflare.com`) → **Domain Registration → Register Domains**, register your domain (e.g. `yourdomain.com`).
- [ ] Confirm **2FA** is enabled on your Cloudflare account.
- [ ] Open **Cloudflare Zero Trust** (`one.dash.cloudflare.com`) → **Networks → Tunnels → Create a tunnel → Cloudflared** → name it `sirius-server`.
- [ ] Run the printed `sudo cloudflared service install <TOKEN>` command directly on `sirius-server` (via `ssh -t sirius-server` — never paste the token into chat or git).
- [ ] Under **Public Hostname**, add:
  - **Subdomain / Domain:** `api.<your-domain>`
  - **Service Type:** `HTTP`
  - **URL:** `127.0.0.1:8088`
  - Click **Save tunnel**.

### 2. Enable `TRUST_CLOUDFLARE_PROXY=true` on `sirius-server` (1 min)
- [ ] Add `TRUST_CLOUDFLARE_PROXY=true` to `/etc/sirius-clob/api.env` (or your Docker run env) so `dashboard/server.js` trusts Cloudflare's edge-overwritten `CF-Connecting-IP` header instead of `X-Forwarded-For`.
- [ ] Restart the backend container and verify local health:
  ```bash
  curl -sS http://127.0.0.1:8088/api/clob/health
  ```

### 3. Disable Tailscale Funnel (Keep Tailscale for Private SSH Only) (30 sec)
- [ ] On `sirius-server`, turn off public Funnel so port 8088 is reachable **only** through Cloudflare Tunnel:
  ```bash
  ssh -t sirius-server "sudo tailscale funnel --https=443 off && tailscale funnel status"
  ```
- [ ] Confirm `ssh sirius-server` still works and `sudo ufw status numbered` still allows ONLY `22/tcp on tailscale0`.

### 4. Update Frontend (`web-wallet-exchange`) & Redeploy (2 min)
- [ ] Update `src/modules/services/submodule/clob/clobConfig.ts` (set `VITE_CLOB_MAINNET_API_URL` / default API URL to `https://api.<your-domain>`).
- [ ] Update `public/_headers` `connect-src`: replace `https://sirius-server.tail4843ae.ts.net wss://sirius-server.tail4843ae.ts.net` with `https://api.<your-domain> wss://api.<your-domain>`.
- [ ] Update `CSP_ALLOWED_CONNECT_ORIGINS` in `src/modules/services/submodule/delegatedHarvesting/views/ViewDelegatedHarvesting.vue` to match.
- [ ] Commit & push to `main` so Cloudflare Workers deploys the updated frontend.

### 5. Re-Run Live Security & Spoofed `X-Forwarded-For` Verification (1 min)
- [ ] Run the automated spoofed-IP & live 403/401/400/410 probe against your new Cloudflare Tunnel URL:
  ```bash
  node scripts/test_proxy_ip_spoof.js --url https://api.<your-domain>
  ```
- [ ] Confirm output shows:
  - `Proxy detected: Cloudflare Edge (cf-ray=...)`
  - `GET /api/clob/health -> HTTP 200`
  - `GET /api/clob/circuit-breaker -> HTTP 403`
  - `GET /api/admin/overview -> HTTP 403`
  - `POST /api/bridge/circuit-breaker -> HTTP 401`
  - `POST /api/clob/order -> HTTP 410`
  - `GET /api/clob/balance` (bad key) & `POST /api/l1-exchange/quote` (unknown pair) → `HTTP 400`
- [ ] Verify live CSP & security headers on the frontend:
  ```bash
  curl -sSI https://web-wallet-exchange.igorgoc.workers.dev/ | grep -iE 'content-security-policy|strict-transport-security|x-frame-options'
  ```
- [ ] Update **UptimeRobot** monitor URL to `https://api.<your-domain>/api/clob/health`.
