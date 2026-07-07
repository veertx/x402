<!--
  GITBOOK DRAFT - NOT part of the veertx/x402 repo.
  Paste this into the gitbook web editor as the "x402 / payments for AI agents"
  section. Restructured for gitbook's page/hint style (headings, hint blocks,
  tables). Same material as the repo README, framed for a docs reader rather
  than a repo visitor. Reconcile the "known limitation" wording with any locked
  verbatim privacy-disclosure text before publishing.
-->

# payments for AI agents (x402)

VeerTx lets an AI agent pay a service per request, privately, on Solana. The
agent and the service never see each other's wallet, and every request is
bounded by a max spend and an expiry. It builds on [x402](https://x402.org), the
open standard that lets a service ask for payment before it answers.

{% hint style="info" %}
**Status: final testing.** The money path is built and being validated ahead of
general mainnet availability. Endpoints and amounts may change until this notice
is removed.
{% endhint %}

## how it works

VeerTx runs a relayer that sits between the agent and the service.

1. **Prefund a tab (once).** The agent funds a tab. Those funds are washed a
   single time through a zk pool (Privacy Cash) into a fresh, unlinkable
   settlement wallet.
2. **Sign a voucher (per request).** The agent signs a short off-chain voucher
   with a max spend and an expiry. No chain round-trip.
3. **Authorize.** The relayer verifies the voucher and reserves the amount
   against the tab before the service responds. A valid signature alone is never
   enough - the funds must be there.
4. **Capture.** The service collects the reserved amount with its own signature.
5. **Settle.** Captured amounts are paid out later as ordinary transfers from the
   unlinkable settlement wallet - batched and timing-randomized.

The private step happens once per tab. The per-request path stays fast.

## the agent flow

Agents pay `GET /relay/paid` using the standard 402 challenge.

### 1. the challenge

An unpaid request returns `402` with what to sign:

```json
{
  "scheme": "veertx-sol-voucher",
  "payTo": "<base58 solana pubkey>",
  "amount_lamports": 1000000,
  "note": "sign a SolVoucher and resend it base64 in the x-payment header"
}
```

### 2. the voucher

| field    | type   | rule                                                        |
|----------|--------|-------------------------------------------------------------|
| payer    | string | base58 pubkey; must equal the signer                        |
| payTo    | string | base58 pubkey; must equal `payTo` from the challenge        |
| lamports | number | positive integer; must equal `amount_lamports`             |
| nonce    | string | `[A-Za-z0-9_-]{1,128}`; single-use per payer                 |
| expiry   | number | unix timestamp in seconds                                   |

The agent signs a fixed, pipe-delimited message (no JSON) with the payer's
ed25519 key, then base58-encodes the signature:

```
veertx-x402-voucher|payer:<payer>|payTo:<payTo>|lamports:<lamports>|nonce:<nonce>|expiry:<expiry>
```

### 3. resend with the header

Base64-encode `{ voucher, signature }` into the `x-payment` header and repeat the
request. On success:

```json
{ "data": "<the resource>", "nonce": "<nonce>", "hold_expiry": 1750000000 }
```

## the capture contract

A service collects a reserved hold with `POST /relay/capture`.

{% hint style="warning" %}
Capture is authenticated by the recipient's own `payTo` key - only the payee can
capture. There is no shared secret to distribute or leak.
{% endhint %}

Request body:

```json
{
  "tab_id": "<safe token>",
  "nonce": "<voucher nonce>",
  "expiry_ts": 1750000000,
  "capture_auth": "<base58 ed25519 signature>"
}
```

`capture_auth` is an ed25519 signature by the `payTo` key over this exact
message:

```
x402-capture-v2:<tab_id>|<nonce>|<lamports>|<recipient>|<expiry_ts>
```

`lamports` and `recipient` are not sent in the body - the server reads them from
the stored hold and recomputes the message. The service signs over the amount it
was paid and its own `payTo`, so a tampered amount or recipient fails closed.
`expiry_ts` keeps the signature short-lived; sign it fresh per capture.

Success returns the guaranteed payout and the fee, for transparency:

```json
{
  "ok": true,
  "nonce": "<nonce>",
  "recipient": "<base58 payTo>",
  "net_expected_payout": 1000000,
  "fee_lamports": 10000
}
```

Capture is idempotent - a retried capture on an already-collected hold still
returns `ok: true`.

## pricing

{% hint style="info" %}
The service receives the request amount **in full**. The VeerTx fee is charged on
top of the agent's tab, not taken from the payout.
{% endhint %}

- Fee = **1% of the amount, with a 5000-lamport floor**.
- Charged at capture.
- Returned as `fee_lamports` on the capture response.

The floor stops sub-floor micro-requests from draining the settlement wallet
below what a transfer costs.

## error handling

Errors are stable, machine-readable codes.

| status | codes | what to do |
|--------|-------|------------|
| 402 | challenge, `INVALID_PAYMENT_HEADER`, `AMOUNT_MISMATCH` | sign/fix the voucher and resend |
| 429 | `RATE_LIMITED` | too many open holds - back off and retry (`Retry-After`) |
| 503 | `DB_BUSY` | transient lock, not an invalid voucher - retry after `Retry-After` |
| 409 | `NONCE_IN_USE`, `NONCE_SETTLED`, `TAB_NOT_OPEN`, `INSUFFICIENT_BALANCE`, `HOLD_LAPSED`, `HOLD_EXPIRED` | state conflict - use a fresh nonce and re-authorize |
| 401 | `BAD_SIGNATURE`, `BAD_CAPTURE_AUTH`, `CAPTURE_AUTH_EXPIRED` | the signature is wrong or stale |
| 404 | `TAB_NOT_FOUND`, `HOLD_NOT_FOUND` | no tab / no hold |
| 400 | `VOUCHER_EXPIRED`, `INVALID_JSON`, `INVALID_*` | fix the request |

Rule of thumb: **429 and 503** are transient - honor `Retry-After` and retry.
**409** is a state conflict - mint a fresh nonce, don't replay. **401 / 402 /
400** mean fix the request before retrying.

## privacy model

What it protects:

- The agent and the service do not learn each other's wallet.
- Settlements come from an unlinkable wallet, not the agent's prefund, breaking
  the on-chain link between payer and payee.
- Each request is bounded by its voucher amount and expiry.

{% hint style="warning" %}
**Known limitations - stated plainly.**

- **Custodial in substance.** Between the wash and the payout, the relayer holds
  and moves the funds. This is a real trust and solvency responsibility, not a
  trustless design.
- **Timing and anonymity set.** At low volume, settlement timing can still hint
  at links. Timing privacy strengthens as more agents' payouts mix together.
- **Amount fingerprinting / session clustering.** Because settlement pays the
  exact amount, a payout can line up with a deposit, and payments within one
  session can be correlated by amount and timing. This is a known limitation of
  the current design, disclosed here and on the roadmap - not yet mitigated. If
  unlinkability of individual payments matters for your use case, account for it.
{% endhint %}

Funds are washed **once per tab** (at prefund), not per payment.

## links

- [agents.veertx.com](https://agents.veertx.com)
- [github.com/veertx/x402](https://github.com/veertx/x402) - integration guide and example
- [x.com/VeerTx](https://x.com/VeerTx)
