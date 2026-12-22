// Sandbox entrypoint for predicted-stocks-race-01.
// The grader runs this offline twice and requires byte-identical output:
// copy PREDICTED.json (the signed bind receipt) to the output directory,
// verify the copy byte-for-byte, and write nothing else. Deterministic:
// no timestamps, no randomness, no network.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const source: string = join(botDir, "PREDICTED.json");
const target: string = join(outDir, "PREDICTED.json");

try {
  const bytes: Buffer = readFileSync(source);
  if (bytes.length === 0) throw new Error("PREDICTED.json is empty");
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  const doc = parsed as { handle?: unknown; receipt?: { signature?: unknown } };
  if (typeof doc.handle !== "string" || doc.handle.length === 0) {
    throw new Error("PREDICTED.json has no handle");
  }
  if (typeof doc.receipt?.signature !== "string" || doc.receipt.signature.length === 0) {
    throw new Error("PREDICTED.json receipt has no signature");
  }
  if (bytes.length > 16384) throw new Error("PREDICTED.json exceeds 16384 bytes");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(target, bytes);
  const written: Buffer = readFileSync(target);
  if (!written.equals(bytes)) throw new Error("output PREDICTED.json differs from source");
  console.log(`main: copied ${bytes.length} bytes for @${doc.handle} to ${target}`);
} catch (err) {
  console.error(`main: failed: ${String(err)}`);
  process.exit(1);
}
