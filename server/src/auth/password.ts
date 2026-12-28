import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SCRYPT_KEYLEN = 64;
export const SCRYPT_SALT_BYTES = 16;

interface ParsedPasswordHash {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

const MAX_SCRYPT_MEMORY = 256 * 1024 * 1024;

function scryptMaxmem(n: number, r: number): number {
  return Math.max(64 * 1024 * 1024, 128 * n * r * 2);
}

/** 使用 scrypt 生成密码哈希：`scrypt$<N>$<r>$<p>$<saltBase64>$<hashBase64>`。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: scryptMaxmem(SCRYPT_N, SCRYPT_R),
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export function parsePasswordHash(stored: string): ParsedPasswordHash | undefined {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return undefined;
  }
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n <= 1 ||
    (n & (n - 1)) !== 0 ||
    r < 1 ||
    p < 1
  ) {
    return undefined;
  }
  if (128 * n * r > MAX_SCRYPT_MEMORY) {
    return undefined;
  }
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const hash = Buffer.from(parts[5] ?? '', 'base64');
  if (salt.length === 0 || hash.length === 0) {
    return undefined;
  }
  return { n, r, p, salt, hash };
}

/** 校验密码；使用 timingSafeEqual 防止时序泄露。 */
export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parsePasswordHash(stored);
  if (parsed === undefined) {
    return false;
  }
  let derived: Buffer;
  try {
    derived = scryptSync(password, parsed.salt, parsed.hash.length, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
      maxmem: scryptMaxmem(parsed.n, parsed.r),
    });
  } catch {
    return false;
  }
  if (derived.length !== parsed.hash.length) {
    return false;
  }
  return timingSafeEqual(derived, parsed.hash);
}
