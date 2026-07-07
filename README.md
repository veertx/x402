# veertx x402

private payments for AI agents on Solana, built on [x402](https://x402.org).

an agent pays a service per request. the agent and the service never see each
other's wallet, and every request is bounded by a max spend and an expiry. this
repo is the integration guide: the wire contract an agent or a service codes
against. the relayer itself is operated by veertx.

- site: [agents.veertx.com](https://agents.veertx.com)
- docs: [veertx.gitbook.io/veertx-docs](https://veertx.gitbook.io/veertx-docs)

status: **final testing.** the money path is built and being validated ahead of
general mainnet availability. treat endpoints and amounts as subject to change
until this line says otherwise.

---

## how it works

1. the agent prefunds a tab once. those funds are washed a single time through a
   zk pool (Privacy Cash) into a fresh, unlinkable settlement wallet.
2. per request the agent signs a short off-chain voucher (ed25519) carrying a max
   spend and an expiry. no chain round-trip, no live signing key on a public
   balance.
3. the relayer authorizes the voucher and reserves the amount against the tab
   before the service responds. a valid signature is never enough on its own -
   the funds must also be there.
4. the service captures the reserved amount with its own signature.
5. captured amounts settle later as ordinary transfers from the unlinkable
   settlement wallet. batched and timing-randomized, not traceable back to the
   agent's prefund.

the slow, private part (step 1) happens once per tab. the per-request path
(steps 2-4) stays fast.

---

## the agent flow

one endpoint, `GET /relay/paid`, using the standard 402 challenge.

### 1. unpaid request returns 402

```
GET /relay/paid
```

```json
{
  "scheme": "veertx-sol-voucher",
  "payTo": "<base58 solana pubkey>",
  "amount_lamports": 1000000,
  "note": "sign a SolVoucher and resend it base64 in the x-payment header"
}
```

### 2. build and sign a voucher

a `SolVoucher` is:

| field    | type   | rule                                                        |
|----------|--------|-------------------------------------------------------------|
| payer    | string | base58 solana pubkey; must equal the signer                 |
| payTo    | string | base58 pubkey; must equal `payTo` from the 402              |
| lamports | number | positive integer; must equal `amount_lamports` from the 402 |
| nonce    | string | `[A-Za-z0-9_-]{1,128}`; single-use per payer                 |
| expiry   | number | unix timestamp in seconds                                   |

the signed message is a fixed, pipe-delimited utf-8 string - no json, so signer
and verifier produce byte-identical input:

```
veertx-x402-voucher|payer:<payer>|payTo:<payTo>|lamports:<lamports>|nonce:<nonce>|expiry:<expiry>
```

sign those exact bytes with the payer's ed25519 key (detached signature),
base58-encode the signature.

### 3. resend with the payment header

base64-encode `{ voucher, signature }` and send it in the `x-payment` header:

```
GET /relay/paid
x-payment: base64({ "voucher": <SolVoucher>, "signature": "<base58 sig>" })
```

on success:

```json
{
  "data": "<the resource>",
  "nonce": "<your voucher nonce>",
  "hold_expiry": 1750000000
}
```

`hold_expiry` is when the reservation lapses if the service never captures it.

---

## the capture contract

the service captures a reserved hold with `POST /relay/capture`. this is
merchant-authenticated: only the holder of the `payTo` key can capture, so no
one else can pin or grief a hold. there is no shared secret.

### request body

```json
{
  "tab_id": "<safe token>",
  "nonce": "<the voucher nonce>",
  "expiry_ts": 1750000000,
  "capture_auth": "<base58 ed25519 signature>"
}
```

| field        | type   | rule                                                  |
|--------------|--------|-------------------------------------------------------|
| tab_id       | string | `[A-Za-z0-9_-]{1,128}`                                 |
| nonce        | string | `[A-Za-z0-9_-]{1,128}`                                 |
| expiry_ts    | number | positive unix seconds; rejected once `now > expiry_ts` |
| capture_auth | string | base58, a 64-byte ed25519 signature                   |

### the signature

`capture_auth` is an ed25519 signature by the recipient's own `payTo` key over
this exact pipe-delimited message:

```
x402-capture-v2:<tab_id>|<nonce>|<lamports>|<recipient>|<expiry_ts>
```

note that `lamports` and `recipient` are **not** in the request body. the server
reads them from the stored hold and recomputes the message. you sign over the
amount you were paid and your own `payTo`. a request that tampers with either is
signed over different bytes than the server verifies, and fails closed.

`expiry_ts` binds the signature to a short window. sign it fresh per capture; the
server rejects a stale one.

### response

```json
{
  "ok": true,
  "nonce": "<the voucher nonce>",
  "recipient": "<base58 payTo>",
  "net_expected_payout": 1000000,
  "fee_lamports": 10000
}
```

capture is idempotent: a hold already captured or settling returns `ok: true`, so
a retried or duplicated capture never surfaces a failure.

---

## pricing

the fee model is net. the service receives the request amount in full - the
veertx fee is charged on top of the agent's tab, not skimmed from the payout. so
`net_expected_payout` always equals the amount the voucher was for.

- fee = 1% of the amount, with a 5000-lamport floor
- charged at capture
- `fee_lamports` is returned on the capture response for transparency

the floor exists so sub-floor micro-requests can't drain the settlement wallet
below what a settlement transfer costs.

---

## error semantics

errors are stable, machine-readable codes. never a stack trace, never raw sql.

| status | code                  | meaning / what to do                                          |
|--------|-----------------------|---------------------------------------------------------------|
| 402    | (challenge)           | no `x-payment` yet - sign a voucher and resend                |
| 402    | INVALID_PAYMENT_HEADER | the `x-payment` header was malformed                          |
| 402    | AMOUNT_MISMATCH       | voucher `lamports` != the advertised price (see `expected_lamports`) |
| 429    | RATE_LIMITED          | too many open holds on the tab - back off and retry (see `Retry-After` / `retry_after_seconds`) |
| 503    | DB_BUSY               | transient lock, not an invalid voucher - retry after `Retry-After` |
| 409    | NONCE_IN_USE          | that nonce is already an open hold - use a fresh nonce        |
| 409    | NONCE_SETTLED         | that nonce was already settled - it cannot be replayed        |
| 409    | TAB_NOT_OPEN          | the tab is not in an open state                               |
| 409    | INSUFFICIENT_BALANCE  | the tab's available balance can't cover amount + fee          |
| 409    | HOLD_LAPSED / HOLD_EXPIRED | the reservation is gone - re-authorize                   |
| 401    | BAD_SIGNATURE         | the voucher signature did not verify against `payer`          |
| 401    | BAD_CAPTURE_AUTH      | the capture signature did not verify against `payTo`          |
| 401    | CAPTURE_AUTH_EXPIRED  | `now > expiry_ts` - sign a fresh capture message              |
| 404    | TAB_NOT_FOUND / HOLD_NOT_FOUND | no tab for that payer / no hold for that nonce      |
| 400    | VOUCHER_EXPIRED       | the voucher's `expiry` has passed                             |
| 400    | INVALID_JSON / INVALID_* | malformed body or field                                   |
| 500    | INTERNAL              | opaque server error                                          |

retry rules of thumb:

- **429 and 503** are transient. honor `Retry-After` (seconds) and retry the same
  request with exponential backoff.
- **409** is a state conflict. do not blindly retry the same bytes - a settled or
  in-use nonce means mint a fresh nonce and re-authorize.
- **401 / 402 / 400** mean the request itself is wrong. fix it before retrying.

---

## privacy model

what it protects:

- the agent and the service do not learn each other's wallet.
- settlements come from an unlinkable wallet, not from the agent's prefund, so
  the on-chain link between who paid and who was paid is broken.
- each request is bounded - a voucher authorizes at most its `lamports`, and only
  until its `expiry`.

honest limits - stated plainly, not marketed away:

- **custodial in substance.** between the wash and the payout, the relayer holds
  and moves the funds. that is a real trust and solvency responsibility. it is
  not trustless.
- **timing and anonymity set.** at low volume, the timing of a settlement can
  still hint at a link. strong timing privacy needs many agents' payouts mixed
  together, and it grows stronger as usage grows.
- **amount fingerprinting / session clustering.** because settlement pays the
  exact amount, a payout amount can line up with a deposit amount, and a series
  of payments within one session can be correlated by amount and timing. this is
  a known limitation of the current design. it is disclosed here, not hidden, and
  is on the roadmap - it is not yet mitigated. if unlinkability of individual
  payments matters for your use case, account for this.

funds are washed once per tab (at prefund), not once per payment - the zk pool is
used a single time and the per-request path never touches it.

---

## links

- [agents.veertx.com](https://agents.veertx.com) - overview
- [veertx.gitbook.io/veertx-docs](https://veertx.gitbook.io/veertx-docs) - full docs
- [x.com/VeerTx](https://x.com/VeerTx)

see [`examples/agent.ts`](examples/agent.ts) for a minimal agent that pays a
`/relay/paid` endpoint end to end.

## license

MIT - see [LICENSE](LICENSE).
