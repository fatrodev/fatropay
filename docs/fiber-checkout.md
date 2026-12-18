# Pay with Fiber

Fatropay already provides merchant accounts, hosted crypto checkout, payment activity, and signed webhooks. This integration adds a dedicated **Fiber Testnet** payment method to the existing Create payment screen. Test checkout amounts are entered directly in CKB. The feature is opt-in and does not add a CKB wallet balance, a production settlement rail, or support for stablecoins.

## Run the demo

1. Start a [Fiber testnet node](https://www.fiber.world/docs/quick-start/run-a-node/rust) with the invoice RPC module enabled. Keep the RPC private. Configure a funded route from a sender to the receiving node for the payment demonstration.
2. Set `FIBER_RPC_URL=http://127.0.0.1:8227` in the standard Fatropay runtime. A remote node needs an HTTPS endpoint with a bearer-token gateway and `FIBER_RPC_TOKEN`. Leave the URL unset on instances where the feature should be hidden.
3. If using PostgreSQL, apply `npm run db:migrate` to the intended test database. Local SQLite creates the schema when Fiber is enabled.
4. Sign into Fatropay, configure a merchant webhook, and choose **Create payment → Fiber Testnet**. Enter an order reference and a positive amount in test CKB.
5. Open the customer link. Copy the invoice or scan its QR code and pay from a Fiber testnet sender.
6. Verify the checkout shows **Payment confirmed**. In the merchant webhooks log, compare the event's `data.payment.payment_hash` with the hash shown under the payment details. A scheduled webhook worker is required for delivery. The standalone Fatropay server runs this worker automatically. Hosted setups can use their configured `/api/cron/webhooks` runner.
7. Create an unpaid invoice and let it expire. Verify the checkout reports expiry and the webhook log contains no confirmation for that payment.

## API

Authenticated merchants can create a checkout with `POST /api/v1/fiber-checkout`. Send an `Idempotency-Key` header and JSON containing `amount` as a decimal CKB string and `reference` as a merchant order reference. The response contains the hosted `checkout_url`, encoded `invoice`, and Fiber `payment_hash`. Reusing the same key and terms returns the same checkout. `GET /api/v1/fiber-checkout` lists the merchant's Fiber checkouts.

Fatropay verifies the returned invoice network, amount, and payment hash before trusting node responses. Only the node's `Paid` state produces `payment.confirmed`. The order update and webhook signal are saved together. Test events use `livemode: false`. A webhook retry keeps the same event ID so merchants can deduplicate deliveries.

## Verification

Run `node --test test/fiber-checkout.test.js` for the automated integration test. It simulates Fiber RPC and verifies interrupted-response recovery, merchant isolation, amount mismatches, signed webhook delivery, duplicate checks, and expiry. A live demo requires an actual testnet sender, receiving node, and funded channel route. Preserve the payment hash and matching webhook event ID when recording it.

### Live test on December 14, 2026

Two Fiber v0.10.1 nodes exchanged **1 test CKB** over a funded Pudge testnet channel. The sender returned `Success`, Fatropay read `Paid` from the receiving node, and a local merchant webhook receiver accepted and verified one signed `payment.confirmed` event. Rechecking the settled link left the event count at one.

- Fiber payment hash: `0x556b34b130358d9b17dedaa9cf6f1f411a124512bf48878db2991c1ee74dd97e`
- [CKB testnet channel funding transaction](https://pudge.explorer.nervos.org/transaction/0x5bc91f3e0bfc2ba45e686e72e819dd091b5ccac82f4873d5fc92be2777b4112f)
- Fatropay webhook event: `evt_a3b41711-7521-4a33-b48a-682a82214077`

The payment hash identifies the off-chain transfer. The explorer link identifies the on-chain funding transaction for its channel. The demo used a localhost webhook receiver and the same Fatropay signing and delivery queue used for merchant webhooks.

## Fulfillment options

Under **Create payment → Fiber Testnet**, choose a payment type.

- **Usage credits** takes a credit quantity. In a verified `payment.confirmed` webhook, read `data.payment.fulfillment.quantity` and grant it to the order or account identified by the reference. Deduplicate by event or payment ID. The merchant application owns its own credit balance.
- **Paid download** accepts a file up to 256 KiB. Fatropay stores the file encrypted with AES-256-GCM, using the invoice preimage as the key. Pay with a Fiber wallet or node that exposes the payment preimage. Paste that preimage into the paid checkout to decrypt and download the file in the browser. Never enter a wallet recovery phrase or private key. Sharing a checkout link does not reveal the file.
- **Hold until fulfillment** prepares a hold invoice. When the checkout shows the payment is held, open the payment details in the merchant dashboard to settle it or cancel it. Sellers can also call `POST /api/v1/fiber-checkout/:id/resolve` with `{"action":"settle"}` or `{"action":"cancel"}`. Only successful settlement triggers the confirmation webhook. A hold can expire, so it suits short jobs.

Each purchase requires its own invoice. Apply migration `202612180001_fiber_fulfillment.sql` for PostgreSQL deployments. The fulfillment tests use simulated Fiber RPC. Verify the wallet exposes the payment preimage before recording the paid download demo.
