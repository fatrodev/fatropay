# Stellar Testnet checkout

Fatropay's existing checkout and Fiber payment method predate the Stellar integration. The new work adds Stellar payment links, a Stellar QR and text memo, Horizon confirmation, and a signed merchant webhook.

Set `STELLAR_TESTNET_ADDRESS` to your funded public Stellar Testnet account. The default currency is XLM. To use Circle testnet USDC, establish its trustline on the receiving account and set `STELLAR_TESTNET_CURRENCY=USDC`. Apply `npm run db:migrate` when using PostgreSQL. SQLite creates the table when Stellar is enabled.

From the merchant dashboard, choose **Create payment → Stellar Testnet**, enter the order reference and exact amount, and open the resulting link. Pay on Stellar Testnet with the destination, exact amount, and text memo on the page. Fatropay verifies the successful payment operation, asset and issuer, memo, and invoice time window through Stellar Testnet Horizon. Inspect the corresponding `payment.confirmed` event in the webhook log. The event carries `livemode: false` and the Stellar transaction hash.

Authenticated merchants can also use `POST /api/v1/stellar-checkout` with an `Idempotency-Key` header and JSON containing `amount` and `reference`. Retries with the same key and terms return the existing link. `GET /api/v1/stellar-checkout` lists the merchant's Stellar payment requests. A configured webhook runner checks recent outstanding invoices even when no buyer has checkout open.

The configured account is a shared receiver for test payments. Production merchant balances, refunds, payouts, and settlement are outside this testnet integration.

## December 16, 2026 test evidence

A live 2 XLM payment with an unrelated memo left the checkout open. A second payment with the checkout memo produced one signed testnet `payment.confirmed` event after Horizon reported the transfer. Repeated checkout queries and webhook worker runs preserved one event. The webhook test used a local capture callback. USDC issuer validation was verified with a simulated Horizon response.

- [Confirmed Stellar Testnet payment](https://stellar.expert/explorer/testnet/tx/e900c07dfb8dc2a176dba7df0b8160c275336ac3cc00622341af2597d5838dfa)
- [Stellar Testnet transfer with the unrelated memo](https://stellar.expert/explorer/testnet/tx/81c4fcf9ac6e38aef880f54cac5e4cac3fc299a2d5ccb6ad46779ec59f94f7a2)
- Webhook event `evt_5444bf7e-7247-4e6a-93d5-16e8b193c1de`
