# examples

## agent.ts

a minimal agent that pays a `GET /relay/paid` endpoint: it takes the 402
challenge, builds and ed25519-signs a `SolVoucher` over the exact message
template, resends with the `x-payment` header, and backs off on 429 / 503.

```
npm i @solana/web3.js tweetnacl bs58
RELAY_URL=https://relay.example.com/relay/paid npx tsx examples/agent.ts
```

it uses a throwaway generated keypair, so against a real relay it will fail at
authorize with `TAB_NOT_FOUND` (no funded tab for that payer). that is expected -
the file is a wire-shape reference for the signing and retry logic, not a funded
end-to-end run.

see the top-level [README](../README.md) for the full contract, including the
`POST /relay/capture` message format a service signs to collect a hold.
