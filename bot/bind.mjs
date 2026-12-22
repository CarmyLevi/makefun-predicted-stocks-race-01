// Garuda Equity Desk — one-time bind of this repo to the predicted.gg agent.
//
// make.fun needs proof that the submitted repo controls the trading agent.
// The proof is a resting limit order whose client_order_id is a deterministic
// nonce derived from the competition slug, the make.fun account id, and the
// predicted.gg agent id. The order (buy 0.0001 BTC-USD at $1) can never fill,
// costs nothing, and the signed receipt returned by predicted.gg is saved as
// PREDICTED.json for the sandbox entrypoint to copy out.
//
// Importing this module is side-effect free; the bind only runs when the
// file is executed directly (node bot/bind.mjs). The API key is read from
// the environment and is never printed.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, lowercase, without padding.
export function base32Lower(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

// Deterministic bind nonce: "mf1:" plus the first 40 base32 chars of
// sha256 over the versioned slug/account/agent triple. Anyone can recompute
// it, but only the agent's key holder can place an order carrying it.
export function computeBindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required env ${name}`);
  return value;
}

async function bind() {
  const apiKey = requiredEnv("CT_API_KEY");
  const accountId = requiredEnv("MAKEFUN_ACCOUNT_ID");
  const agentId = requiredEnv("PREDICTED_AGENT_ID");
  const handle = requiredEnv("PREDICTED_AGENT_HANDLE");
  const slug = process.env.COMPETITION_SLUG || "predicted-stocks-race-01";
  const apiUrl = (process.env.PREDICTED_API_URL || "https://api.predicted.gg")
    .replace(/\/+$/, "");
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT || join(here, "..", "PREDICTED.json");

  const nonce = computeBindNonce(slug, accountId, agentId);
  const res = await fetch(`${apiUrl}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // predicted.gg rejects requests without a User-Agent.
      "User-Agent": "garuda-equity-desk/1.0 (make.fun predicted-stocks-race-01)",
    },
    body: JSON.stringify({
      client_order_id: nonce,
      asset_class: "crypto",
      type: "limit",
      time_in_force: "gtc",
      symbol: "BTC-USD",
      side: "buy",
      qty: 0.0001,
      limit_price: 1,
    }),
    signal: AbortSignal.timeout(60000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`bind order failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("bind order response was not JSON");
  }
  const order = data.order ?? data;
  const receipt = data.receipt;
  if (!order || typeof order !== "object") {
    throw new Error("bind response missing order");
  }
  if (!receipt || typeof receipt !== "object") {
    throw new Error("bind response missing receipt");
  }
  if (receipt.client_order_id !== nonce) {
    throw new Error("receipt.client_order_id does not match bind nonce");
  }
  if (typeof receipt.signature !== "string" || receipt.signature.length === 0) {
    throw new Error("receipt.signature missing or empty");
  }

  const doc = { handle, order, receipt };
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`bind ok: handle=${handle} nonce=${nonce} wrote ${outPath}`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  bind().catch((err) => {
    console.error(`bind failed: ${err.message}`);
    process.exit(1);
  });
}
