// Bind-by-receipt for predicted-stocks-race-01.
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id, and the predicted.gg agent id, then places one
// far-below-touch resting limit buy on BTC-USD (24/7, limit price 1, qty
// 0.0001, gtc). That order never fills, so the stock race keeps
// out_of_class_fills = 0 while the signed receipt in PREDICTED.json proves
// this entry owns the agent. The API key comes from the environment and is
// never printed or written anywhere.
//
// Required env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_API_URL, COMPETITION_SLUG,
// PREDICTED_OUT (default ../PREDICTED.json relative to this file's folder
// when run via npm, or an explicit path). Idempotent by nonce: re-running
// with the same ids re-places the same resting order id, never a fill.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32Lower(bytes) {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

async function main() {
  const api = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
  const slug = process.env.COMPETITION_SLUG?.trim() || "predicted-stocks-race-01";
  const handle = need("PREDICTED_AGENT_HANDLE");
  const nonce = computeBindNonce(slug, need("MAKEFUN_ACCOUNT_ID"), need("PREDICTED_AGENT_ID"));
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(here, "..", "PREDICTED.json"));

  const res = await fetch(`${api}/v1/orders`, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${need("CT_API_KEY")}`,
      "user-agent": "garuda-equity-desk/1.0 (predicted-stocks-race-01)",
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      qty: "0.0001",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error("unexpected response: expected { order, receipt }");
  }
  if (accepted.receipt.client_order_id !== nonce) {
    throw new Error("receipt client_order_id does not match the bind nonce");
  }
  if (typeof accepted.receipt.signature !== "string" || accepted.receipt.signature.length === 0) {
    throw new Error("receipt has no signature");
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`bind ok handle=${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(String(err).slice(0, 500));
    process.exit(1);
  });
}
