import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'harness_session';
export const CSRF_COOKIE_NAME = 'harness_csrf';
export const CSRF_HEADER_NAME = 'X-CSRF-Token';

export interface SessionTokenPayload {
  uid: string;
  iat: number;
  exp: number;
}

function signPayload(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

/** 生成无状态签名会话令牌：`base64url(payload).base64url(HMAC-SHA256(secret, payload))`。 */
export function signSessionToken(payload: SessionTokenPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${encoded}.${signPayload(encoded, secret)}`;
}

export function verifySessionToken(
  token: string,
  secret: string,
  nowSeconds: number,
): SessionTokenPayload | undefined {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return undefined;
  }
  const encoded = parts[0] ?? '';
  const signature = parts[1] ?? '';
  if (encoded === '' || signature === '') {
    return undefined;
  }
  const expected = signPayload(encoded, secret);
  const actualBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.uid !== 'string' ||
    record.uid === '' ||
    typeof record.iat !== 'number' ||
    typeof record.exp !== 'number' ||
    !Number.isFinite(record.iat) ||
    !Number.isFinite(record.exp)
  ) {
    return undefined;
  }
  if (record.exp <= nowSeconds) {
    return undefined;
  }
  return { uid: record.uid, iat: record.iat, exp: record.exp };
}

export function generateCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === undefined || header === '') {
    return cookies;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name !== '' && !cookies.has(name)) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

export interface CookieOptions {
  maxAgeSeconds?: number;
  httpOnly?: boolean;
  secure: boolean;
  sameSite?: 'Lax' | 'Strict';
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${value}`, 'Path=/', `SameSite=${options.sameSite ?? 'Lax'}`];
  if (options.httpOnly === true) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  return parts.join('; ');
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
