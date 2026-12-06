# Fatropay

Mainnet crypto payment gateway with merchant accounts, a wallet dashboard, per-order deposit addresses, and settlement into each merchant's separate receiving wallets.


## Ethereum Sepolia sandbox

Run a separate Fatropay instance with `FATROPAY_NETWORK=sepolia` to test receiving payments, published checkouts, invoices, withdrawals, and scheduled transfers with Sepolia ETH. It uses chain ID `11155111`, its own wallets and sessions, and a database marked specifically for Sepolia. USD checkouts use a fixed sample quote (`SEPOLIA_SAMPLE_USD_RATE`, default `2500`), so they can be tested without a live token price feed. The dashboard and customer checkout label test payments explicitly.

| Variable | Sepolia configuration |
|---|---|
| `SEPOLIA_RPC_URL` | Ethereum Sepolia RPC |
| `SEPOLIA_MASTER_KEY` | Separate 32-byte hex encryption key |
| `SEPOLIA_ADMIN_TOKEN` | Separate admin token of at least 32 characters |
| `SEPOLIA_OPEN_REGISTRATION` | Set to `true` to create test merchant accounts. Enable it only for the sandbox audience you intend to allow. |
| `SEPOLIA_DATABASE_URL` | Separate PostgreSQL database for deployment. Local mode uses `data/fatropay-sepolia.db` by default. |
| `SEPOLIA_CRON_SECRET` | Separate scheduler secret for a hosted deployment |
| `SEPOLIA_OPENAI_API_KEY` | Optional AI drafting for the sandbox |
| `SEPOLIA_CONFIRMATIONS` | Confirmations per test payment, default `2` |

