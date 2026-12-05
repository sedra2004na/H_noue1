import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import type express from 'express';

export type SystemRole = 'admin' | 'doctor' | 'staff' | 'patient';

export interface AuthTokenPayload {
  sub: string; // normalized user email
  role: SystemRole;
  name: string;
  patientId?: string;
  jti: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthTokenPayload;
    }
  }
}

// Cryptographic signing key: read from process.env or generate strong ephemeral 256-bit key in memory
const JWT_SECRET: string =
  (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16
    ? process.env.JWT_SECRET.trim()
    : crypto.randomBytes(32).toString('hex'));

const JWT_EXPIRES_IN = '2h';

// Server-side revocation registry for logged-out or password-reset tokens
const revokedJtis = new Map<string, number>(); // jti -> expiry timestamp (ms)
const passwordResetTimestamps = new Map<string, number>(); // email -> reset unix seconds

function pruneRevokedTokens() {
  const now = Date.now();
  for (const [jti, expMs] of revokedJtis.entries()) {
    if (expMs <= now) {
      revokedJtis.delete(jti);
    }
  }
}

export function signAuthToken(user: {
  email: string;
  role: SystemRole;
  name: string;
  patientId?: string;
}): { token: string; jti: string; expiresInSeconds: number } {
  const jti = crypto.randomUUID();
  const payload: AuthTokenPayload = {
    sub: user.email.trim().toLowerCase(),
    role: user.role,
    name: user.name,
    patientId: user.patientId,
    jti,
  };
  const token = jwt.sign(payload, JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: JWT_EXPIRES_IN,
    issuer: 'alrahma-hospital-auth',
  });
  return { token, jti, expiresInSeconds: 7200 };
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'alrahma-hospital-auth',
    }) as jwt.JwtPayload & AuthTokenPayload;

    if (!decoded || !decoded.sub || !decoded.role || !decoded.jti) {
      return null;
    }

    if (revokedJtis.has(decoded.jti)) {
      return null;
    }

    const resetAt = passwordResetTimestamps.get(decoded.sub);
    if (resetAt && typeof decoded.iat === 'number' && decoded.iat < resetAt) {
      return null;
    }

    const role = String(decoded.role).toLowerCase() as SystemRole;
    if (!['admin', 'doctor', 'staff', 'patient'].includes(role)) {
      return null;
    }

    return {
      sub: decoded.sub,
      role,
      name: decoded.name || decoded.sub,
      patientId: decoded.patientId,
      jti: decoded.jti,
    };
  } catch {
    return null;
  }
}

export function revokeAuthToken(jti: string, ttlMs = 2 * 60 * 60 * 1000) {
  pruneRevokedTokens();
  revokedJtis.set(jti, Date.now() + ttlMs);
}

export function invalidateUserTokens(email: string) {
  passwordResetTimestamps.set(email.trim().toLowerCase(), Math.floor(Date.now() / 1000));
}

export function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1] || null;
}

export function requireAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'يرجى تسجيل الدخول أولاً: رمز المصادقة (JWT) مفقود.',
      code: 'AUTH_TOKEN_REQUIRED',
    });
  }

  const verified = verifyAuthToken(token);
  if (!verified) {
    return res.status(401).json({
      success: false,
      error: 'انتهت صلاحية جلسة الدخول أو أن رمز المصادقة غير صالح. يرجى تسجيل الدخول مجدداً.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  req.authUser = verified;
  next();
}

export function enforceRole(allowedRoles: SystemRole[]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    requireAuth(req, res, () => {
      const user = req.authUser;
      if (!user || !allowedRoles.includes(user.role)) {
        return res.status(403).json({
          success: false,
          error: `غير مصرح بالوصول: هذا الإجراء محمي ويتطلب صلاحية [${allowedRoles.join(' أو ')}]، بينما دورك الموثق هو [${user?.role || 'unknown'}].`,
          code: 'FORBIDDEN_ROLE_ACCESS',
          endpoint: req.originalUrl || req.path,
          currentRole: user?.role || 'unknown',
          allowedRoles,
          timestamp: new Date().toISOString(),
        });
      }
      next();
    });
  };
}

export function generateNumericOtp(): string {
  // Cryptographically secure 6-digit OTP
  return String(crypto.randomInt(100000, 1000000));
}

export async function hashSecret(value: string): Promise<string> {
  return bcrypt.hash(value, 10);
}

export async function verifySecret(plain: string, hash: string): Promise<boolean> {
  if (!plain || !hash) return false;
  if (hash.startsWith('$2a$') || hash.startsWith('$2b$') || hash.startsWith('$2y$')) {
    return bcrypt.compare(plain, hash);
  }
  return false;
}
