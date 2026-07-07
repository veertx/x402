/**
 * minimal veertx x402 agent.
 *
 * pays a `GET /relay/paid` endpoint end to end:
 *   1. hit the endpoint, get a 402 challenge
 *   2. build + ed25519-sign a SolVoucher over the exact message template
 *   3. resend with the x-payment header
 *   4. back off + retry on 429 / 503 (honoring Retry-After)
 *
 * deps (public):  @solana/web3.js  tweetnacl  bs58
 *   npm i @solana/web3.js tweetnacl bs58
 *
 * this is a shape reference, not a packaged sdk. the payer keypair here is
 * throwaway - a real agent loads a funded tab's payer key its own way.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";

const RELAY_URL = process.env.RELAY_URL ?? "https://relay.example.com/relay/paid";

// ---- types ----------------------------------------------------------------

type SolVoucher = {
  payer: string;   // base58 pubkey, must equal the signer
  payTo: string;   // base58 pubkey, from the 402
  lamports: number; // must equal amount_lamports from the 402
  nonce: string;   // [A-Za-z0-9_-]{1,128}, single-use
  expiry: number;  // unix seconds
};

type Challenge = {
  scheme: string;
  payTo: string;
  amount_lamports: number;
  note?: string;
};

// ---- voucher signing ------------------------------------------------------

// the EXACT bytes both sides agree on. pipe-delimited, no json.
function voucherMessage(v: SolVoucher): Uint8Array {
  return new TextEncoder().encode(
    `veertx-x402-voucher|payer:${v.payer}|payTo:${v.payTo}|` +
      `lamports:${v.lamports}|nonce:${v.nonce}|expiry:${v.expiry}`,
  );
}

function signVoucher(v: SolVoucher, payer: Keypair): string {
  if (v.payer !== payer.publicKey.toBase58()) {
    throw new Error("voucher.payer must equal the signer pubkey");
  }
  return bs58.encode(nacl.sign.detached(voucherMessage(v), payer.secretKey));
}

function buildPaymentHeader(v: SolVoucher, signature: string): string {
  return Buffer.from(JSON.stringify({ voucher: v, signature })).toString("base64");
}

// ---- backoff --------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// prefer the server's Retry-After (seconds); fall back to capped exponential.
function backoffMs(res: Response, attempt: number): number {
  const hdr = Number(res.headers.get("retry-after"));
  if (Number.isFinite(hdr) && hdr > 0) return hdr * 1000;
  return Math.min(1000 * 2 ** attempt, 8000);
}

// ---- the flow -------------------------------------------------------------

async function payOnce(payer: Keypair, maxRetries = 5): Promise<unknown> {
  // 1. unpaid request -> 402 challenge
  const first = await fetch(RELAY_URL);
  if (first.status !== 402) {
    throw new Error(`expected 402 challenge, got ${first.status}`);
  }
  const challenge = (await first.json()) as Challenge;

  // sanity-check what we're about to sign against
  new PublicKey(challenge.payTo);

  // 2. build + sign a voucher for exactly the advertised amount
  const voucher: SolVoucher = {
    payer: payer.publicKey.toBase58(),
    payTo: challenge.payTo,
    lamports: challenge.amount_lamports,
    nonce: crypto.randomUUID(),          // fresh per attempt-set; single-use
    expiry: Math.floor(Date.now() / 1000) + 600, // 10 minutes
  };
  const signature = signVoucher(voucher, payer);
  const header = buildPaymentHeader(voucher, signature);

  // 3 + 4. resend with x-payment, retry transient failures
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(RELAY_URL, { headers: { "x-payment": header } });

    if (res.ok) {
      return res.json(); // { data, nonce, hold_expiry }
    }

    // transient: back off and retry the SAME voucher
    if (res.status === 429 || res.status === 503) {
      const wait = backoffMs(res, attempt);
      console.warn(`transient ${res.status}, retrying in ${wait}ms`);
      await sleep(wait);
      continue;
    }

    // 409 on the nonce means it's spent/settled - mint a fresh one and restart
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`state conflict: ${(body as any).code ?? "conflict"} - re-authorize with a new nonce`);
    }

    // 401 / 402 / 400 - the request itself is wrong
    const body = await res.json().catch(() => ({}));
    throw new Error(`rejected ${res.status}: ${(body as any).code ?? "unknown"}`);
  }

  throw new Error("exhausted retries on transient errors");
}

// ---- run ------------------------------------------------------------------

async function main() {
  const payer = Keypair.generate(); // throwaway; a real agent uses its tab's payer
  const result = await payOnce(payer);
  console.log("paid:", result);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
