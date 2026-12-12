/**
 * Print a preferred scrypt KDF record for ATELIER_API_KEYS (or legacy sha256 with --sha256).
 *
 *   npm run hash-api-key -- <plaintext>
 *   npm run hash-api-key -- --sha256 <plaintext>
 */
import { hashApiKey, hashApiKeySha256 } from "../auth/users.js";

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help") || args.length === 0) {
  process.stderr.write(`Usage: hash-api-key [--sha256] <plaintext>

Example:
  npm run hash-api-key -- my-secret
  # actor=kdf=scrypt$… in ATELIER_API_KEYS

  npm run hash-api-key -- --sha256 my-secret
  # actor=sha256:<hex> (legacy; gen-api-key.sh generates sha256 for new keys)
`);
  process.exit(args.length === 0 ? 2 : 0);
}

const sha256 = args[0] === "--sha256";
const plaintext = sha256 ? args[1] : args[0];
if (!plaintext) {
  process.stderr.write("missing plaintext\n");
  process.exit(2);
}

process.stdout.write(
  `${sha256 ? hashApiKeySha256(plaintext) : hashApiKey(plaintext)}\n`,
);
