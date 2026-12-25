import * as crypto from 'crypto';
import { execFileSync } from 'child_process';

const SALT = 'saltysalt';
const ITERATIONS = 1;
const KEY_LENGTH = 16;
const IV = Buffer.alloc(16, ' ');
/** Chrome's fixed password: every `v10` value, and all there is to try for `v11` without a keyring. */
const FALLBACK_PASS = 'peanuts';

let cachedKey: Buffer | null = null;
let cachedFixedKey: Buffer | null = null;
let keyringError: string | null = null;

/** Bounded so a keyring/D-Bus unlock that can never be answered (headless)
 * cannot block the app. */
const KEYRING_TIMEOUT_MS = 10_000;

function trySecretTool(): string | null {
  let timedOut = false;
  for (const app of ['chrome', 'chromium']) {
    try {
      const out = execFileSync(
        'secret-tool',
        ['lookup', 'application', app],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: KEYRING_TIMEOUT_MS },
      );
      const v = out.trim();
      if (v) return v;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') timedOut = true;
      // not found, try next
    }
  }
  keyringError = timedOut
    ? 'Chrome keyring lookup timed out; used the default keyring password'
    : 'Chrome keyring password not found (secret-tool lookup failed); used the default keyring password';
  return null;
}

function deriveKey(pass: string): Buffer {
  return crypto.pbkdf2Sync(pass, SALT, ITERATIONS, KEY_LENGTH, 'sha1');
}

/** `v11`: the keyring password. */
function getKeyringKey(): Buffer {
  return cachedKey ??= deriveKey(trySecretTool() || FALLBACK_PASS);
}

/** `v10`: Chrome ran without a keyring, so none is asked. */
function getFixedKey(): Buffer {
  return cachedFixedKey ??= deriveKey(FALLBACK_PASS);
}

export function decryptValue(encrypted: Buffer): Buffer {
  if (encrypted.length === 0) return Buffer.alloc(0);
  let payload = encrypted;
  if (encrypted[0] === 0x76 && (encrypted[1] === 0x31) && (encrypted[2] === 0x30 || encrypted[2] === 0x31)) {
    // Same cipher for both; the prefix says which password made the key.
    payload = encrypted.subarray(3);
  } else {
    return Buffer.from(encrypted);
  }
  const key = encrypted[2] === 0x31 ? getKeyringKey() : getFixedKey();
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([decipher.update(payload), decipher.final()]);
}

/** Why the keyring passphrase lookup fell back to the default password, if it did. */
export function getKeyError(): string | null {
  return keyringError;
}

export function _resetCache(): void {
  cachedKey = null;
  cachedFixedKey = null;
  keyringError = null;
}
