import { describe, expect, it } from "vitest";
import {
  computeHmacSha256Hex,
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  generateWebhookSecret,
  verifyHmacSha256,
} from "@/lib/crypto";

const TEST_KEY_A =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_KEY_B =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

describe("crypto helpers", () => {
  it("encrypts and decrypts secrets round-trip with unique IVs", () => {
    const secret = "whsec_super_secret_token_123";
    const encrypted1 = encryptSecret(secret, TEST_KEY_A);
    const encrypted2 = encryptSecret(secret, TEST_KEY_A);

    expect(encrypted1).not.toBe(secret);
    expect(encrypted1).not.toBe(encrypted2);
    expect(decryptSecret(encrypted1, TEST_KEY_A)).toBe(secret);
    expect(decryptSecret(encrypted2, TEST_KEY_A)).toBe(secret);
  });

  it("encrypts and decrypts JSON credentials", () => {
    const creds = { apiKey: "ld-api-123", projectKey: "checkout", nested: { ok: true } };
    const encrypted = encryptJson(creds, TEST_KEY_A);

    expect(decryptJson(encrypted, TEST_KEY_A)).toEqual(creds);
  });

  it("rejects tampered ciphertexts and wrong encryption keys", () => {
    const encrypted = encryptSecret("sensitive-value", TEST_KEY_A);
    const parts = encrypted.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:ff${parts[3]!.slice(2)}`;

    expect(() => decryptSecret(tampered, TEST_KEY_A)).toThrow();
    expect(() => decryptSecret(encrypted, TEST_KEY_B)).toThrow();
    expect(() => decryptSecret("not-a-valid-payload", TEST_KEY_A)).toThrow();
  });

  it("rejects invalid encryption key length or format", () => {
    expect(() => encryptSecret("test", "short-key")).toThrow(
      /64-character hex string/
    );
  });

  it("verifies valid HMAC-SHA256 signatures in raw and sha256= prefixed forms", () => {
    const body = JSON.stringify({ event: "flag.toggled", flag: "new-checkout" });
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^whsec_[0-9a-f]{48}$/);

    const hex = computeHmacSha256Hex(body, secret);

    expect(verifyHmacSha256(body, hex, secret)).toBe(true);
    expect(verifyHmacSha256(body, `sha256=${hex}`, secret)).toBe(true);
    expect(
      verifyHmacSha256(body, `sha256=${hex}`, secret, { requirePrefix: true })
    ).toBe(true);
    expect(
      verifyHmacSha256(body, hex, secret, { requirePrefix: true })
    ).toBe(false);
  });

  it("rejects tampered payloads, wrong secrets, and malformed headers", () => {
    const body = '{"id":"evt_1","service":"checkout"}';
    const secret = "whsec_env_prod_secret";
    const sig = `sha256=${computeHmacSha256Hex(body, secret)}`;

    expect(verifyHmacSha256(`${body} `, sig, secret)).toBe(false);
    expect(verifyHmacSha256(body, sig, "whsec_wrong_secret")).toBe(false);
    expect(verifyHmacSha256(body, "sha256=nothex", secret)).toBe(false);
    expect(verifyHmacSha256(body, null, secret)).toBe(false);
    expect(verifyHmacSha256(body, "", secret)).toBe(false);
  });
});
