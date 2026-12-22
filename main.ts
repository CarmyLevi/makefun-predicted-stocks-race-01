// Garuda Equity Desk — sandbox entrypoint for make.fun predicted-stocks-race-01.
// The sandbox only needs one artifact: the bind receipt PREDICTED.json, copied
// byte-for-byte from the bot directory to the output directory. Nothing else
// is written, and the copy is verified before exiting successfully.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 16384;

function fail(message: string): never {
  console.error(`main.ts: ${message}`);
  process.exit(1);
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || "/bot";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const sourcePath = join(botDir, "PREDICTED.json");
  const destPath = join(outputDir, "PREDICTED.json");

  let source: Buffer;
  try {
    source = readFileSync(sourcePath);
  } catch (err) {
    fail(`cannot read ${sourcePath}: ${(err as Error).message}`);
  }

  if (source.length === 0) fail("PREDICTED.json is empty");
  if (source.length > MAX_BYTES) {
    fail(`PREDICTED.json is ${source.length} bytes, limit is ${MAX_BYTES}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source.toString("utf8"));
  } catch {
    fail("PREDICTED.json is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("PREDICTED.json must be a JSON object");
  }
  const doc = parsed as { handle?: unknown; receipt?: { signature?: unknown } };
  if (typeof doc.handle !== "string" || doc.handle.trim().length === 0) {
    fail("PREDICTED.json missing non-empty string handle");
  }
  if (
    !doc.receipt ||
    typeof doc.receipt.signature !== "string" ||
    doc.receipt.signature.length === 0
  ) {
    fail("PREDICTED.json missing non-empty receipt.signature");
  }

  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(destPath, source);
  } catch (err) {
    fail(`cannot write ${destPath}: ${(err as Error).message}`);
  }

  const written = readFileSync(destPath);
  if (!written.equals(source)) {
    fail("written PREDICTED.json does not match source bytes");
  }
  console.log(
    `main.ts: copied PREDICTED.json (${source.length} bytes, handle=${doc.handle}) to ${destPath}`,
  );
}

main();