Start locally with `npm run dev:sepolia`. For a hosted sandbox, choose a separate origin and database, apply `FATROPAY_NETWORK=sepolia npm run db:migrate`, and deploy with `FATROPAY_NETWORK=sepolia`. Point the existing worker schedules at the sandbox origin using the sandbox cron secret. Open the sandbox, register a test merchant, and fund a separate payer or merchant wallet with ETH from a [Sepolia faucet](https://ethereum.org/developers/docs/networks/#sepolia). Use chain ID `11155111` in your payer wallet. Test addresses and merchant keys should stay in the sandbox.
## QIE

Set `QIE_RPC_URL=https://rpc1mainnet.qie.digital/` on the mainnet deployment to enable the native QIE asset (`qie:QIEV3`, chain ID `1990`). Keep `CHAIN_ID=1` for the Ethereum provider. The native asset uses the existing wallet, checkout, settlement and transfer flows. USD checkout quotes use the CoinGecko `qie` market feed when a fresh quote is available. QIE ERC-20 tokens are outside this integration.

For the separate QIE testnet on chain `1983`, configure `QIE_TESTNET_RPC_URL=https://rpc1testnet.qie.digital/`, distinct `QIE_TESTNET_MASTER_KEY` (32 random bytes as hex) and `QIE_TESTNET_ADMIN_TOKEN` (at least 32 characters). Set `QIE_TESTNET_OPEN_REGISTRATION=true` to create a sandbox account and start with `npm run dev:qie`. If the primary testnet endpoint is unavailable, use `https://rpc4testnet.qie.digital/`. Fund a test wallet using the [QIE faucet](https://www.qie.digital/faucet). Select `qietestnet:QIE` in checkout. The sandbox uses a sample USD rate, defaulting to $1 per test QIE, and a separate local SQLite database.

For a hosted sandbox, set `FATROPAY_NETWORK=qietestnet` and supply a separate `QIE_TESTNET_DATABASE_URL` and `QIE_TESTNET_CRON_SECRET`. Initialize the sandbox database with `FATROPAY_NETWORK=qietestnet npm run db:migrate`. [Official QIE network settings](https://docs.qie.digital/getting-started-with-qie-blockchain/4.-access-mainnet-or-testnet)

### Token swaps

The dashboard lists every Fatropay mainnet asset and identifies its network. Set one or more of `EXOLIX_API_KEY`, `CHANGENOW_API_KEY`, `SIMPLESWAP_API_KEY`, and `CHANGELLY_PRIVATE_KEY` on the server to activate swaps from Fatropay balances. ChangeNOW requires fixed-rate access on its Business API key. Fatropay compares available fixed-rate quotes for the exact asset and network pair and uses the provider with the highest quoted payout. Fatropay shows the quote and pre-fills its transfer review with the order's deposit address. The connected QIE Wallet flow uses QIEDEX directly on QIE Mainnet.

Changelly can quote native QIE against ETH, BTC, BNB on BNB Smart Chain, and USDT on Ethereum when the current partner catalog enables the exact assets and a fixed quote is available. Register the public key with Changelly and set `CHANGELLY_PRIVATE_KEY` to the corresponding RSA PKCS#8 DER private key in hex on the server. Fatropay compares the payout after the destination network fee and still requires the transaction PIN before funding an order. A Changelly order funded with native QIE uses a direct deposit from the merchant wallet and a transfer quote that expires no later than the funding deadline. [Changelly partner setup](https://docs.changelly.com/development/generate-keys)

The same Swap screen offers connected-wallet quotes from THORChain and 1inch when the pair is eligible. THORChain accepts ETH, USDC, and USDT on Ethereum, BNB on BNB Smart Chain, and AVAX on Avalanche from a compatible browser wallet. It can pay out those assets, BTC, BCH, SOL, or TRX on a different network to the merchant’s Fatropay receive address when that network is enabled. THORChain requires live liquidity and may set a minimum amount. The source transaction is confirmed separately from the destination payout. Set `THORCHAIN_SWAPS_ENABLED=false` to disable it.

Set the server-side `ONEINCH_API_KEY` to enable 1inch Classic quotes for same-chain swaps on Ethereum, BNB Smart Chain, Polygon, and Avalanche. Fatropay accepts supported Aggregation Router V6 transaction formats and shows the minimum payout before requesting a wallet signature. A token may require a separate exact-amount approval. The payout goes to the same connected wallet. For both providers, the connected wallet pays source network gas. QIE cross-chain availability continues to depend on configured exchange providers.

Additional providers use the same Swap screen. Set credentials on the server and enable the supported networks first.

| Provider | Server configuration | Initial coverage |
| --- | --- | --- |
| 0x | `ZERO_X_API_KEY` | Same-chain connected-wallet swaps on Ethereum, BNB Chain, Polygon, and Avalanche |
| Rango | `RANGO_API_KEY` | Same-chain swaps through Rango’s verified router on those EVM networks |
| SwapKit | `SWAPKIT_API_KEY` | Same-chain connected-wallet routes through the supported 1inch router |
| SWFT Bridgers | `BRIDGERS_SOURCE_FLAG` | Cross-chain swaps from BNB Chain, Polygon, or Avalanche into supported Fatropay receive assets |
| Swaps.xyz (MoonPay Trade) | `SWAPS_XYZ_API_KEY` | Floating-rate deposit orders from Fatropay balances on supported EVM networks |
| CoW Swap | `COW_SWAP_ENABLED=true` | Ethereum ERC-20 pairs through signed orders with order tracking |
| LiquidMesh | `LIQUIDMESH_API_KEY`, `LIQUIDMESH_SIGNING_KEY` | Same-chain Ethereum and BNB Chain swaps through the supported router |

Use the approved MoonPay **Trade** credential for Swaps.xyz. For LiquidMesh, register the Ed25519 public key with LiquidMesh and set the signing key to the provider’s Base64 seed or seed plus public key format. The server requires a live quote for the selected amount, assets, and networks. Fatropay compares connected-wallet routes by verified minimum payout and considers floating-rate Swaps.xyz quotes when fixed-rate balance quotes are unavailable. The transaction PIN is required after review. A connected wallet then signs the transaction, approval, or CoW order as appropriate.


### QIE ID on mobile

Set `WALLETCONNECT_PROJECT_ID` to a Reown project ID that allows the Fatropay origin. In a browser without an injected wallet, Fatropay uses QIE Wallet's registered native link, with a pairing QR and copyable URI as alternatives. Set `QIE_WALLET_CONNECT_URL` only to override the pairing link with an official URL that accepts a `uri` query parameter. Fatropay requests WalletConnect message signing on Ethereum with optional QIE Mainnet support, and verifies the recovered signer against the QIE ID on QIE Mainnet (chain `1990`). After approval, users can return to the original browser tab to finish sign-in. [WalletConnect mobile linking](https://docs.walletconnect.com/wallets/flutter/mobile-linking)

### QIE scheduled payout contract

[QiePayout.sol](contracts/QiePayout.sol) forwards the native QIE supplied by the merchant wallet and emits a receipt. It rejects a repeated payout ID from the same wallet. Fatropay continues to manage due dates and PIN authorization, and derives a separate payout ID for each scheduled occurrence. A new schedule records the reviewed contract address. Fatropay checks the deployed bytecode before signing and checks the receipt's payout ID, payer, recipient and amount before marking the withdrawal confirmed. Existing direct schedules keep their original route.

Run `forge test` from the repository root. To deploy, use a funded Foundry account or a hardware wallet. Check the chain ID before broadcasting:

```sh
QIE_RPC=https://rpc4testnet.qie.digital/
test "$(cast chain-id --rpc-url "$QIE_RPC")" = 1983 &&
  forge create contracts/QiePayout.sol:QiePayout --rpc-url "$QIE_RPC" --account qie-testnet --legacy --broadcast
```

The current [verified testnet deployment](https://testnet.qie.digital/address/0x4bB0563dDC8E7ca8CC61E08B27A17bd73BbEa12e?tab=contract) was exercised with a [funded Fatropay payout](https://testnet.qie.digital/tx/0x668428a53f2a33a1b5b79cd85371503e952f282b908de1975fac9fbaf1938584). Verify new deployments on the [QIE Testnet explorer](https://testnet.qie.digital/) using the Solidity version, optimizer and EVM version in `foundry.toml`. Set `QIE_TESTNET_PAYOUT_CONTRACT` in the sandbox environment and restart it. Create a new one-time schedule from a funded test merchant wallet, confirm the contract address in the preview, and check that the recipient receives the exact amount and the run records the transaction hash.

On QIE Mainnet (chain ID `1990`), Fatropay's verified payout contract is [`0x0CFC688161c1cB3E52F5467FFca56cd030f84a85`](https://mainnet.qie.digital/address/0x0CFC688161c1cB3E52F5467FFca56cd030f84a85?tab=contract). Set `QIE_PAYOUT_CONTRACT` to this address in Vercel Production and redeploy. Native QIE withdrawal and schedule reviews show the contract address when configured. Checkout payments can accept QIE Mainnet alone. Customers pay into the checkout deposit address and Fatropay settles from that address through the contract. New direct wallet deposits still go to the receiving address. No production database migration is required. [Deployment transaction](https://mainnet.qie.digital/tx/0x56f48a5af5975a5f4de381e525f23709a15ba9bc3cdf22245f9ed2f275709b11)

## Networks and assets

| Network | Chain | Native coin | Built-in tokens |
| --- | --- | --- | --- |
| Ethereum | 1 | ETH | USDT, USDC, LINK, WBTC |
| BNB Smart Chain | 56 | BNB | Binance-Peg USDT and USDC |
| Polygon PoS | 137 | POL | USDT0 (shown as USDT), native USDC |
| Avalanche C-Chain | 43114 | AVAX | USDT, native USDC |
| Bitcoin | Mainnet | BTC | Core wallet RPC or Alchemy + local signing |
| Bitcoin Cash | Mainnet | BCH | Native BCH |
| Solana | Mainnet-beta | SOL | USDT, USDC (classic SPL Token program) |
| Tron | Mainnet | TRX | USDT (TRC-20) |

USDT is supported on every enabled EVM network, plus Solana and Tron. Bitcoin and Bitcoin Cash are native-coin integrations; no USDT balance or ERC-20 contract is invented for them. Token representations are labeled in the asset names: Binance-Peg assets on BSC and USDT0 on Polygon differ from direct issuer deployments. Other networks, cross-chain bridging, swaps, Bitcoin Cash SLP/CashTokens and Solana Token-2022 are not implemented.

The registry contains **21 network/asset pairs across eight networks**. `GET /api/v1/assets` is authoritative. Every asset has a unique ID such as `ethereum:USDT` or `bsc:USDT`; prices, logos, balances and receiving addresses appear per network in the dashboard. Missing RPC connections and price feeds display as unavailable rather than zero.

## Run

Requires Node 22 and a compiler toolchain if better-sqlite3 has no prebuilt binary.

```sh
npm install
npm run setup
# Configure the mainnet endpoints in .env; see .env.example.
npm run dev
# Or: npm start
```

Open http://localhost:3080. `npm run dev` restarts the server when imported server files change; refresh the browser after frontend edits. The server binds to loopback. Serve it through an HTTPS reverse proxy and set `NODE_ENV=production` for Secure session cookies.

```dotenv
CHAIN_ID=1
DB_PATH=data/fatropay-mainnet.db
RPC_URL=YOUR_ETHEREUM_MAINNET_RPC
BSC_RPC_URL=YOUR_BSC_MAINNET_RPC
POLYGON_RPC_URL=YOUR_POLYGON_MAINNET_RPC
AVALANCHE_RPC_URL=YOUR_AVALANCHE_C_CHAIN_MAINNET_RPC
CONFIRMATIONS=12
BTC_RPC_URL=http://127.0.0.1:8332/wallet/fatropay
BTC_RPC_USER=YOUR_BITCOIN_CORE_RPC_USER
BTC_RPC_PASSWORD=YOUR_BITCOIN_CORE_RPC_PASSWORD
BTC_CONFIRMATIONS=6
PLATFORM_FEE_BPS=50
PLATFORM_MIN_FEE_USD_CENTS=2
AUTO_SWEEP=true
COINGECKO_API_KEY=
```

Only configure networks you intend to connect. EVM providers must support historical balances and `eth_call` at the confirmation depth. Chain IDs are checked before reading balances or signing. Testnet endpoints are refused. No public RPC or signing service is silently substituted for missing configuration.

## Supabase + Vercel (fresh deployment)

When `DATABASE_URL` is set, all application data is stored in Supabase Postgres: accounts, sessions, encrypted wallet keys, payments, checkout sessions, signed settlement transactions and the webhook outbox. Local SQLite is only the development fallback. Vercel refuses to start without `DATABASE_URL` and never creates a local database.

1. Create your Supabase project. In **Connect → Transaction pooler**, copy the Postgres URI (port **6543**). Use this backend-only URI as `DATABASE_URL`, rather than the project URL or an anonymous/service API key. Transaction pooling is recommended for serverless connections; the driver uses unnamed parameterized queries and a three-connection pool. See [Supabase connection guidance](https://supabase.com/docs/guides/database/connecting-to-postgres).
2. Initialize the fresh project once: run the SQL in `supabase/migrations/202611050001_fatropay.sql` in Supabase's SQL editor. Alternatively, set `DATABASE_URL` in your local environment and run `npm run db:migrate`. The CLI validates the mainnet marker, takes a migration lock, runs atomically and skips an already installed schema. Do not run migrations as part of every request or preview build.
3. In Vercel, import this repository with **Framework Preset: Other**, **Node.js 22**, and the repository root as the root directory. Clear custom build/output overrides; this Express app needs no frontend build. The supplied `vercel.json` routes the application through `api/index.js`, includes the HTML/static files and allows up to 180 seconds per request. Enable Fluid compute; see [Vercel duration settings](https://vercel.com/docs/functions/configuring-functions/duration).
4. Add production environment variables: `DATABASE_URL`, `MASTER_KEY`, `ADMIN_TOKEN`, `CRON_SECRET`, `NODE_ENV=production`, and the mainnet RPC settings for the networks you support. Generate private values with `npm run setup`; generate `CRON_SECRET` with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep `MASTER_KEY` stable and backed up: it is still required to decrypt wallet keys. If your Supabase connection requires its downloaded root CA, set `DATABASE_CA_CERT` to its PEM; TLS verification is always enabled.
5. Push these changes and deploy. Open `/api/health`, register a new merchant account and check the dashboard. This fresh setup does not import existing local accounts or wallets. Keep preview deployments on a separate Supabase project with separate secrets; do not connect an untrusted preview to the production wallet database.
6. Enable scheduled execution. Create `fatropay_base_url` (your production HTTPS origin, no trailing slash) and `fatropay_cron_secret` (the same `CRON_SECRET` as Vercel) in **Supabase Vault**, then run `supabase/schedule.sql` in the SQL editor. Supabase Cron/pg_net calls `/api/cron/settlements` and `/api/cron/webhooks` once per minute. These endpoints require `Authorization: Bearer <CRON_SECRET>` and use database leases to skip overlapping workers. See [Supabase Cron](https://supabase.com/docs/guides/cron) and [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net).

Vercel does not run the local server's `setInterval` workers. Configure the scheduler even if checkout status updates appear to work: it detects payments without an open browser, sweeps confirmed balances and delivers/retries webhooks. `AUTO_SWEEP=false` disables new automatic sweeps. The scheduler still detects incoming confirmations and follows already-signed settlements and withdrawals to confirmation. The settlement scan uses bounded batches with a persisted cursor. At higher payment volumes, run the same workers on a dedicated service and increase scan capacity rather than relying on a once-per-minute batch.

The migration creates a private `fatropay` schema with RLS enabled and no public, anonymous or authenticated API access. Do not add it to Supabase's exposed schemas. The browser continues using Fatropay's authenticated API; no database password, Supabase service key or wallet key belongs in frontend environment variables. Fatropay's existing merchant login remains in place; this change does not switch users to Supabase Auth.

## Account email

Add and verify `fatropay.app` in Resend. Set `RESEND_API_KEY` in the server environment. By default, account email is sent from `Fatropay <accounts@fatropay.app>` with links to `https://fatropay.app`. Set `RESEND_FROM_EMAIL` and `APP_ORIGIN` to override those defaults for a separate environment.

Run `npm run db:migrate` before deploying this update against PostgreSQL. It adds private email verification and password reset tables while preserving existing accounts and sessions. Existing users can sign in as usual. New users verify their email before signing in. Verification links expire after one hour. Password reset links expire after 30 minutes, work once, and revoke existing sessions on completion.

## Support chat

Signed-in merchants open **Build with AI** from the wallet and switch to **Support** in the full-screen chat. Staff open **Support inbox** after unlocking the admin panel. Conversations are scoped to a merchant, and each side receives updates while the conversation is open. The support inbox can find conversations by merchant name or ID.

Run `npm run db:migrate` before deploying support chat against PostgreSQL. The migration adds the private `support_messages` table.

Support chat endpoints are for the Fatropay dashboard and admin inbox.

| Method and path | Access | Result |
| --- | --- | --- |
| `GET /api/v1/support` | Signed-in merchant session | The current merchant’s messages |
| `POST /api/v1/support` | Signed-in merchant session and CSRF token | Send a merchant message |
| `GET /api/admin/support?search=...` | Admin Bearer credential | Up to 100 conversations ordered by latest activity, optionally filtered by name or exact merchant ID |
| `GET /api/admin/support/{merchant_id}` | Admin Bearer credential | Messages for the selected merchant |
| `POST /api/admin/support/{merchant_id}` | Admin Bearer credential | Send a staff reply |

Both send endpoints accept JSON such as `{"body":"Can you check order 1042?","client_id":"msg-1042-01"}` and return `{ "message": { "id": 1, "sender": "merchant", "body": "Can you check order 1042?", "created_at": "2026-11-23T10:30:00.000Z" } }`. The server assigns the sender. Reuse the same `client_id` and body on retry. Reusing the ID for different text returns `409`. Messages are limited to 2,000 characters.

History endpoints return `{ messages, before }`, with up to 50 messages in chronological order. Pass `?before=CURSOR` to retrieve the preceding page. A null cursor means there are no older messages.

## Switching existing installations

The mainnet server uses `data/fatropay-mainnet.db`, separate from the existing `data/fatropay.db`. On first startup, it imports merchant identities and website accounts, including password hashes, from the old database. It does **not** import payments, signed transactions, receiving wallets, sessions or integration keys. Existing users can sign in with the same credentials; generate new `fp_live_...` integration keys in the dashboard. Imported old API-key hashes are cleared.

Fresh mainnet receiving wallets are assigned. The original testnet database and its keys remain intact for historical access or recovery. Mainnet startup refuses using an unmarked existing database, including the old database itself. A persisted environment marker and payment chain IDs prevent a testnet transaction from being reinterpreted or rebroadcast as a mainnet settlement. Never point `DB_PATH` at the old testnet database.

The migration is idempotent: accounts are imported once, so restarting does not overwrite mainnet account changes. Keep the original `.env`/master key for any encrypted keys in the preserved testnet database.

## Wallets and custody

Every merchant has distinct receiving wallets for the supported networks. Non-EVM wallets are provisioned when first used; Ethereum, BSC, Polygon and Avalanche wallets are created with the account. Their keys and per-order deposit keys are encrypted with AES-256-GCM under `MASTER_KEY`, bound to their wallet identity. Wallet addresses persist across restarts. The API never exposes private keys. Back up `MASTER_KEY` separately from the mainnet database; overwriting it is not a valid key-rotation procedure.

With the Bitcoin Core backend, Bitcoin addresses are provisioned on first use through a dedicated Bitcoin Core descriptor wallet. Core holds their private keys; the Fatropay database stores address ownership. Back up the Bitcoin Core wallet separately: the Fatropay database and `MASTER_KEY` do not contain Bitcoin private keys. Restore the same Core wallet when moving servers.

Each payment receives a fresh address. Confirmed payment funds settle into the merchant's assigned wallet on that same network. Direct deposits of supported assets to receiving wallets also appear in the dashboard. Users can authorize withdrawals to external wallets in the dashboard. Custody and signing remain server-managed; no private key is exported.

## API

Use `Authorization: Bearer fp_live_...` from your backend. Dashboard sessions use HttpOnly cookies and CSRF tokens instead. Integration keys are displayed once, stored as SHA-256 hashes, and immediately revoked when a replacement is generated. Keep them out of storefront JavaScript.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | /api/v1/merchant | Account, per-network receiving wallets and platform fee |
| GET | /api/v1/assets | Supported networks and asset registry |
| GET | /api/v1/quotes | Enabled networks and fresh asset prices without querying balances |
| GET | /api/v1/wallet | Addresses, onchain balances, prices and USD estimates |
| POST | /api/v1/payments | Create an asset-specific payment deposit address |
| GET | /api/v1/payments | Latest 100 payments and settlement errors |
| GET | /api/v1/payments/:id | Refresh asset balance and confirmation status |
| GET | /api/v1/payments/:id/fees | Network fee, platform fee, gas top-up and destination |
| POST | /api/v1/payments/:id/sweep | Settle or reconcile a saved signed transaction |

```sh
curl http://localhost:3080/api/v1/payments \
  -H 'Authorization: Bearer YOUR_MERCHANT_KEY' \
  -H 'Idempotency-Key: order-1001' \
  -H 'Content-Type: application/json' \
  -d '{"currency":"USDT","network":"ethereum","amount":"25.00","reference":"order-1001"}'
```

Alternatively send `{"asset_id":"polygon:USDT","amount":"25.00"}`. For symbols present on multiple networks, `network` is required unless `asset_id` is supplied. Conflicting ID/currency/network fields are rejected. Idempotency keys are scoped to the merchant and compare **network, currency, amount and reference**. Changed payloads return 409.

Amounts must be exact decimal strings. Ethereum, Polygon and Avalanche USDT/USDC use six decimals; the BSC representations use eighteen; BTC and WBTC use eight. Contract code and decimals are verified onchain before balances are read or funds swept. Payment records pin the chain, token contract and precision, and startup refuses registry changes that redefine assets used by existing payments.

Fee responses use `network_fee` and `network_fee_currency`: ETH, BNB, POL, AVAX or BTC. Legacy `*_eth` fields are returned only for Ethereum. The wallet response includes a `wallets` list and an address on each asset row; its legacy top-level `address` refers to Ethereum.

Create an API-only merchant with `POST /api/admin/merchants`, `Authorization: Bearer ADMIN_TOKEN`, and `{"name":"My store"}`. Existing API-only merchants are not automatically linked to newly registered website accounts.

## Customer payment pages

Creating a payment in the dashboard opens a shareable `/pay/<random-token>` page instead of displaying a JSON response. Existing payment rows include an **Open payment page** link. The page shows the merchant, order reference, requested amount, token, correct network, deposit address, copy controls, an open-in-wallet link, and a **30-minute countdown**. Customers do not need a merchant account or API key. Check/fee/settlement actions in the dashboard use readable detail panels.

Each payment's random checkout link and `expires_at` persist in SQLite. The authenticated create/list/status responses include `checkout_url`, `checkout_status` and `expires_at`. Reusing an idempotency key returns the same link and deadline; refreshing a page never extends its window. Earlier mainnet payments receive links with deadlines based on their original creation time.

The public `GET /api/checkout/<random-token>` endpoint returns only customer-facing invoice data and polls balances without exposing merchant credentials, settlement destinations, internal RPC errors or wallet keys. It cannot initiate settlements. Pages are marked noindex and no-store. Wallet links follow ERC-681 for EVM assets and the Bitcoin URI format for BTC.

At expiry, payment instructions and copy/pay controls are hidden or disabled. Blockchain addresses cannot be disabled: expired invoices remain monitored, and late transfers are still recovered by the settlement worker. Full funding first observed before the deadline can finish confirming afterward; funding first observed after the deadline is explicitly labeled late and asks the customer to contact the merchant. This uses the gateway's observation time rather than proving the original transaction's timestamp. Partial payments show the remaining amount. A successful customer payment remains received even if merchant settlement needs gas or fails. Once settlement starts, the receipt preserves received/confirmed amounts rather than showing fee residue as the customer's payment.

The client polls every ten seconds and uses the server's time for its countdown. Public balance refreshes coalesce for five seconds. RPC outages show verification as unavailable and never fabricate a successful payment. The server continues to handle settlement through authenticated routes and its worker.

## API webhooks

Configure one endpoint per merchant in the dashboard's **Webhooks** section, or through the merchant API:

```sh
curl -X PUT http://localhost:3080/api/v1/webhooks \
  -H 'Authorization: Bearer YOUR_MERCHANT_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://your-store.com/webhooks/fatropay","enabled":true}'
```

The initial response includes `signing_secret`, shown once. Save it on your merchant backend. Only encrypted signing secrets are persisted, under `MASTER_KEY`; GET settings and delivery logs never return them. Changing an integration API key does not change a webhook signing secret.

| Event | Meaning |
| --- | --- |
| `payment.created` | A payment request and checkout page were created |
| `payment.confirmed` | Full payment is confirmed and was not first observed after expiry; use this for order fulfillment |
| `payment.late_confirmed` | Full funds were first observed after the deadline and are now confirmed; review instead of automatically fulfilling |
| `payment.expired` | The window ended without full funding observed in time |
| `settlement.submitted` | A saved settlement transaction was broadcast or later found mined |
| `settlement.confirmed` | Settlement reached its required confirmation/finality threshold |
| `settlement.failed` | Settlement execution failed or was found conflicted |
| `webhook.test` | An explicitly requested connectivity test; never fulfill an order from it |

Paid and settled are different events. Customer payment confirmation does not require successful merchant settlement. An on-time payment waiting for confirmations does not expire while it waits. A late confirmation may follow an expiry event. Expiry timing follows the checkout's first-observed-funding policy.

Payment and settlement state changes write event signals through SQLite triggers in the same database transaction. Those signals capture immutable, allowlisted snapshots without private keys, raw signed transactions, API keys or checkout access tokens. The worker converts them into persisted events and delivery jobs. It scans expirations even when RPCs are missing or automatic sweeping is disabled. It does not invent confirmations during a chain outage.

The delivery worker runs every ten seconds with at most two concurrent requests and ten jobs per batch. Delivery is **at least once**: crashes/timeouts can cause duplicates, and event order is not guaranteed. Deduplicate by the stable event `id`, not delivery ID. Return a 2xx response after recording the event durably, and do not let a later-arriving expiry revert an already-paid order.

Every POST contains an envelope like:

```json
{
  "id": "evt_...",
  "type": "payment.confirmed",
  "created_at": "2026-11-05T12:00:00.000Z",
  "livemode": true,
  "api_version": "1",
  "data": {
    "payment": {
      "id": "payment-id",
      "reference": "order-1001",
      "amount": "25.0",
      "currency": "USDT",
      "network": "ethereum",
      "status": "paid",
      "late": false
    }
  }
}
```

Additional payment fields include asset/chain identifiers, token contract, deposit address, deadline and observed/confirmed amounts. Settlement events include `data.payment.settlement` with its transaction hash, status, amount and network-fee currency. Decimal amounts are strings in the asset's units. Event payload bytes and event IDs never change on retry or replay.

### Verify signatures

Headers include `X-Fatropay-Event-Id`, `X-Fatropay-Delivery-Id`, `X-Fatropay-Attempt`, and:

```text
X-Fatropay-Signature: t=UNIX_SECONDS,v1=HEX_HMAC_SHA256
```

The signature is HMAC-SHA256 using the **literal signing-secret string** as the key, over `timestamp + "." + raw_request_body`. Each attempt uses a fresh timestamp/signature. Verify against the exact raw bytes before parsing JSON and reject timestamps more than five minutes in the past or future. Do not reserialize parsed JSON for verification.

A reusable constant-time helper is exported by `src/webhook-signatures.js`:

```js
import { verifyWebhook } from './src/webhook-signatures.js';

app.post('/webhooks/fatropay', express.raw({ type: 'application/json', limit: '64kb' }), (req, res) => {
  if (!verifyWebhook(req.body, req.get('X-Fatropay-Signature'), process.env.FATROPAY_WEBHOOK_SECRET)) {
    return res.sendStatus(400);
  }
  const event = JSON.parse(req.body.toString('utf8'));
  // Deduplicate event.id, verify its payment ID/reference/amount/currency/network
  // against your stored order, and persist your work atomically before acknowledging.
  res.sendStatus(200);
});
```

See `examples/webhook-receiver.js` for a SQLite-backed merchant receiver that performs order matching and persistent deduplication. Run it separately on the merchant backend, behind a public HTTPS reverse proxy. Its `orders` table must contain the payment details saved by your order-creation flow. It never fulfills a `webhook.test`, late-payment, or settlement event.

### Delivery retries and management

Only 2xx responses succeed. Errors, timeouts and all non-2xx responses retry up to **eight total attempts**, with delays of 1 minute, 5 minutes, 15 minutes, 1 hour, 3 hours, 6 hours and 12 hours. After that, the delivery is failed until explicitly replayed. In-flight attempts have a 60-second lease so restarts can recover them; this may duplicate an event your receiver already accepted. Every attempt records its timing, HTTP status and a sanitized outcome. Response bodies and signing secrets are not logged.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/v1/webhooks` | Endpoint settings and event types |
| PUT | `/api/v1/webhooks` | Save URL and enabled flag |
| POST | `/api/v1/webhooks/rotate-secret` | Show a new signing secret once |
| POST | `/api/v1/webhooks/test` | Queue a test event |
| GET | `/api/v1/webhooks/events` | Latest 50 events for this merchant |
| GET | `/api/v1/webhooks/deliveries` | Latest 50 delivery records |
| GET | `/api/v1/webhooks/events/:id` | Event payload, deliveries and attempt history |
| POST | `/api/v1/webhooks/events/:id/replay` | Queue the same event for the current endpoint |

These routes accept merchant API keys or authenticated dashboard sessions with CSRF protection for mutations. Endpoint changes, disabling, or secret rotation cancel outstanding deliveries for the old configuration. Update your receiver, then explicitly replay events if needed. A request already received remotely cannot be recalled. Events captured while webhooks are disabled/unconfigured are retained for inspection but are not automatically backfilled when you enable an endpoint.

Endpoints must be public HTTPS on port 443, without URL credentials or fragments. Validation rejects private, loopback, link-local, reserved and mixed public/private DNS answers. Each delivery resolves DNS again and pins the validated address for the TLS connection while preserving the hostname/certificate check. Redirects are not followed. DNS and request timeouts are each five seconds, and response bodies are capped at 64 KiB. For local receiver development, use a public HTTPS tunnel rather than a localhost webhook URL.

## Token registry and prices

Omit `TOKENS_JSON` to use all built-in tokens. Set it to an array to replace the token list; the five native coins remain enabled. Each entry accepts `symbol`, `network`, `name`, `decimals`, `contract`, optional CoinGecko `price_id`, and optional `transfer_returns` (`bool` or `optional`). `optional` handles legacy tokens such as Ethereum USDT whose successful transfer call returns no data. Successful token settlement still requires an exact matching `Transfer` event in the confirmed receipt.

Symbols may repeat across networks but not within the same network. Token contracts are pinned to their network. Example:

```dotenv
TOKENS_JSON='[{"symbol":"USDT","network":"ethereum","name":"Tether USD","decimals":6,"contract":"0xdac17f958d2ee523a2206206994597c13d831ec7","price_id":"tether","transfer_returns":"optional"}]'
```

CoinGecko prices are cached for a minute, reject source data older than ten minutes, and remain unavailable when the feed fails. `COINGECKO_API_KEY` accepts a Demo API key. USD estimates are informational market values; signing and fee arithmetic use integer base units. A portfolio total is shown only when every asset has a balance and a price. Custom tokens use a generic icon; all built-in assets have local icons.

Verified contract references: [Tether deployments](https://tether.to/en/supported-protocols/), [Circle USDC deployments](https://developers.circle.com/stablecoins/usdc-contract-addresses), [USDT0 deployments](https://docs.usdt0.to/technical-documentation/deployments), [Chainlink LINK](https://docs.chain.link/resources/link-token-contracts), [WBTC](https://www.wbtc.network/transparency), and [Trust Wallet's BSC USDT](https://github.com/trustwallet/assets/blob/master/blockchains/smartchain/assets/0x55d398326f99059fF775485246999027B3197955/info.json) / [BSC USDC metadata](https://github.com/trustwallet/assets/blob/master/blockchains/smartchain/assets/0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d/info.json). Actual contract addresses are in `src/assets.js` and the asset API.

## Settlement

The server scans payments in batches of 25 every 30 seconds and continues larger queues across subsequent scans. The dashboard refreshes every 12 seconds while visible. Set `AUTO_SWEEP=false` to use only manual authenticated sweeps.

Native EVM sweeps reserve a 21,000-gas fee and send the confirmed balance minus platform and network fees to the assigned account EOA. Token sweeps transfer the confirmed token balance minus the platform fee, paying gas separately in the network's native coin. Keep ETH, BNB, POL or AVAX in the corresponding receiving wallet for token settlement gas. When required, the gateway signs and saves a gas top-up from that wallet before broadcasting it, then retries the token sweep.

One automatic funding transaction per payment is permitted. Funding caps are 0.002 ETH, 0.002 BNB, 2 POL and 0.02 AVAX. The token gas budget is 120,000 gas; estimation adds a 20% margin once gas is present. Higher-cost tokens, rising fees after funding, and failed funding transactions require operator reconciliation or manual top-up. The dashboard records the reason. Fee-on-transfer and rebasing tokens are unsupported.

Signed funding and settlement transactions are persisted before broadcast. Retries reuse their bytes. Funding nonces are serialized and reserved per merchant/network, including broadcasts that timed out. Receipt status and confirmation depth are checked; token receipts must transfer the exact amount from the deposit to the assigned destination. Failed settlements stay `sweep_failed` when refreshed. One sweep per payment is supported. Late deposits, fee residue, unused gas and accidentally sent other assets require operator recovery. Platform fees remain at payment addresses; treasury collection is not implemented.

## Alchemy Bitcoin, Bitcoin Cash, Solana and Tron

Alchemy does provide Bitcoin RPC, including UTXO indexing and raw-transaction broadcast. A hosted data RPC does not hold wallet keys: Fatropay's Alchemy backend now creates receiving keys locally, encrypts them with `MASTER_KEY`, signs locally and sends only signed transactions to the provider. The existing Core wallet backend is retained.

Run `npm install` after updating. The new signing adapters use `bitcoinjs-lib`, `ecpair`, `tiny-secp256k1`, BitPay's `@bitpay-labs/bitcore-lib-cash`, `@solana/web3.js`, `@solana/spl-token` and `tronweb`. They load lazily, so missing signing dependencies do not break existing EVM or Core integrations; the affected operation reports that dependencies must be installed. Restart the gateway after installation.

```dotenv
BTC_BACKEND=alchemy
BTC_RPC_URL=https://bitcoin-mainnet.g.alchemy.com/v2/YOUR_KEY
BCH_RPC_URL=https://bitcoincash-mainnet.g.alchemy.com/v2/YOUR_KEY
SOLANA_RPC_URL=https://solana-mainnet.g.alchemy.com/v2/YOUR_KEY
TRON_RPC_URL=https://tron-mainnet.g.alchemy.com/v2/YOUR_KEY
TRON_API_KEY=
```

`BTC_BACKEND` defaults to `alchemy` for an Alchemy Bitcoin mainnet URL and `core` otherwise. Hosted BTC and BCH currently require their matching Alchemy mainnet host: they use its JSON-RPC and `/api/v2/utxo/<address>` indexer together. UTXOs are checked against `gettxout`, scripts and exact values before signing. BTC uses native SegWit and BCH uses CashAddr with BCH FORKID signatures. Each input outpoint is reserved per network in SQLite before broadcasting. Platform-fee change must meet the dust threshold: at least 294 satoshis for BTC or 546 satoshis for BCH. Addresses/keys are independent between the two chains.

Existing Bitcoin Core receiving addresses are not silently replaced when changing backends. Accounts with existing Core addresses must keep the Core backend until the operator migrates their keys/funds explicitly. Local Alchemy-backed BTC/BCH keys are in the encrypted Fatropay database and require its master-key backup; Core-backed BTC keys remain in Core and require a separate Core wallet backup.

**Solana:** the adapter verifies the mainnet genesis hash. Incoming balances distinguish `confirmed` from `finalized`; payment completion requires finalized funds. SOL signing uses nine-decimal lamports. SPL tokens use exact integer amounts, verify the classic Token program and configured mint decimals, and enumerate the payment owner's token accounts. SPL sweeps use the assigned account wallet as fee payer, including rent for a new destination associated token account. Keep SOL in that receiving wallet. Native SOL sweeps may retain a minimum rent reserve when a platform-fee residue would otherwise leave a non-rent-exempt account. Fee/rent estimates are separate quote fields. Token-2022 and transfer-fee tokens are excluded.

**Tron:** the adapter checks the mainnet genesis identifier and uses the Solidity API for confirmed balances and receipts. TRX has six decimals. TRC-20 USDT checks decimals and requires an exact confirmed Transfer log. Fees use current chain resource parameters and an Energy estimate, rather than a fixed USDT transfer price. Keep TRX in the assigned receiving wallet. Inactive deposit accounts can need a saved activation top-up, followed by one saved Energy/Bandwidth funding top-up; each stage is persisted and bounded, with at most 200 TRX for the Energy stage. Native TRX sweeps reserve activation and Bandwidth costs conservatively. Unsigned transaction JSON, protobuf/hash integrity, sender, destination, token amount and fee limit are checked before the server signs. No private key is sent to the node. `TRON_API_KEY` supplies a TronGrid-style header when needed; an Alchemy key stays in its URL.

Solana blockhashes and Tron transactions expire. The gateway reconciles saved transaction IDs before retrying, and never automatically creates a new signature for an expired transaction without a verifiable result. Such cases pause for operator reconciliation instead of risking a duplicate payment. Pending and failed transactions have separate states. Quotes may sign locally for estimation but do not broadcast; only the settlement action/worker broadcasts persisted transactions.

Provider/API references: [Alchemy Bitcoin RPC](https://www.alchemy.com/docs/bitcoin/bitcoin-api-overview), [Alchemy Bitcoin UTXOs](https://www.alchemy.com/docs/chains/bitcoin/utxo-api-endpoints/utxo-api-endpoints/get-utxo), [Alchemy BCH address/indexer API](https://www.alchemy.com/docs/chains/bitcoincash/utxo-api-endpoints/utxo-api-endpoints/get-address), [Solana RPC](https://solana.com/docs/rpc), [Tron offline signing](https://developers.tron.network/docs/create-offline-transactions-with-trident-and-tronweb) and [Tron resource estimation](https://developers.tron.network/reference/estimateenergy).

### Bitcoin Core option

For `BTC_BACKEND=core`, use a synchronized Bitcoin Core 30+ **mainnet** node and a dedicated loaded descriptor wallet with private keys enabled. Create a wallet for a new node with:

```sh
bitcoin-cli -named createwallet wallet_name=fatropay descriptors=true load_on_startup=true
```

Use a `/wallet/NAME` RPC endpoint and matching RPC credentials; mainnet's default RPC port is 8332. Keep RPC private. An encrypted wallet must be unlocked by the operator for signing; the gateway does not store a passphrase. Signet, regtest and testnet nodes are refused. Receiving addresses must be owned native SegWit `bc1q...` addresses.

BTC balances come from each address's UTXOs, never the node's total wallet balance. Sweeps select only that payment's confirmed, safe, spendable outputs and use `estimatesmartfee`. Fees are deducted in BTC. The platform fee becomes a change output to the payment address. At the default 0.5% fee, at least 0.000588 BTC is needed for a 294-satoshi platform-fee output under the default dust policy; network fees and a non-dust receiving output must also be covered.

Signed transactions are decoded to check exact inputs, outputs, amounts and fee budget, then persisted before broadcast with their input outpoints reserved in the database. `BTC_CONFIRMATIONS` controls completion; conflicted or abandoned transactions become `sweep_failed`. Sweeps are limited to 100 inputs, bounded fees, and native SegWit. Missing fee data is an error rather than an invented estimate. Fee bumps, replacements, consolidation and abandoned-input recovery are manual. Use this dedicated Core wallet only through the gateway so other processes cannot spend its reserved inputs. See the [Bitcoin Core RPC reference](https://bitcoincore.org/en/doc/30.0.0/rpc/).

## Bitcoin verification and payment recovery

Alchemy's standard Bitcoin JSON-RPC endpoint and its address/UTXO indexer are separate capabilities. Enable the **UTXO add-on** for your Bitcoin app/API key in the Alchemy dashboard; a working `getblockchaininfo` response alone does not enable address balance lookup. Fatropay uses REST `/api/v2/utxo/<address>` to discover deposits and validates each returned output's live script, amount and confirmation count with `gettxout`. Spent outputs and unconfirmed outputs cannot be counted as confirmed merely because an indexer reports an old balance. HTTP 401/403/404 indexer failures now identify the missing add-on/access permissions; HTTP 429 identifies a provider rate limit. Provider endpoint credentials and raw error bodies are never included in user errors. See [Alchemy's UTXO enablement guide](https://www.alchemy.com/docs/bitcoin/utxo-migration-guide).

In **Withdraw → Check Bitcoin confirmations**, inspect the exact assigned withdrawal address and each incoming output's live-node confirmations, indexer confirmations, coinbase maturity and eligibility. This differs from the original customer's payment address. The withdrawal view now displays its source address, total balance, confirmed balance and required confirmation depth, and refreshes when opened. Both withdrawal input selection and balance calculation use the same live-node-verified output data, so a lagging indexer's confirmation count cannot independently block an otherwise confirmed output. No confirmation threshold is reduced or bypassed. If the live node itself reports fewer confirmations than an explorer, reconcile the provider's block height and incoming sweep transaction before spending.

In **Payments → Verify BTC transfer**, paste the customer transaction ID. This checks mainnet RPC connectivity, whether the transaction pays the exact saved address, the amount and confirmations, whether matching outputs remain unspent, and whether normal address verification works. The result keeps on-chain transaction evidence separate from Fatropay's recorded status. A submitted hash alone never marks an invoice paid or bypasses confirmation depth. Once address verification is restored, use **Check**, **Fees**, and **Settle**, or let the configured scheduler process the confirmed payment. No automatic transfer is initiated by the diagnostic itself.

Payment-address key recovery is available only in **/admin → Recovery key**, authorized with the server's `ADMIN_TOKEN`. Merchant sessions, merchant API keys and public checkout links cannot export payment keys; the former merchant recovery endpoint has been removed. The admin token stays in browser memory and is cleared on lock; it is never stored in browser storage or a URL. The server verifies that the decrypted key reproduces the saved payment address before returning it. Bitcoin/BCH exports use mainnet WIF (Bitcoin addresses use native SegWit/P2WPKH); EVM/Tron use hex private keys; Solana uses the base58-encoded 64-byte secret key. No seed phrase is stored or fabricated. Bitcoin Core payment keys are held by the configured node, not in Fatropay's database, and cannot be exported through this view.

Recovery responses prohibit caching. Keys are never added to normal payment responses, logs or URLs; the dialog clears them on close, after 60 seconds, or when the browser tab is hidden. Viewing a key does not pause the worker. Anyone with the key can spend that address's funds; coordinate manual recovery with automatic settlement and reconcile any manual transfer before resuming automated processing. Preserve the existing `MASTER_KEY` and encrypted payment records. These additions require no database migration.

## User-authorized withdrawals

The dashboard **Withdraw** section sends supported coins and tokens from the signed-in user's assigned wallet to an external address on the same network. It supports the four EVM networks, BTC (Core or Alchemy), BCH, native SOL and classic SPL tokens, and TRX/TRC-20. An available mainnet RPC and confirmed funds are required. The recipient receives the requested amount; native network fees and any Solana associated-account rent are charged separately. No additional Fatropay withdrawal fee is added. Keep native gas coins in token wallets.

**Upgrade existing Supabase deployments before deploying this code:** run `supabase/migrations/202611060001_withdrawals.sql` in the Supabase SQL editor, or use `npm run db:migrate` with the backend `DATABASE_URL`. This additive migration preserves existing accounts, keys and payments and advances the schema to version 2. Fresh installations run both migrations in order. The runtime refuses an older schema so pending withdrawals cannot be ignored by an incompatible worker.

1. Select the token/network and external recipient address. Enter an exact amount and choose **Review withdrawal**, or choose **Send all** to calculate the maximum confirmed spendable amount. Native coins reserve the estimated maximum network fee; tokens use the full confirmed token balance and require separate native gas/rent. UTXO wallets exclude reserved, immature and unconfirmed outputs. A small native balance can remain when actual gas usage is below the reserved maximum. Send all fills an exact amount for review and never submits a transfer by itself. The server validates the destination, confirmed balance and native fee balance; the two-minute quote binds the amount, source, destination, asset configuration and maximum fee/rent budget. A quote reserves no funds and signs no transaction.
2. Set up a six-digit PIN under **Security → Transaction PIN** before making a transfer. Review the recipient address, amount, network and fees, then choose **Authorize withdrawal** and enter your PIN in the secure prompt. Withdrawals require a dashboard session and CSRF protection. Merchant API keys cannot authorize spending. Optional 2FA protects sign-in.
3. The server rechecks the balance and quote. If fees increased or the quote expired, review a fresh estimate. It signs and commits the raw transaction, hash, authorization identity and any UTXO reservations **before** attempting a broadcast. Quote IDs are single-use idempotency identifiers: retries return the same withdrawal and reuse its original signed transaction, including after a restart or an uncertain RPC response.
4. Follow the history and explorer link. The existing settlement scheduler now checks pending withdrawals before processing sweeps; no additional cron job is required. **Check status** also checks and, when safe, retries the same saved transaction. `confirmed` requires the configured network confirmation depth/finality. A reverted transaction may still incur network fees.

### Scheduled outgoing transfers

Open **More → Scheduled transfers** and enter the recipient’s wallet address, asset, amount, first payment time, and cadence. Review the sender wallet and network fee cap, then authorize with your transaction PIN. The AI uses the same secure PIN prompt. Schedules can run once, daily, weekly, every two weeks, monthly, or on the last day of each month in the selected time zone. To stop future runs, select **Cancel** from the schedule list and confirm with your PIN.

The existing settlement worker processes due schedules before scanning payment deposits. Each occurrence reuses the signed withdrawal ledger and has a stable execution identifier. Confirmed balance, asset configuration, destination, and the fee cap are checked during preparation. Funding is not reserved in advance. Failed preparation is recorded in the schedule’s history and skipped. A run more than 24 hours past due is marked missed, and recurring schedules advance to the next future occurrence. Already submitted transactions appear in withdrawal history.

The AI chat can prepare drafts for review, look up upcoming transfers and payments, and report confirmed balances per asset and network. The assistant never authorizes a schedule. Apply the chat history and transfer schedule migrations with `npm run db:migrate` before deploying with PostgreSQL. The existing Supabase settlement cron covers scheduled execution. The webhook worker sends branded Resend alerts for schedule creation, due runs, confirmation, cancellation, and failures such as insufficient funds.

Only one unresolved withdrawal is allowed per merchant/network, including across different tokens that share its gas wallet. Outstanding account-funded settlement transactions must reach finality before a withdrawal can be quoted or authorized. Database leases serialize withdrawal submission with settlement; automatic settlement pauses on that account/network until the withdrawal resolves. Bitcoin input reservations prevent reuse of signed outpoints. Signed transactions that expire without a verifiable result or have inconsistent receipts become `review`: the account stays locked for outgoing transfers until an operator reconciles the chain. Do not delete these records or reservations to force a retry; an old signed transaction may still be spendable. Submitted transfers cannot be cancelled or automatically replaced.

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/v1/withdrawals/quote` | Session + CSRF; `{asset_id, amount, destination}` or `{asset_id, destination, send_all: true}` |
| POST | `/api/v1/withdrawals` | Session + CSRF + password; `{quote_id, password}` |
| GET | `/api/v1/withdrawals` | Latest 50 transfers belonging to the signed-in merchant |
| POST | `/api/v1/withdrawals/:id/refresh` | Session + CSRF; verify/retry a previously authorized transfer |

Raw signed transactions, private keys, encrypted keys, password hashes and internal metadata are excluded from these responses. Withdrawal tables remain in the private Supabase schema with RLS enabled. Token withdrawals assume the registered standard token behavior; fee-on-transfer/rebasing tokens, memo/tag destinations, Solana off-curve recipients and Token-2022 are outside this flow. Bitcoin Cash recipients must use mainnet CashAddr. Live mainnet withdrawals have not been executed as part of the test suite.

## Authentication, operation and verification

Passwords use salted scrypt (N=32768, r=8, p=3). Sessions rotate at login, expire after eight hours and revoke at logout. Session mutations require CSRF tokens. Authentication mutations require JSON, `X-Fatropay-Client: dashboard` and reject cross-site browser requests. Limits are 15 authentication attempts per peer IP per 15 minutes and 120 API requests per minute. Email verification and password reset use Resend. Authenticator-based 2FA is optional for sign-in and required for new scheduled transfers. Configure reverse-proxy trust deliberately; the limiter uses the direct peer IP by default.

Supabase deployments use database leases to serialize each merchant/network settlement across instances. Local SQLite deployments should run one server process and take consistent backups including WAL state. Preserve the separate Bitcoin Core wallet backup when using that backend. No treasury collector, managed key service or automated chain-recovery workflow is implemented. Switching networks does not provide those facilities.

```sh
npm test
node test/mainnet.test.js
node test/multichain.test.js
node test/new-chains.test.js
node test/webhooks.test.js
node test/database.test.js
node test/postgres-sql.test.js
node test/chain-sdks.test.js
node test/withdrawals.test.js
node test/withdrawal-signing.test.js
```

Tests use temporary/in-memory databases and mocked RPCs. They cover mainnet account migration, testnet refusal, network-aware token IDs/idempotency, Ethereum USDT's empty return data, USDT settlement on all four EVM networks, decimal precision, account/key isolation, gas funding, durable retries, Bitcoin input/output verification, fees/dust, receipts and authentication. Live mainnet transactions and a visual browser preview have not been verified in this environment.

### Bank integrations

`GET /api/v1/quotes` is authenticated with the merchant API key and returns `merchant_id`, `fee_bps`, and `data` containing registry entries with `enabled`, `price_usd`, and `price_updated_at`. Missing/stale prices are null. Disabled networks stay identified as disabled. This avoids onchain balance queries when quoting a checkout. Payment responses include a public `settlement` summary with `payment_id`, `status`, transaction hash, exact settled units and receiving destination; signed transactions and private keys are excluded. Only a confirmed settlement represents delivery to the merchant.

New-chain integration tests use mocked drivers/RPCs. `chain-sdks.test.js` performs real SDK wire-format/signature checks after dependencies are installed; it skips those checks when packages are unavailable. Live chain transfers remain unverified. The PostgreSQL tests run the schema, transactional triggers and a replay of application SQL against a disposable local PostgreSQL engine when its binaries are installed; no live Supabase credentials are required for those checks.

### AI checkout builder

Signed-in merchants open the full-screen **Build with AI** chat from the wallet. Describe the checkout, review its editable draft, and approve the final configuration. The builder supports either a fixed USD price or a list of up to 12 individually priced products. For example, ask it to make a checkout for a $25 workshop and a $60 private lesson. Edit any missing prices before publishing. Buyers choose one product, then explicitly select a token and network from the available quotes. Publishing requires at least two different token symbols. Temporary loss of a market quote can reduce the available options. The backend reads prices from the published catalog and includes the selected product in the payment reference. The builder also supports an allowed token list, theme and accent, checkout copy, an optional payment reference, and a confirmation message. It uses the same invoice and settlement logic as hosted checkout.

Describe the design as well as the products, such as “Match my site, use warm colors and serif headings, and put the products in a grid.” Add an optional website screenshot to give the AI a visual reference. The chat gives you an **Open preview** link to review the draft in a separate tab. Ask the AI to revise the preview before publishing. Screenshot-based drafts use the resulting design for both a hosted link and an embed.

Asking the AI to match your website’s styles when embedded lets the install script pick up visible background and text colors, an accent, and a matching font category from the verified page. Explicit design choices take precedence. For exact colors, define `--fatropay-surface`, `--fatropay-text`, and `--fatropay-accent` on the page or checkout container. A hosted link uses the saved design.

Say **use a hosted link** in the chat to publish a shareable page without verifying a website. To embed on your own site, tell the AI the framework and HTTPS origin, connect the website, and add the DNS TXT record shown in the chat. After verification, publish and add the generated script to the storefront page's head. On a blank page the script inserts the checkout into the body. Add `<div data-fatropay-checkout></div>` to place it in a specific spot. The script contains a public site ID. Merchant API keys stay on the backend.

One connected storefront is supported per merchant. Publishing updates the installed checkout. Changing the origin rotates the site ID and unpublishes the previous checkout. Unpublishing prevents new checkouts from the embed. Existing invoices retain their original amounts and deadlines.

Run `npm run db:migrate` before deploying the builder against PostgreSQL. Set the server-side `OPENAI_API_KEY` to enable AI chat. `CHECKOUT_AI_MODEL` optionally selects a model that supports structured outputs. The draft provider receives the merchant's prompt, recent chat messages, current draft, available asset names and IDs, and any screenshot attached to the message.

[Checkout script installation guide](public/developers/checkout/install.html) includes a downloadable HTML starter and examples for JavaScript, PHP, Laravel, Next.js, React, Vue, Nuxt, Django, Flask, Express, and WordPress.

### Custom merchant checkout

See the [Custom Checkout API guide](public/developers/checkout/index.html) for the complete implementation and webhook flow. When deployed, merchants can open `/developers/checkout` from the homepage. Create fixed-token payments or USD checkout sessions on your server and use their `checkout_api` URLs in your own browser interface. For direct browser-based USD token selection, set `checkout_origin` to the storefront's origin at session creation.

### USD checkout sessions

Merchant backends can POST `/api/v1/checkout-sessions` with their Bearer API key, a stable `Idempotency-Key`, and `{ "usd_cents": 6000, "reference": "your-order-reference", "allowed_asset_ids": ["bsc:BNB", "bsc:USDT"] }`. The response includes a public `/checkout/<random-token>` link. Redirect the customer there without exposing the merchant API key. Each session's USD amount, reference and token allowlist are immutable on retries.

The hosted page offers currently enabled allowed tokens with fresh prices, calculates the exact token amount from the USD total, and requires review if the rate changes before continuing. Token selection locks the quote and creates a single idempotent payment, then redirects to its `/pay/<random-token>` checkout. The public selector uses `/api/usd-checkout/<token>` and POST `/api/usd-checkout/<token>/select`; it cannot change the USD amount, merchant, reference or receiving destination. A locked selection can be resumed if payment preparation fails. Unselected expired sessions cannot create payments.

Merchant backends can GET `/api/v1/checkout-sessions/<id>` to retrieve the selected quote and payment. Sessions are scoped to the authenticating merchant. Standard payment/settlement webhooks continue using the original merchant reference. A successful customer payment remains distinct from confirmed merchant settlement; apply your existing fulfillment policy. Session data is additive in `usd_checkout_sessions`; back it up alongside payment records. Restart Fatropay to register the new routes.


Dashboard payment creation takes a USD amount ($1–$1,000,000, up to two decimal places) and reference. It creates a shareable `/checkout/` link using the existing USD checkout session API. New USD quotes use two decimal places for supported stablecoins and price-based precision for other assets, rounding up within the quote tolerance. Existing checkout sessions retain their original pricing precision. The customer chooses an available token/network at a current quoted price; the token payment keeps the session's original expiry instead of restarting its timer. The checkout shows the countdown and reference without a platform-fee surcharge or fee line. The platform fee is deducted from confirmed received tokens during sweep. New mainnet checkouts use a minimum platform fee of $0.02 by default, expressed as a higher percentage on orders below $4 at the default 0.5% base rate. Configure the minimum in whole US cents with `PLATFORM_MIN_FEE_USD_CENTS`. The rate is saved at creation and shown to the merchant. Direct token payments use a fresh USD quote when available and retain the base rate if unavailable. Compact token amounts use K/M/B/T or scientific notation for tiny values, with `≈` for approximations. Exact amounts remain available in payment details; copying amounts and QR codes always uses the full exact value.

The wallet dashboard initially shows four assets. **More** expands the full list and **Show less** restores the four-asset view; the expansion state survives balance refreshes. Known balances come first, funded assets before empty ones, then USD holding value descending and unit price descending. Unknown balances appear last. The interface uses a local, shared outline SVG icon set, including payment status icons, with no emoji icons or remote icon dependency.


At `/admin`, unlock using `ADMIN_TOKEN` and search by exact payment ID, deposit address, reference or merchant ID. **Check received funds** reports any balance without requiring the requested amount to be matched: unpaid, underpaid, exact or overpaid, plus confirmed received amount, difference, current address balance and payment start/expiry. After a sweep, it uses saved receipt amounts rather than mistaking the remaining fee balance for the customer's payment. Underpayments do not become paid or trigger a sweep merely because an admin checks them. These are observed balance checks, not a historical transaction index: timing is marked unverified if a deposit was first checked after expiry and no within-window funding observation exists. No transaction timestamp is fabricated. Recovery remains unavailable for Bitcoin Core keys that are not stored in Fatropay. No schema migration is needed.


The `/admin` wallet holds collected platform fees in dedicated receiving wallets on each supported network. Receive shows those addresses, and Withdraw uses the existing reviewed withdrawal flow. Reconcile → Scan all addresses checks every generated payment address in bounded pages, including expired, underpaid and overpaid requests. Scan and sweep sends confirmed merchant proceeds to the merchant’s assigned wallet, then collects the recorded platform fee into the admin wallet after merchant-transfer finality. For native coins, transfer network fees reduce the proceeds and collected fee. A second collection transaction may make tiny fees uneconomical. Token collections require native gas at their source address. The scan reports blocked fee/gas/dust/rent stages with the source address. Add the required native gas there and rerun reconciliation. Pending transactions resume through the existing settlement scheduler. Reconciliation stores durable quote pointers and progress in private `app_meta` rows and signed transfers in the existing withdrawal ledger, so no schema migration is required. Admin-managed underpayments retain their payment status and generate no fully-paid webhook. Historical standard sweeps use saved receipt amounts to collect the retained fee. Rerunning a completed reconciliation checks later confirmed funds at the address as another round, including any native gas-estimate remainder. No live transfer is submitted until an admin selects a sweep or confirms a withdrawal.


### Admin reconciliation gas funding

Admin reconciliation on BNB Smart Chain, Ethereum, Polygon and Avalanche now automatically funds a payment address when it needs native gas. It draws the shortfall from the **merchant's assigned wallet on that same network**, bounded by the existing network top-up limit. That wallet must hold enough BNB/ETH/POL/AVAX for the top-up and the funding transaction fee. A missing merchant gas balance shows the wallet address to fund.

The panel shows `pending_gas_merchant` or `pending_gas_fee`, with the saved funding transaction and confirmation status. The existing settlement scheduler resumes it automatically; retrying the same reconciliation also resumes it. Gas top-ups use persisted withdrawal quotes/transactions, account nonce locks and the existing confirmation rules. Expired unsigned quotes can be replaced; signed or uncertain submissions always reuse the same transaction. A reverted or unverifiable funding transaction requires review, rather than another automatic debit. At most one signed gas funding is allowed per reconciliation leg and round.

Received amounts and platform fees exclude sponsored gas. Unused native gas is recorded from confirmed receipt gas usage and carried forward, so rerunning a completed reconciliation does not charge another customer fee or repeatedly sponsor its own gas residue. Native proceeds normally pay their own network fee; very small native payments can receive bounded gas sponsorship. A drained payment's missing principal is never replaced by gas funding. Underpayments keep their original payment status and do not emit fully-paid webhooks merely because admin recovery completed.

This change applies to EVM reconciliation. Other networks keep their existing settlement/funding requirements. No database migration is needed: progress uses private `app_meta` records and the existing withdrawal tables. No live wallet is funded until an administrator authorizes reconciliation through the existing sweep controls (or its already-authorized scheduler retry runs).


### Itemized invoices

Open **More → Invoices** to enter sender and customer billing details, USD line items, an optional due date and reference, a discount, tax, and notes. Fatropay calculates subtotal, discount, tax on the discounted subtotal, and total in USD cents. Publishing assigns the next invoice number and creates a shareable invoice link. The customer can open that link without an account and start token checkout for the exact issued total. Treat the link as private when the invoice includes billing details.

The AI assistant can draft an invoice, ask for missing billing fields, and revise its colors, font, and layout. Use the preview to review those changes and publish from the invoice form. Apply the invoice migration with `npm run db:migrate` before deployment.
