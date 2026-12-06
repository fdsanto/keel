import crypto from "node:crypto";

const AES_ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const ENCRYPTED_PREFIX = "v1";

function resolveEncryptionKey(keyHex?: string): Buffer {
  const raw = keyHex ?? process.env.KEEL_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      "KEEL_ENCRYPTION_KEY is required (64-character hex string for AES-256-GCM)"
    );
  }

  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      "KEEL_ENCRYPTION_KEY must be a valid 64-character hex string (32 bytes)"
    );
  }

  return Buffer.from(raw, "hex");
}

/**
 * Encrypts sensitive strings (per-env webhook secrets, connector credentials)
 * using AES-256-GCM with a random 96-bit IV.
 * Output format: `v1:<ivHex>:<authTagHex>:<ciphertextHex>`
 */
export function encryptSecret(plaintext: string, keyHex?: string): string {
  const key = resolveEncryptionKey(keyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    ENCRYPTED_PREFIX,
    iv.toString("hex"),
    authTag.toString("hex"),
    ciphertext.toString("hex"),
  ].join(":");
}

/**
 * Decrypts a secret produced by `encryptSecret`. Throws if tampered or malformed.
 */
export function decryptSecret(payload: string, keyHex?: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== ENCRYPTED_PREFIX) {
    throw new Error("Invalid encrypted secret format");
  }

  const [, ivHex, authTagHex, ciphertextHex] = parts;
  if (!ivHex || !authTagHex || ciphertextHex === undefined) {
    throw new Error("Incomplete encrypted secret payload");
  }

  const key = resolveEncryptionKey(keyHex);
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const ciphertext = Buffer.from(ciphertextHex, "hex");

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error("Invalid IV or auth tag length");
  }

  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return plaintext.toString("utf8");
}

export function encryptJson(
  value: Record<string, unknown>,
  keyHex?: string
): string {
  return encryptSecret(JSON.stringify(value), keyHex);
}

export function decryptJson(
  payload: string,
  keyHex?: string
): Record<string, unknown> {
  const parsed: unknown = JSON.parse(decryptSecret(payload, keyHex));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Decrypted credential payload is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Generates a cryptographically strong per-environment webhook HMAC secret.
 */
export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString("hex")}`;
}

/**
 * Computes lowercase hex HMAC-SHA256 digest over raw body text.
 */
export function computeHmacSha256Hex(rawBody: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

/**
 * Timing-safe HMAC-SHA256 verification supporting either raw hex or `sha256=<hex>`.
 */
export function verifyHmacSha256(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  options?: { requirePrefix?: boolean }
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }

  const trimmed = signatureHeader.trim();
  const hasPrefix = trimmed.startsWith("sha256=");

  if (options?.requirePrefix && !hasPrefix) {
    return false;
  }

  const providedHex = hasPrefix ? trimmed.slice("sha256=".length) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) {
    return false;
  }

  const expectedHex = computeHmacSha256Hex(rawBody, secret);

  const providedBuf = Buffer.from(providedHex.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
