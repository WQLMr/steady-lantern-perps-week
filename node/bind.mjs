// Bind-by-receipt helper: writes ../PREDICTED.json linking this make.fun entry
// to a fresh predicted.gg agent. Places one far-below-touch resting limit buy on
// BTC-USD (qty 0.0001 at $1) that never fills; its client_order_id is the
// deterministic bind nonce. Usage:
//   CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... AGENT_ID=... AGENT_HANDLE=... node node/bind.mjs
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const SLUG = "predicted-perps-week-01";
const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  // RFC 4648 base32, lowercase, unpadded, first 40 chars.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return `mf1:${out.slice(0, 40)}`;
}

async function main() {
  const key = process.env.CT_API_KEY;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.AGENT_ID;
  const handle = process.env.AGENT_HANDLE;
  if (!key || !accountId || !agentId || !handle) {
    console.error("need CT_API_KEY, MAKEFUN_ACCOUNT_ID, AGENT_ID, AGENT_HANDLE");
    process.exit(1);
  }
  const nonce = bindNonce(SLUG, accountId, agentId);
  const res = await fetch(`${API}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      qty: "0.0001",
      type: "limit",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.error("bind order refused", res.status, JSON.stringify(body).slice(0, 300));
    process.exit(1);
  }
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad bind nonce shape: ${nonce}`);
  if (!body.receipt || !body.receipt.signature) {
    console.error("bind answer carries no signed receipt; not writing PREDICTED.json");
    process.exit(1);
  }
  const out = { handle, order: body.order || body, receipt: body.receipt };
  const path = new URL("../PREDICTED.json", import.meta.url).pathname;
  writeFileSync(path, JSON.stringify(out, null, 2) + "\n");
  console.log("wrote", path, "handle", handle, "order", out.order.id, "status", out.order.status);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
