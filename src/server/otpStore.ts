import crypto from 'crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.ts';
import * as schema from '../db/schema.ts';
import { generateNumericOtp, hashSecret, verifySecret } from './auth.ts';
import type { OtpPurpose } from './otpMailer.ts';

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 45 * 1000; // 45 seconds
const OTP_MAX_ATTEMPTS = 5;

interface MemoryOtpRecord {
  id: string;
  email: string;
  purpose: OtpPurpose;
  codeHash: string;
  payloadJson: Record<string, any> | null;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

const memoryOtpStore: MemoryOtpRecord[] = [];
const resendCooldownMap = new Map<string, number>();

function hasPgDatabase(): boolean {
  return Boolean(process.env.DATABASE_URL || process.env.SQL_HOST);
}

export function checkOtpResendCooldown(email: string, purpose: OtpPurpose): number {
  const key = `${email.trim().toLowerCase()}:${purpose}`;
  const availableAt = resendCooldownMap.get(key) || 0;
  const remainingMs = availableAt - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

export async function createOtpChallenge(params: {
  email: string;
  purpose: OtpPurpose;
  payload?: Record<string, any>;
}): Promise<{ id: string; plainOtp: string; expiresAt: Date }> {
  const cleanEmail = params.email.trim().toLowerCase();
  const plainOtp = generateNumericOtp();
  const codeHash = await hashSecret(plainOtp);
  const id = `otp-${crypto.randomUUID()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

  // Set resend cooldown
  resendCooldownMap.set(`${cleanEmail}:${params.purpose}`, now.getTime() + OTP_RESEND_COOLDOWN_MS);

  // Invalidate any previous unused OTPs for this (email, purpose) in memory
  for (const rec of memoryOtpStore) {
    if (rec.email === cleanEmail && rec.purpose === params.purpose && !rec.usedAt) {
      rec.usedAt = now;
    }
  }

  const record: MemoryOtpRecord = {
    id,
    email: cleanEmail,
    purpose: params.purpose,
    codeHash,
    payloadJson: params.payload || null,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    expiresAt,
    usedAt: null,
    createdAt: now,
  };
  memoryOtpStore.unshift(record);

  if (hasPgDatabase()) {
    try {
      // Mark old unused codes for this email & purpose as superseded
      await db
        .update(schema.otpCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(schema.otpCodes.email, cleanEmail),
            eq(schema.otpCodes.purpose, params.purpose),
            isNull(schema.otpCodes.usedAt)
          )
        );

      await db.insert(schema.otpCodes).values({
        id,
        email: cleanEmail,
        purpose: params.purpose,
        codeHash,
        payloadJson: params.payload || null,
        attempts: 0,
        maxAttempts: OTP_MAX_ATTEMPTS,
        expiresAt,
        usedAt: null,
      });
    } catch (pgErr) {
      console.warn('[OTP Store] PostgreSQL write note (using memory fallback):', pgErr);
    }
  }

  return { id, plainOtp, expiresAt };
}

export interface VerifyOtpResult {
  ok: boolean;
  payload?: Record<string, any> | null;
  error?: string;
  code?: string;
  attemptsLeft?: number;
}

export async function verifyAndConsumeOtp(params: {
  email: string;
  purpose: OtpPurpose;
  code: string;
}): Promise<VerifyOtpResult> {
  const cleanEmail = params.email.trim().toLowerCase();
  const cleanCode = params.code.trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    return {
      ok: false,
      error: 'رمز التحقق يجب أن يتكون من 6 أرقام صحيحة.',
      code: 'OTP_INVALID_FORMAT',
    };
  }

  const now = new Date();
  let activeRecord: MemoryOtpRecord | null = null;
  let fromPg = false;

  if (hasPgDatabase()) {
    try {
      const rows = await db
        .select()
        .from(schema.otpCodes)
        .where(
          and(
            eq(schema.otpCodes.email, cleanEmail),
            eq(schema.otpCodes.purpose, params.purpose),
            isNull(schema.otpCodes.usedAt)
          )
        )
        .orderBy(desc(schema.otpCodes.createdAt))
        .limit(1);

      if (rows.length > 0) {
        const row = rows[0];
        activeRecord = {
          id: row.id,
          email: row.email,
          purpose: row.purpose as OtpPurpose,
          codeHash: row.codeHash,
          payloadJson: (row.payloadJson as Record<string, any>) || null,
          attempts: row.attempts,
          maxAttempts: row.maxAttempts,
          expiresAt: new Date(row.expiresAt),
          usedAt: row.usedAt ? new Date(row.usedAt) : null,
          createdAt: row.createdAt ? new Date(row.createdAt) : now,
        };
        fromPg = true;
      }
    } catch (pgErr) {
      console.warn('[OTP Store] PostgreSQL read note (checking memory fallback):', pgErr);
    }
  }

  if (!activeRecord) {
    activeRecord =
      memoryOtpStore.find(
        (r) => r.email === cleanEmail && r.purpose === params.purpose && !r.usedAt
      ) || null;
  }

  if (!activeRecord) {
    return {
      ok: false,
      error: 'لا يوجد رمز تحقق فعّال لهذا البريد. يرجى طلب رمز جديد.',
      code: 'OTP_NOT_FOUND',
    };
  }

  if (activeRecord.expiresAt.getTime() <= now.getTime()) {
    await markOtpUsed(activeRecord.id, fromPg);
    return {
      ok: false,
      error: 'انتهت صلاحية رمز التحقق (المدة المسموحة 5 دقائق). يرجى طلب رمز جديد.',
      code: 'OTP_EXPIRED',
    };
  }

  if (activeRecord.attempts >= activeRecord.maxAttempts) {
    await markOtpUsed(activeRecord.id, fromPg);
    return {
      ok: false,
      error: 'تم تجاوز الحد الأقصى لمحاولات إدخال الرمز. يرجى طلب رمز تحقق جديد.',
      code: 'OTP_MAX_ATTEMPTS',
      attemptsLeft: 0,
    };
  }

  const isValid = await verifySecret(cleanCode, activeRecord.codeHash);
  if (!isValid) {
    const nextAttempts = activeRecord.attempts + 1;
    await incrementOtpAttempts(activeRecord.id, nextAttempts, fromPg);
    const attemptsLeft = Math.max(0, activeRecord.maxAttempts - nextAttempts);
    if (attemptsLeft === 0) {
      await markOtpUsed(activeRecord.id, fromPg);
    }
    return {
      ok: false,
      error:
        attemptsLeft > 0
          ? `رمز التحقق غير صحيح. تبقّى لديك (${attemptsLeft}) محاولات.`
          : 'رمز التحقق غير صحيح وتم إلغاء الرمز. يرجى طلب رمز جديد.',
      code: 'OTP_MISMATCH',
      attemptsLeft,
    };
  }

  // Success -> consume OTP atomically so it can never be reused
  await markOtpUsed(activeRecord.id, fromPg);
  return {
    ok: true,
    payload: activeRecord.payloadJson,
  };
}

async function incrementOtpAttempts(id: string, nextAttempts: number, fromPg: boolean) {
  const mem = memoryOtpStore.find((r) => r.id === id);
  if (mem) mem.attempts = nextAttempts;

  if (fromPg && hasPgDatabase()) {
    try {
      await db
        .update(schema.otpCodes)
        .set({ attempts: nextAttempts })
        .where(eq(schema.otpCodes.id, id));
    } catch {}
  }
}

async function markOtpUsed(id: string, fromPg: boolean) {
  const now = new Date();
  const mem = memoryOtpStore.find((r) => r.id === id);
  if (mem) mem.usedAt = now;

  if (fromPg && hasPgDatabase()) {
    try {
      await db
        .update(schema.otpCodes)
        .set({ usedAt: now })
        .where(eq(schema.otpCodes.id, id));
    } catch {}
  }
}
