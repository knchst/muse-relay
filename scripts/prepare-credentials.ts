import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";

async function main() {
  const users = process.argv.slice(2);
  if (users.length < 2 || users.length > 10 || new Set(users).size !== users.length ||
      users.some((id) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id))) {
    throw new Error("Usage: npm run credentials -- alice bob (2-10 distinct account IDs)");
  }
  const directory = resolve("credentials");
  // No overwrite: a rerun must not silently invalidate or replace issued tokens.
  await mkdir(directory, { mode: 0o700 });
  try {
    const hashes = [];
    for (const user_id of users) {
      const token = "mrl_" + randomBytes(32).toString("base64url");
      await writeFile(join(directory, `${user_id}.token`), token, { mode: 0o600, flag: "wx" });
      hashes.push({ user_id, token_sha256: createHash("sha256").update(token).digest("hex") });
    }
    await writeFile(join(directory, "bootstrap.json"), JSON.stringify(hashes), { mode: 0o600, flag: "wx" });
    process.stdout.write(`Created ${users.length} account credentials in credentials/. Tokens were not printed.\n`);
    process.stdout.write("Use each token only in its owner's secure connector credential flow. Set RELAY_BOOTSTRAP_JSON to the hash-only bootstrap.json.\n");
  } catch {
    // This directory was created exclusively by this invocation.
    await rm(directory, { recursive: true, force: true });
    throw new Error("Credential preparation failed; partial output was removed.");
  }
}

main().catch((error: unknown) => {
  // File system errors may reveal input; use a fixed error except the fixed usage text.
  if (error instanceof Error && error.message.startsWith("Usage:")) process.stderr.write(error.message + "\n");
  else process.stderr.write("Credential preparation failed. The credentials directory must not already exist and must be writable.\n");
  process.exitCode = 1;
});
