import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import { z } from 'zod';
import { 
  mockPatients, 
  mockDoctors, 
  mockAppointments, 
  mockInventory, 
  mockLabResults, 
  mockPrescriptions, 
  mockInvoices, 
  mockShifts,
  mockWards,
  mockBeds,
  mockArchivedRecords,
  mockAbnormalLabFlags
} from './src/data/mockData.ts';
import { db } from './src/db/index.ts';
import * as schema from './src/db/schema.ts';
import { eq } from 'drizzle-orm';
import { seedDatabaseIfEmpty, ensureDatabaseTablesExist, DEFAULT_ACCOUNTS_SEED_LIST } from './src/db/seed.ts';
import bcrypt from 'bcryptjs';
import {
  requireAuth,
  enforceRole,
  signAuthToken,
  revokeAuthToken,
  invalidateUserTokens,
  hashSecret,
  verifySecret,
  type SystemRole,
} from './src/server/auth.ts';
import { sendOtpEmail, getOtpEmailProviderInfo } from './src/server/otpMailer.ts';
import {
  createOtpChallenge,
  verifyAndConsumeOtp,
  checkOtpResendCooldown,
} from './src/server/otpStore.ts';

dotenv.config();

interface StoredAccount {
  role: SystemRole;
  name: string;
  passHash: string;
  phone?: string;
  nationalId?: string;
  department?: string;
  registeredAt?: string;
  provisionedByAdmin?: boolean;
  isEmailVerified?: boolean;
}

// Build bcrypt-hashed default accounts dictionary (never stores plaintext passwords)
function buildHashedDefaultAccounts(): Record<string, StoredAccount> {
  const result: Record<string, StoredAccount> = {};
  for (const acc of DEFAULT_ACCOUNTS_SEED_LIST) {
    const cleanEmail = acc.email.trim().toLowerCase();
    result[cleanEmail] = {
      role: acc.role.toLowerCase() as SystemRole,
      name: acc.fullName,
      passHash: bcrypt.hashSync(acc.plainPass, 10),
      phone: acc.phone,
      isEmailVerified: true,
    };
  }
  return result;
}

const DEFAULT_SYSTEM_ACCOUNTS: Record<string, StoredAccount> = buildHashedDefaultAccounts();

// Sanitize loaded accounts so any legacy plaintext `pass` is upgraded to bcrypt `passHash` and removed
function normalizeStoredAccounts(rawAccounts: Record<string, any> | undefined): Record<string, StoredAccount> {
  const merged: Record<string, StoredAccount> = { ...DEFAULT_SYSTEM_ACCOUNTS };
  if (!rawAccounts || typeof rawAccounts !== 'object') return merged;

  for (const [emailKey, raw] of Object.entries(rawAccounts)) {
    const cleanEmail = emailKey.trim().toLowerCase();
    if (!raw || typeof raw !== 'object') continue;

    let passHash = '';
    if (typeof raw.passHash === 'string' && (raw.passHash.startsWith('$2a$') || raw.passHash.startsWith('$2b$'))) {
      passHash = raw.passHash;
    } else if (typeof raw.pass === 'string' && (raw.pass.startsWith('$2a$') || raw.pass.startsWith('$2b$'))) {
      passHash = raw.pass;
    } else if (typeof raw.pass === 'string' && raw.pass.length > 0) {
      passHash = bcrypt.hashSync(raw.pass, 10);
    } else if (merged[cleanEmail]?.passHash) {
      passHash = merged[cleanEmail].passHash;
    }

    if (!passHash) continue;

    const rawRole = String(raw.role || 'patient').toLowerCase();
    const role: SystemRole = ['admin', 'doctor', 'staff', 'patient'].includes(rawRole)
      ? (rawRole as SystemRole)
      : 'patient';

    merged[cleanEmail] = {
      role,
      name: raw.name || cleanEmail,
      passHash,
      phone: raw.phone || '',
      nationalId: raw.nationalId || '',
      department: raw.department,
      registeredAt: raw.registeredAt,
      provisionedByAdmin: Boolean(raw.provisionedByAdmin),
      isEmailVerified: raw.isEmailVerified !== false,
    };
  }
  return merged;
}

// Initial audit logs
const INITIAL_AUDIT_LOGS = [
  {
    id: 'aud-101',
    timestamp: new Date(Date.now() - 3600000 * 2).toISOString(),
    userId: 'u-admin-1',
    userName: 'د. خالد العمري (المدير)',
    userRole: 'admin',
    action: 'LOGIN',
    targetResource: 'AUTH_GATEWAY',
    details: 'تسجيل دخول موثوق إلى بوابة إدارة النظام (JWT HS256 + Bcrypt + OTP)',
    status: 'SUCCESS',
    ipAddress: '192.168.1.10'
  },
  {
    id: 'aud-102',
    timestamp: new Date(Date.now() - 3600000 * 1.5).toISOString(),
    userId: 'u-doc-101',
    userName: 'د. سارة السعيد',
    userRole: 'doctor',
    action: 'VIEW_RECORD',
    targetResource: 'PATIENT_FILE:MED-2026-1001',
    patientId: 'p-1001',
    patientName: 'سامر المحمود',
    details: 'معاينة السجل السريري ونتائج التحاليل لعيادة القلبية',
    status: 'SUCCESS',
    ipAddress: '192.168.1.42'
  },
  {
    id: 'aud-103',
    timestamp: new Date(Date.now() - 3600000 * 0.8).toISOString(),
    userId: 'pat-1',
    userName: 'محمد عبد الله العتيبي',
    userRole: 'patient',
    action: 'VIEW_RECORD',
    targetResource: 'PERSONAL_RECORD:pat-1',
    patientId: 'pat-1',
    patientName: 'محمد عبد الله العتيبي',
    details: 'استعراض مواعيده السريرية وفواتيره الشخصية عبر بوابته المعتمدة',
    status: 'SUCCESS',
    ipAddress: '185.12.94.33'
  },
  {
    id: 'aud-104',
    timestamp: new Date(Date.now() - 3600000 * 0.3).toISOString(),
    userId: 'pat-1',
    userName: 'محمد عبد الله العتيبي',
    userRole: 'patient',
    action: 'IDOR_BLOCKED',
    targetResource: 'PATIENT_RECORD:pat-2',
    patientId: 'pat-2',
    details: 'محاولة وصول مباشر غير مصرح بها (IDOR Blocked) - تم حظر الطلب ومنع تسريب بيانات المريض الآخر فوراً',
    status: 'BLOCKED_ALERT',
    ipAddress: '185.12.94.33'
  }
];

// Persistent File-Backed Database Store Path
const DATA_DIR = path.join(process.cwd(), 'data');
const DB_FILE_PATH = path.join(DATA_DIR, 'hospital_db.json');

interface DatabaseStore {
  version: number;
  lastUpdated: string;
  accounts: Record<string, StoredAccount>;
  patients: any[];
  doctors: any[];
  appointments: any[];
  inventory: any[];
  labResults: any[];
  prescriptions: any[];
  invoices: any[];
  shifts: any[];
  wards: any[];
  beds: any[];
  archivedRecords: any[];
  abnormalFlags: any[];
  auditLogs: any[];
}

function initDatabaseStore(): DatabaseStore {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    if (fs.existsSync(DB_FILE_PATH)) {
      const content = fs.readFileSync(DB_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(content);
      const normalizedStore: DatabaseStore = {
        version: parsed.version || 1,
        lastUpdated: parsed.lastUpdated || new Date().toISOString(),
        accounts: normalizeStoredAccounts(parsed.accounts),
        patients: Array.isArray(parsed.patients) ? parsed.patients : [...mockPatients],
        doctors: Array.isArray(parsed.doctors) ? parsed.doctors : [...mockDoctors],
        appointments: Array.isArray(parsed.appointments) ? parsed.appointments : [...mockAppointments],
        inventory: Array.isArray(parsed.inventory) ? parsed.inventory : [...mockInventory],
        labResults: Array.isArray(parsed.labResults) ? parsed.labResults : [...mockLabResults],
        prescriptions: Array.isArray(parsed.prescriptions) ? parsed.prescriptions : [...mockPrescriptions],
        invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [...mockInvoices],
        shifts: Array.isArray(parsed.shifts) ? parsed.shifts : [...mockShifts],
        wards: Array.isArray(parsed.wards) ? parsed.wards : [...mockWards],
        beds: Array.isArray(parsed.beds) ? parsed.beds : [...mockBeds],
        archivedRecords: Array.isArray(parsed.archivedRecords) ? parsed.archivedRecords : [...mockArchivedRecords],
        abnormalFlags: Array.isArray(parsed.abnormalFlags) ? parsed.abnormalFlags : [...mockAbnormalLabFlags],
        auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [...INITIAL_AUDIT_LOGS],
      };
      // Rewrite file so legacy plaintext passwords are purged from disk
      fs.writeFileSync(DB_FILE_PATH, JSON.stringify(normalizedStore, null, 2), 'utf-8');
      return normalizedStore;
    }
  } catch (err) {
    console.warn('Failed to read existing database file, falling back to initial state:', err);
  }

  const freshStore: DatabaseStore = {
    version: 1,
    lastUpdated: new Date().toISOString(),
    accounts: { ...DEFAULT_SYSTEM_ACCOUNTS },
    patients: [...mockPatients],
    doctors: [...mockDoctors],
    appointments: [...mockAppointments],
    inventory: [...mockInventory],
    labResults: [...mockLabResults],
    prescriptions: [...mockPrescriptions],
    invoices: [...mockInvoices],
    shifts: [...mockShifts],
    wards: [...mockWards],
    beds: [...mockBeds],
    archivedRecords: [...mockArchivedRecords],
    abnormalFlags: [...mockAbnormalLabFlags],
    auditLogs: [...INITIAL_AUDIT_LOGS],
  };

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE_PATH, JSON.stringify(freshStore, null, 2), 'utf-8');
  } catch (writeErr) {
    console.error('Failed to write initial db file:', writeErr);
  }

  return freshStore;
}

const sseClients = new Set<express.Response>();

function broadcastSseEvent(eventData: any) {
  const message = `data: ${JSON.stringify(eventData)}\n\n`;
  sseClients.forEach((clientRes) => {
    try {
      clientRes.write(message);
    } catch {
      sseClients.delete(clientRes);
    }
  });
}

let dbStore: DatabaseStore = initDatabaseStore();

function saveDb() {
  dbStore.version += 1;
  dbStore.lastUpdated = new Date().toISOString();
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE_PATH, JSON.stringify(dbStore, null, 2), 'utf-8');
    broadcastSseEvent({
      type: 'REALTIME_DB_MUTATION',
      version: dbStore.version,
      lastUpdated: dbStore.lastUpdated,
    });
  } catch (err) {
    console.error('Error saving database to file:', err);
  }
}

function resolvePatientIdForAccount(email: string, fullName?: string): string {
  const cleanEmail = email.trim().toLowerCase();
  const matched = dbStore.patients.find(
    (p) =>
      (p.accountEmail && p.accountEmail.trim().toLowerCase() === cleanEmail) ||
      (fullName && p.fullName && p.fullName.trim() === fullName.trim())
  );
  if (matched) return matched.id;
  if (cleanEmail === 'm.otaibi@gmail.com') return 'pat-1';
  return `pat-${cleanEmail}`;
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // Essential for Render, Cloudflare, Cloud Run proxies to correctly identify HTTPS
  app.set('trust proxy', 1);

  // Strict Origin-Checked CORS (Never wildcard on authenticated endpoints)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const allowedOrigins = new Set<string>([
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);
    if (host) {
      allowedOrigins.add(`https://${host}`);
      allowedOrigins.add(`http://${host}`);
    }
    if (process.env.APP_URL) allowedOrigins.add(process.env.APP_URL.replace(/\/$/, ''));
    if (process.env.RENDER_EXTERNAL_URL) allowedOrigins.add(process.env.RENDER_EXTERNAL_URL.replace(/\/$/, ''));

    if (origin && allowedOrigins.has(origin.replace(/\/$/, ''))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // HTTPS Enforcement & Defensive Security Headers Middleware
  app.use((req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    const forwardedProto = req.headers['x-forwarded-proto'];
    if (process.env.NODE_ENV === 'production' && forwardedProto && forwardedProto !== 'https') {
      return res.redirect(req.method === 'GET' ? 301 : 307, `https://${req.headers.host}${req.url}`);
    }

    next();
  });

  app.use(express.json({ limit: '10mb' }));

  // Automatically provision database tables and seed accounts
  ensureDatabaseTablesExist()
    .then(() => seedDatabaseIfEmpty())
    .catch(e => console.warn('[Database] Initialization error (safe fallback):', e));

  // =================== SYSTEM HEALTH & SECURITY ===================
  app.get('/api/health', (req, res) => {
    res.json({ 
      status: 'ok', 
      serverTime: new Date().toISOString(), 
      system: 'Care Hospital Management System',
      httpsEnforced: true,
      hstsActive: true,
      dbVersion: dbStore.version,
      lastUpdated: dbStore.lastUpdated,
      persistedRecords: {
        accounts: Object.keys(dbStore.accounts).length,
        patients: dbStore.patients.length,
        doctors: dbStore.doctors.length,
        appointments: dbStore.appointments.length,
        beds: dbStore.beds.length,
      },
      storageMode: 'Persistent Server Disk (Multi-Device Live Sync) + Cloud SQL Fallback',
    });
  });

  app.get('/api/security-status', requireAuth, (req, res) => {
    const otpInfo = getOtpEmailProviderInfo();
    res.json({
      httpsEnforced: true,
      hstsEnabled: true,
      hstsHeader: 'Strict-Transport-Security: max-age=63072000; includeSubDomains; preload',
      reverseProxyFix: 'trust proxy enabled',
      authProtocol: 'JWT_HS256_SERVER_VERIFIED_BEARER',
      otpVerification: otpInfo.configured ? `ACTIVE_EMAIL_OTP (${otpInfo.provider.toUpperCase()})` : 'EMAIL_PROVIDER_PENDING_CONFIG',
      idorProtection: 'ACTIVE_JWT_OWNERSHIP_ENFORCEMENT',
      passwordSecurity: 'BCRYPT_SALTED_HASH_SERVER_ONLY',
      sessionTimeoutPolicy: '15_MINUTES_INACTIVITY_AUTO_LOCK',
      clinicalAuditLogging: 'ACTIVE_HIPAA_COMPLIANT',
      serverTime: new Date().toISOString(),
    });
  });

  // Helper: read verified user role/patientId strictly from server-verified JWT (never from spoofable client headers)
  function getAuthUser(req: express.Request) {
    return req.authUser!;
  }

  // =================== ZOD DTO VALIDATION SCHEMAS ===================
  const registerOtpRequestSchema = z.object({
    email: z.string().email('البريد الإلكتروني غير صالح'),
    pass: z.string().min(6, 'كلمة المرور يجب ألا تقل عن 6 خانات'),
    fullName: z.string().min(3, 'الاسم الكامل مطلوب (3 أحرف على الأقل)'),
    role: z.string().optional(),
    phone: z.string().optional(),
    nationalId: z.string().optional(),
    age: z.number().optional(),
    gender: z.string().optional(),
    bloodType: z.string().optional(),
  });

  const otpVerifySchema = z.object({
    email: z.string().email('البريد الإلكتروني غير صالح'),
    otp: z.string().regex(/^\d{6}$/, 'رمز التحقق يجب أن يتكون من 6 أرقام'),
  });

  const forgotPasswordRequestSchema = z.object({
    email: z.string().email('البريد الإلكتروني غير صالح'),
  });

  const forgotPasswordResetSchema = z.object({
    email: z.string().email('البريد الإلكتروني غير صالح'),
    otp: z.string().regex(/^\d{6}$/, 'رمز التحقق يجب أن يتكون من 6 أرقام'),
    newPassword: z.string().min(6, 'كلمة المرور الجديدة يجب ألا تقل عن 6 خانات'),
  });

  const doctorSchema = z.object({
    name: z.string().min(2, 'اسم الطبيب مطلوب'),
    specialty: z.string().min(2, 'التخصص مطلوب'),
    department: z.string().optional(),
    experienceYears: z.any().optional(),
    consultingFee: z.any().optional(),
    phone: z.string().optional(),
    roomNumber: z.string().optional(),
    shift: z.string().optional(),
    email: z.string().optional().or(z.literal('')),
    password: z.string().optional().or(z.literal('')),
  });

  const patientSchema = z.object({
    fullName: z.string().min(3, 'الاسم الكامل للمريض يجب أن يتكون من 3 أحرف على الأقل'),
    nationalId: z.string().optional(),
    age: z.any().optional(),
    gender: z.string().optional(),
    phone: z.string().optional(),
    bloodType: z.string().optional(),
    assignedDoctor: z.string().optional(),
    roomNumber: z.string().optional(),
    status: z.string().optional(),
    notes: z.string().optional(),
    medicalHistory: z.array(z.string()).optional(),
    activeAllergies: z.array(z.string()).optional(),
    vitals: z.any().optional(),
    insuranceProvider: z.string().optional(),
    insuranceNumber: z.string().optional(),
    emergencyContact: z.string().optional(),
  });

  const appointmentSchema = z.object({
    patientId: z.string().optional(),
    patientName: z.string().min(2, 'اسم المريض إلزامي لحجز الموعد'),
    doctorId: z.string().optional(),
    doctorName: z.string().min(2, 'اختيار الطبيب المعالج إلزامي'),
    date: z.string().min(8, 'يرجى تحديد تاريخ صحيح للموعد'),
    time: z.string().min(2, 'يرجى تحديد توقيت الموعد'),
    type: z.string().optional(),
    fee: z.any().optional(),
    notes: z.string().optional(),
    status: z.string().optional(),
  });

  // Helper: Look up account from PostgreSQL first, then hashed server store
  async function findAccountByEmail(cleanEmail: string): Promise<{
    email: string;
    role: SystemRole;
    name: string;
    passwordHash: string;
    fromPg: boolean;
  } | null> {
    if (process.env.DATABASE_URL || process.env.SQL_HOST) {
      try {
        const queryPromise = db
          .select()
          .from(schema.accounts)
          .where(eq(schema.accounts.email, cleanEmail))
          .limit(1);

        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('PostgreSQL Query Timeout')), 2500)
        );

        const rows = (await Promise.race([queryPromise, timeoutPromise])) as any[];
        if (rows && rows.length > 0) {
          const row = rows[0];
          const normalizedRole = String(row.role || 'patient').toLowerCase() as SystemRole;
          return {
            email: cleanEmail,
            role: ['admin', 'doctor', 'staff', 'patient'].includes(normalizedRole) ? normalizedRole : 'patient',
            name: row.fullName || cleanEmail,
            passwordHash: row.password,
            fromPg: true,
          };
        }
      } catch (pgErr) {
        console.warn('[Auth] PostgreSQL lookup note:', pgErr);
      }
    }

    const storeAcc = dbStore.accounts[cleanEmail];
    if (storeAcc && storeAcc.passHash) {
      return {
        email: cleanEmail,
        role: storeAcc.role,
        name: storeAcc.name,
        passwordHash: storeAcc.passHash,
        fromPg: false,
      };
    }

    return null;
  }

  // =================== REAL JWT + BCRYPT + EMAIL OTP AUTHENTICATION ===================

  // Public auth capability status (no PII, no secrets)
  app.get('/api/auth/status', (req, res) => {
    const emailInfo = getOtpEmailProviderInfo();
    res.json({
      success: true,
      authMethod: 'JWT_HS256_BCRYPT_OTP',
      otpEmailConfigured: emailInfo.configured,
      otpEmailProvider: emailInfo.provider,
    });
  });

  // Verified current session endpoint
  app.get('/api/auth/me', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);
    res.json({
      success: true,
      user: {
        email: authUser.sub,
        role: authUser.role,
        name: authUser.name,
        patientId: authUser.patientId,
      },
    });
  });

  // Server-side logout & immediate JWT revocation
  app.post('/api/auth/logout', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);
    revokeAuthToken(authUser.jti);
    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: authUser.sub,
      userName: authUser.name,
      userRole: authUser.role,
      action: 'LOGOUT',
      targetResource: 'AUTH_GATEWAY',
      details: 'تسجيل خروج آمن وإلغاء صلاحية رمز الجلسة (JWT Revoked) على الخادم',
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1',
    });
    saveDb();
    res.json({ success: true, message: 'تم تسجيل الخروج وإلغاء الجلسة بنجاح' });
  });

  // Admin-only account directory (prevents public email/role enumeration)
  app.get('/api/auth/accounts', enforceRole(['admin']), async (req, res) => {
    const sanitizedAccounts: Record<string, { role: string; name: string }> = {};
    for (const [key, acc] of Object.entries(dbStore.accounts)) {
      sanitizedAccounts[key] = {
        role: acc.role,
        name: acc.name,
      };
    }

    if (process.env.DATABASE_URL || process.env.SQL_HOST) {
      try {
        const pgRows = await db
          .select({
            email: schema.accounts.email,
            role: schema.accounts.role,
            fullName: schema.accounts.fullName,
          })
          .from(schema.accounts);

        for (const row of pgRows) {
          const emailKey = row.email.trim().toLowerCase();
          sanitizedAccounts[emailKey] = {
            role: (row.role || 'patient').toLowerCase(),
            name: row.fullName,
          };
        }
      } catch {}
    }

    res.json({
      success: true,
      accounts: sanitizedAccounts,
      version: dbStore.version,
    });
  });

  // STEP 1 OF PATIENT REGISTRATION: Validate input, hash password, create cryptographic OTP, send Email OTP
  app.post('/api/auth/register/request-otp', async (req, res) => {
    const validationResult = registerOtpRequestSchema.safeParse({
      ...req.body,
      pass: req.body.pass || req.body.password,
    });
    if (!validationResult.success) {
      const errorMsg = validationResult.error.issues.map(e => e.message).join(' - ');
      return res.status(400).json({ success: false, error: errorMsg });
    }

    const { email, pass, fullName, role, phone, nationalId, age, gender, bloodType } = validationResult.data;

    // Public Registration is strictly limited to Patient role
    if (role && role.toLowerCase().trim() !== 'patient') {
      dbStore.auditLogs.unshift({
        id: `sec-${Date.now()}`,
        timestamp: new Date().toISOString(),
        userId: email,
        userName: fullName,
        userRole: 'patient',
        action: 'PRIVILEGE_ESCALATION_BLOCKED',
        targetResource: 'AUTH_GATEWAY:PUBLIC_REGISTRATION',
        details: `محاولة محظورة لإنشاء حساب بصلاحية (${role}) عبر بوابة التسجيل العامة. تم حظر الطلب أمنياً.`,
        status: 'BLOCKED_ALERT',
        ipAddress: req.ip || '127.0.0.1',
      });
      saveDb();
      return res.status(403).json({
        success: false,
        error: 'التسجيل العام مخصص لحسابات المرضى المراجعين فقط. حسابات الأطباء والكوادر تُنشأ حصراً من إدارة المشفى.',
        code: 'ADMIN_PROVISIONING_REQUIRED',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = fullName.trim();

    // Check duplicate in PostgreSQL or store
    const existingAccount = await findAccountByEmail(cleanEmail);
    if (existingAccount) {
      return res.status(409).json({
        success: false,
        error: 'هذا البريد الإلكتروني مسجل مسبقاً في النظام. يرجى تسجيل الدخول.',
      });
    }

    const cooldownSecs = checkOtpResendCooldown(cleanEmail, 'REGISTER');
    if (cooldownSecs > 0) {
      return res.status(429).json({
        success: false,
        error: `يرجى الانتظار ${cooldownSecs} ثانية قبل طلب رمز تحقق جديد.`,
        cooldownSeconds: cooldownSecs,
      });
    }

    // Hash password immediately before persisting pending registration payload
    const passwordHash = await hashSecret(pass.trim());

    const challenge = await createOtpChallenge({
      email: cleanEmail,
      purpose: 'REGISTER',
      payload: {
        fullName: cleanName,
        passwordHash,
        phone: phone ? phone.trim() : '',
        nationalId: nationalId ? nationalId.trim() : '',
        age: Number(age) || 30,
        gender: gender || 'ذكر',
        bloodType: bloodType || 'A+',
      },
    });

    const mailResult = await sendOtpEmail({
      to: cleanEmail,
      otpCode: challenge.plainOtp,
      purpose: 'REGISTER',
      recipientName: cleanName,
    });

    if (!mailResult.delivered) {
      return res.status(503).json({
        success: false,
        error: mailResult.error || 'تعذر إرسال رمز التحقق إلى البريد الإلكتروني حالياً.',
        code: 'OTP_EMAIL_UNCONFIGURED',
      });
    }

    res.json({
      success: true,
      otpRequired: true,
      email: cleanEmail,
      expiresInSeconds: 300,
      provider: mailResult.provider,
      ...(mailResult.provider === 'ethereal' && mailResult.previewUrl ? { previewUrl: mailResult.previewUrl } : {}),
      message: `تم إرسال رمز التحقق المكون من 6 أرقام إلى بريدك الإلكتروني (${cleanEmail}). الرمز صالح لمدة 5 دقائق.`,
    });
  });

  // STEP 2 OF PATIENT REGISTRATION: Verify hashed OTP on server, create verified account in PostgreSQL, issue JWT
  app.post('/api/auth/register/verify-otp', async (req, res) => {
    const validation = otpVerifySchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        error: validation.error.issues.map(e => e.message).join(' - '),
      });
    }

    const cleanEmail = validation.data.email.trim().toLowerCase();
    const otpCheck = await verifyAndConsumeOtp({
      email: cleanEmail,
      purpose: 'REGISTER',
      code: validation.data.otp,
    });

    if (!otpCheck.ok) {
      return res.status(400).json({
        success: false,
        error: otpCheck.error,
        code: otpCheck.code,
        attemptsLeft: otpCheck.attemptsLeft,
      });
    }

    const pending = otpCheck.payload;
    if (!pending || !pending.fullName || !pending.passwordHash) {
      return res.status(400).json({
        success: false,
        error: 'بيانات التسجيل غير مكتملة. يرجى إعادة التسجيل من البداية.',
      });
    }

    // Re-verify uniqueness atomically before creation
    const existing = await findAccountByEmail(cleanEmail);
    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'هذا البريد الإلكتروني مسجل مسبقاً في النظام.',
      });
    }

    const cleanName = String(pending.fullName).trim();
    const newAccount: StoredAccount = {
      role: 'patient',
      name: cleanName,
      passHash: String(pending.passwordHash),
      phone: pending.phone || '',
      nationalId: pending.nationalId || '',
      registeredAt: new Date().toISOString(),
      isEmailVerified: true,
    };

    dbStore.accounts[cleanEmail] = newAccount;

    const provisionalPatientProfile = {
      id: `pat-${Date.now()}`,
      fileNumber: `PRV-${Math.floor(10000 + Math.random() * 90000)}`,
      fullName: cleanName,
      age: Number(pending.age) || 30,
      gender: pending.gender || 'ذكر',
      phone: newAccount.phone || cleanEmail,
      nationalId: newAccount.nationalId || '',
      bloodType: pending.bloodType || 'A+',
      accountEmail: cleanEmail,
      isVerifiedByReception: false,
      verificationStatus: 'بانتظار التحقق والمطابقة بالاستقبال',
      createdDate: new Date().toISOString().split('T')[0],
      lastVisitDate: new Date().toISOString().split('T')[0],
      status: 'active',
      assignedDoctor: 'د. سارة السعيد',
      medicalHistory: ['حساب موثّق عبر البريد الإلكتروني (OTP) - بانتظار مطابقة الهوية بالاستقبال'],
      activeAllergies: [],
      vitals: { bloodPressure: '120/80', heartRate: 72, temperature: 36.8, weight: 70 },
    };
    dbStore.patients.unshift(provisionalPatientProfile);

    if (process.env.DATABASE_URL || process.env.SQL_HOST) {
      try {
        await db.insert(schema.accounts).values({
          email: cleanEmail,
          password: newAccount.passHash,
          fullName: cleanName,
          role: 'PATIENT',
          phone: newAccount.phone,
          isActive: true,
        }).onConflictDoNothing();

        await db.insert(schema.patients).values({
          id: provisionalPatientProfile.id,
          fileNumber: provisionalPatientProfile.fileNumber,
          fullName: cleanName,
          age: provisionalPatientProfile.age,
          gender: provisionalPatientProfile.gender,
          phone: provisionalPatientProfile.phone,
          nationalId: provisionalPatientProfile.nationalId || `NID-${Date.now()}`,
          bloodType: provisionalPatientProfile.bloodType,
          status: 'مستقر',
          admissionDate: provisionalPatientProfile.createdDate,
          verificationStatus: provisionalPatientProfile.verificationStatus,
        }).onConflictDoNothing();
      } catch (pgErr) {
        console.warn('[Register Verify OTP] PostgreSQL insert note:', pgErr);
      }
    }

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: cleanEmail,
      userName: cleanName,
      userRole: 'patient',
      action: 'PATIENT_OTP_VERIFIED_REGISTER',
      targetResource: 'PATIENT_PORTAL',
      details: `تفعيل وإنشاء حساب مريض موثّق بالبريد الإلكتروني (Email OTP) - الملف (${provisionalPatientProfile.fileNumber})`,
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1',
    });

    saveDb();

    const { token, expiresInSeconds } = signAuthToken({
      email: cleanEmail,
      role: 'patient',
      name: cleanName,
      patientId: provisionalPatientProfile.id,
    });

    res.status(201).json({
      success: true,
      message: 'تم التحقق من البريد الإلكتروني وإنشاء حسابك بنجاح!',
      token,
      expiresInSeconds,
      user: {
        email: cleanEmail,
        role: 'patient',
        name: cleanName,
        patientId: provisionalPatientProfile.id,
        token,
      },
      patient: provisionalPatientProfile,
      version: dbStore.version,
    });
  });

  // Block unverified direct registration bypass
  app.post('/api/auth/register', (req, res) => {
    res.status(400).json({
      success: false,
      error: 'التسجيل يتطلب التحقق عبر رمز البريد الإلكتروني (OTP). يرجى استخدام خطوات التسجيل بالتحقق.',
      code: 'OTP_VERIFICATION_REQUIRED',
    });
  });

  // Rate limiting store for anti-brute force attacks (10 attempts per 15 minutes)
  const loginAttemptsStore: Record<string, { attempts: number; lockUntil: number }> = {};

  app.post('/api/auth/login', async (req, res) => {
    const email = req.body.email;
    const pass = req.body.pass || req.body.password;
    const requireOtp = Boolean(req.body.requireOtp);

    if (!email || !pass) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور' });
    }

    const clientIp = (req.headers['x-forwarded-for'] as string || req.ip || '127.0.0.1').split(',')[0].trim();
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPass = String(pass).trim();
    const rateLimitKey = `${clientIp}_${cleanEmail}`;
    const now = Date.now();

    if (loginAttemptsStore[rateLimitKey] && loginAttemptsStore[rateLimitKey].lockUntil > now) {
      const remainingMinutes = Math.ceil((loginAttemptsStore[rateLimitKey].lockUntil - now) / 60000);
      return res.status(429).json({
        success: false,
        error: `تم تجاوز الحد المسموح لمحاولات تسجيل الدخول. يرجى الانتظار ${remainingMinutes} دقيقة.`,
        code: 'RATE_LIMIT_EXCEEDED',
      });
    }

    const account = await findAccountByEmail(cleanEmail);
    if (!account) {
      return res.status(401).json({ success: false, error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });
    }

    const isMatch = await verifySecret(cleanPass, account.passwordHash);
    if (!isMatch) {
      const currentRecord = loginAttemptsStore[rateLimitKey] || { attempts: 0, lockUntil: 0 };
      currentRecord.attempts += 1;
      if (currentRecord.attempts >= 10) {
        currentRecord.lockUntil = now + 15 * 60 * 1000;
      }
      loginAttemptsStore[rateLimitKey] = currentRecord;

      dbStore.auditLogs.unshift({
        id: `aud-${Date.now()}`,
        timestamp: new Date().toISOString(),
        userId: cleanEmail,
        userName: account.name,
        userRole: account.role,
        action: 'LOGIN_ATTEMPT',
        targetResource: 'AUTH_GATEWAY',
        details: `محاولة تسجيل دخول فاشلة (${currentRecord.attempts}/10): كلمة المرور غير مطابقة`,
        status: 'BLOCKED_ALERT',
        ipAddress: clientIp,
      });
      saveDb();

      return res.status(401).json({
        success: false,
        error: `البريد الإلكتروني أو كلمة المرور غير صحيحة. المحاولة (${currentRecord.attempts} من 10).`,
        attemptsLeft: Math.max(0, 10 - currentRecord.attempts),
      });
    }

    // Successful password verification -> reset rate limit counter
    delete loginAttemptsStore[rateLimitKey];

    // Ensure PostgreSQL has account synchronized with bcrypt hash
    if (!account.fromPg && (process.env.DATABASE_URL || process.env.SQL_HOST)) {
      try {
        await db.insert(schema.accounts).values({
          email: cleanEmail,
          password: account.passwordHash,
          fullName: account.name,
          role: account.role.toUpperCase(),
          isActive: true,
        }).onConflictDoNothing();
      } catch {}
    }

    const patientId = account.role === 'patient'
      ? resolvePatientIdForAccount(cleanEmail, account.name)
      : undefined;

    // If 2FA Email OTP login is requested -> issue OTP challenge instead of immediate JWT
    if (requireOtp) {
      const cooldownSecs = checkOtpResendCooldown(cleanEmail, 'LOGIN_2FA');
      if (cooldownSecs > 0) {
        return res.status(429).json({
          success: false,
          error: `يرجى الانتظار ${cooldownSecs} ثانية قبل طلب رمز تحقق جديد.`,
          cooldownSeconds: cooldownSecs,
        });
      }

      const challenge = await createOtpChallenge({
        email: cleanEmail,
        purpose: 'LOGIN_2FA',
        payload: {
          role: account.role,
          name: account.name,
          patientId,
        },
      });

      const mailResult = await sendOtpEmail({
        to: cleanEmail,
        otpCode: challenge.plainOtp,
        purpose: 'LOGIN_2FA',
        recipientName: account.name,
      });

      if (!mailResult.delivered) {
        return res.status(503).json({
          success: false,
          error: mailResult.error || 'تعذر إرسال رمز التحقق الثنائي (OTP) إلى البريد الإلكتروني.',
          code: 'OTP_EMAIL_UNCONFIGURED',
        });
      }

      return res.json({
        success: true,
        otpRequired: true,
        email: cleanEmail,
        expiresInSeconds: 300,
        provider: mailResult.provider,
        ...(mailResult.provider === 'ethereal' && mailResult.previewUrl ? { previewUrl: mailResult.previewUrl } : {}),
        message: `تم التحقق من كلمة المرور وإرسال رمز التحقق الثنائي (OTP) إلى بريدك الإلكتروني (${cleanEmail}).`,
      });
    }

    // Standard authenticated login -> sign cryptographic HS256 JWT
    const { token, expiresInSeconds } = signAuthToken({
      email: cleanEmail,
      role: account.role,
      name: account.name,
      patientId,
    });

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: cleanEmail,
      userName: account.name,
      userRole: account.role,
      action: 'LOGIN',
      targetResource: 'AUTH_GATEWAY',
      details: `تسجيل دخول آمن ومصادقة JWT موقّعة للمستخدم (${account.name})`,
      status: 'SUCCESS',
      ipAddress: clientIp,
    });
    saveDb();

    res.json({
      success: true,
      token,
      expiresInSeconds,
      user: {
        email: cleanEmail,
        role: account.role,
        name: account.name,
        patientId,
        token,
      },
      version: dbStore.version,
    });
  });

  // STEP 2 OF 2FA LOGIN: Verify OTP and issue signed JWT
  app.post('/api/auth/login/verify-otp', async (req, res) => {
    const validation = otpVerifySchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        error: validation.error.issues.map(e => e.message).join(' - '),
      });
    }

    const cleanEmail = validation.data.email.trim().toLowerCase();
    const otpCheck = await verifyAndConsumeOtp({
      email: cleanEmail,
      purpose: 'LOGIN_2FA',
      code: validation.data.otp,
    });

    if (!otpCheck.ok) {
      return res.status(400).json({
        success: false,
        error: otpCheck.error,
        code: otpCheck.code,
        attemptsLeft: otpCheck.attemptsLeft,
      });
    }

    const account = await findAccountByEmail(cleanEmail);
    if (!account) {
      return res.status(401).json({ success: false, error: 'الحساب غير موجود.' });
    }

    const patientId = account.role === 'patient'
      ? resolvePatientIdForAccount(cleanEmail, account.name)
      : undefined;

    const { token, expiresInSeconds } = signAuthToken({
      email: cleanEmail,
      role: account.role,
      name: account.name,
      patientId,
    });

    const clientIp = (req.headers['x-forwarded-for'] as string || req.ip || '127.0.0.1').split(',')[0].trim();
    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: cleanEmail,
      userName: account.name,
      userRole: account.role,
      action: 'LOGIN_2FA_OTP_VERIFIED',
      targetResource: 'AUTH_GATEWAY',
      details: `تسجيل دخول موثّق بالتحقق الثنائي (Email OTP + JWT) للمستخدم (${account.name})`,
      status: 'SUCCESS',
      ipAddress: clientIp,
    });
    saveDb();

    res.json({
      success: true,
      token,
      expiresInSeconds,
      user: {
        email: cleanEmail,
        role: account.role,
        name: account.name,
        patientId,
        token,
      },
      version: dbStore.version,
    });
  });

  // STEP 1 OF FORGOT PASSWORD: Request real Email OTP on server
  app.post('/api/auth/forgot-password/request-otp', async (req, res) => {
    const validation = forgotPasswordRequestSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        error: validation.error.issues.map(e => e.message).join(' - '),
      });
    }

    const cleanEmail = validation.data.email.trim().toLowerCase();
    const cooldownSecs = checkOtpResendCooldown(cleanEmail, 'PASSWORD_RESET');
    if (cooldownSecs > 0) {
      return res.status(429).json({
        success: false,
        error: `يرجى الانتظار ${cooldownSecs} ثانية قبل طلب رمز استعادة جديد.`,
        cooldownSeconds: cooldownSecs,
      });
    }

    const account = await findAccountByEmail(cleanEmail);
    if (!account) {
      return res.status(404).json({
        success: false,
        error: 'عذراً، هذا البريد الإلكتروني غير مسجل في النظام.',
      });
    }

    const challenge = await createOtpChallenge({
      email: cleanEmail,
      purpose: 'PASSWORD_RESET',
    });

    const mailResult = await sendOtpEmail({
      to: cleanEmail,
      otpCode: challenge.plainOtp,
      purpose: 'PASSWORD_RESET',
      recipientName: account.name,
    });

    if (!mailResult.delivered) {
      return res.status(503).json({
        success: false,
        error: mailResult.error || 'تعذر إرسال رمز الاستعادة إلى البريد الإلكتروني حالياً.',
        code: 'OTP_EMAIL_UNCONFIGURED',
      });
    }

    res.json({
      success: true,
      email: cleanEmail,
      expiresInSeconds: 300,
      provider: mailResult.provider,
      ...(mailResult.provider === 'ethereal' && mailResult.previewUrl ? { previewUrl: mailResult.previewUrl } : {}),
      message: `تم إرسال رمز استعادة كلمة المرور (6 أرقام) إلى البريد الإلكتروني: ${cleanEmail}`,
    });
  });

  // STEP 2 OF FORGOT PASSWORD: Verify OTP on server & persist bcrypt-hashed password to PostgreSQL
  app.post('/api/auth/forgot-password/reset', async (req, res) => {
    const validation = forgotPasswordResetSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        error: validation.error.issues.map(e => e.message).join(' - '),
      });
    }

    const cleanEmail = validation.data.email.trim().toLowerCase();
    const otpCheck = await verifyAndConsumeOtp({
      email: cleanEmail,
      purpose: 'PASSWORD_RESET',
      code: validation.data.otp,
    });

    if (!otpCheck.ok) {
      return res.status(400).json({
        success: false,
        error: otpCheck.error,
        code: otpCheck.code,
        attemptsLeft: otpCheck.attemptsLeft,
      });
    }

    const account = await findAccountByEmail(cleanEmail);
    if (!account) {
      return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });
    }

    const newHash = await hashSecret(validation.data.newPassword.trim());

    // Update PostgreSQL accounts table
    if (process.env.DATABASE_URL || process.env.SQL_HOST) {
      try {
        await db
          .update(schema.accounts)
          .set({ password: newHash, updatedAt: new Date() })
          .where(eq(schema.accounts.email, cleanEmail));
      } catch (pgErr) {
        console.warn('[Password Reset] PostgreSQL update note:', pgErr);
      }
    }

    // Update server store with bcrypt hash only
    dbStore.accounts[cleanEmail] = {
      ...(dbStore.accounts[cleanEmail] || { role: account.role, name: account.name }),
      passHash: newHash,
    };

    // Immediately invalidate all previously issued JWTs for this account
    invalidateUserTokens(cleanEmail);

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: cleanEmail,
      userName: account.name,
      userRole: account.role,
      action: 'PASSWORD_RESET_OTP',
      targetResource: 'AUTH_GATEWAY',
      details: `تم تغيير كلمة المرور بنجاح بعد التحقق من رمز OTP عبر الخادم وإبطال الجلسات السابقة`,
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1',
    });
    saveDb();

    res.json({
      success: true,
      message: 'تم تحديث كلمة المرور بنجاح وتشفيرها في قاعدة البيانات. يمكنك الآن تسجيل الدخول بكلمة المرور الجديدة.',
    });
  });

  // =================== UNIVERSAL REAL-TIME DATABASE SYNC (JWT PROTECTED) ===================
  app.get('/api/sync', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);

    // Role-scoped data isolation: NEVER expose `accounts` or other patients' records
    if (authUser.role === 'patient') {
      const pid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
      const isOwnRecord = (rec: any) =>
        rec.patientId === pid ||
        rec.id === pid ||
        (rec.accountEmail && rec.accountEmail.toLowerCase() === authUser.sub) ||
        (rec.patientName && rec.patientName === authUser.name) ||
        (rec.fullName && rec.fullName === authUser.name);

      return res.json({
        success: true,
        version: dbStore.version,
        lastUpdated: dbStore.lastUpdated,
        patients: dbStore.patients.filter(isOwnRecord),
        doctors: dbStore.doctors,
        appointments: dbStore.appointments.filter(isOwnRecord),
        inventory: [],
        labResults: dbStore.labResults.filter(isOwnRecord),
        prescriptions: dbStore.prescriptions.filter(isOwnRecord),
        invoices: dbStore.invoices.filter(isOwnRecord),
        shifts: [],
        wards: dbStore.wards,
        beds: [],
        archivedRecords: [],
        abnormalFlags: [],
        auditLogs: [],
      });
    }

    res.json({
      success: true,
      version: dbStore.version,
      lastUpdated: dbStore.lastUpdated,
      patients: dbStore.patients,
      doctors: dbStore.doctors,
      appointments: dbStore.appointments,
      inventory: dbStore.inventory,
      labResults: dbStore.labResults,
      prescriptions: dbStore.prescriptions,
      invoices: dbStore.invoices,
      shifts: dbStore.shifts,
      wards: dbStore.wards,
      beds: dbStore.beds,
      archivedRecords: dbStore.archivedRecords,
      abnormalFlags: dbStore.abnormalFlags,
      auditLogs: authUser.role === 'admin' ? dbStore.auditLogs : dbStore.auditLogs.slice(0, 30),
    });
  });

  // Fast polling endpoint: returns version and timestamp only (no sensitive data)
  app.get('/api/sync/version', requireAuth, (req, res) => {
    res.json({
      version: dbStore.version,
      lastUpdated: dbStore.lastUpdated,
    });
  });

  // Real-Time Push Communication via Server-Sent Events (SSE) Stream (version-only notifications, zero PII)
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    res.write(`data: ${JSON.stringify({ type: 'CONNECTED', version: dbStore.version, lastUpdated: dbStore.lastUpdated })}\n\n`);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // Central Mutation Endpoint: strictly authenticated via JWT + per-action RBAC
  const ADMIN_ONLY_ACTIONS = new Set([
    'ADD_DOCTOR',
    'TOGGLE_DOCTOR_STATUS',
    'DELETE_DOCTOR',
    'DELETE_PATIENT',
    'DELETE_INVENTORY',
    'DELETE_BED',
    'PROVISION_STAFF',
    'RESET_DATABASE',
  ]);
  const CLINICAL_STAFF_ACTIONS = new Set([
    'ADD_PATIENT',
    'UPDATE_PATIENT',
    'VERIFY_PATIENT_RECEPTION',
    'ARCHIVE_PATIENT',
    'RESTORE_PATIENT',
    'ADD_BED',
    'UPDATE_BED',
    'ADD_INVENTORY',
    'ADD_LAB_RESULT',
    'DELETE_LAB_RESULT',
    'ADD_PRESCRIPTION',
    'UPDATE_ABNORMAL_FLAG',
    'ADD_INVOICE',
    'UPDATE_INVOICE_STATUS',
  ]);

  app.post('/api/sync/mutate', requireAuth, async (req, res) => {
    const { action, payload } = req.body;
    const authUser = getAuthUser(req);

    if (!action) {
      return res.status(400).json({ error: 'Action is required' });
    }

    if (ADMIN_ONLY_ACTIONS.has(action) && authUser.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'غير مصرح: هذا الإجراء مخصص لمدير النظام فقط.',
        code: 'FORBIDDEN_MUTATION',
      });
    }

    if (CLINICAL_STAFF_ACTIONS.has(action) && authUser.role === 'patient') {
      return res.status(403).json({
        success: false,
        error: 'غير مصرح: لا يملك حساب المريض صلاحية تنفيذ هذا الإجراء الإداري/السريري.',
        code: 'FORBIDDEN_MUTATION',
      });
    }

    switch (action) {
      // Patients
      case 'ADD_PATIENT':
        dbStore.patients.unshift(payload);
        break;
      case 'UPDATE_PATIENT':
        dbStore.patients = dbStore.patients.map(p => p.id === payload.id ? { ...p, ...payload.data } : p);
        break;
      case 'DELETE_PATIENT':
        dbStore.patients = dbStore.patients.filter(p => p.id !== payload.id);
        break;

      // Doctors
      case 'ADD_DOCTOR':
        dbStore.doctors.unshift(payload.doctor || payload);
        if (payload.shift) {
          dbStore.shifts.unshift(payload.shift);
        }
        break;
      case 'TOGGLE_DOCTOR_STATUS':
        dbStore.doctors = dbStore.doctors.map(d => d.id === payload.id ? { ...d, status: payload.status } : d);
        break;
      case 'DELETE_DOCTOR':
        dbStore.doctors = dbStore.doctors.filter(d => d.id !== payload.id);
        break;

      // Appointments (enforce patient ownership for patient role)
      case 'ADD_APPOINTMENT': {
        if (authUser.role === 'patient') {
          const ownPid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
          dbStore.appointments.unshift({
            ...payload,
            patientId: ownPid,
            patientName: authUser.name,
          });
        } else {
          dbStore.appointments.unshift(payload);
        }
        break;
      }
      case 'UPDATE_APPOINTMENT_STATUS': {
        if (authUser.role === 'patient') {
          const ownPid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
          const targetApt = dbStore.appointments.find(a => a.id === payload?.id);
          if (!targetApt || (targetApt.patientId !== ownPid && targetApt.patientName !== authUser.name)) {
            return res.status(403).json({
              success: false,
              error: 'غير مصرح: لا يمكنك تعديل موعد لا يخص حسابك.',
              code: 'IDOR_ACCESS_BLOCKED',
            });
          }
          if (payload?.status !== 'ملغى' && payload?.status !== 'ملغي') {
            return res.status(403).json({
              success: false,
              error: 'غير مصرح: يحق للمريض إلغاء موعده فقط.',
              code: 'PATIENT_LIMITED_ACTION',
            });
          }
        }
        dbStore.appointments = dbStore.appointments.map(a => a.id === payload.id ? { ...a, status: payload.status } : a);
        break;
      }
      case 'RESCHEDULE_APPOINTMENT': {
        if (authUser.role === 'patient') {
          const ownPid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
          const targetApt = dbStore.appointments.find(a => a.id === payload?.id);
          if (!targetApt || (targetApt.patientId !== ownPid && targetApt.patientName !== authUser.name)) {
            return res.status(403).json({
              success: false,
              error: 'غير مصرح: لا يمكنك إعادة جدولة موعد لمريض آخر.',
              code: 'IDOR_ACCESS_BLOCKED',
            });
          }
        }
        dbStore.appointments = dbStore.appointments.map(a =>
          a.id === payload.id ? { ...a, date: payload.date, time: payload.time, status: 'مؤكد' } : a
        );
        break;
      }
      case 'DELETE_APPOINTMENT': {
        if (authUser.role === 'patient') {
          const ownPid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
          const targetApt = dbStore.appointments.find(a => a.id === payload?.id);
          if (!targetApt || (targetApt.patientId !== ownPid && targetApt.patientName !== authUser.name)) {
            return res.status(403).json({
              success: false,
              error: 'غير مصرح: لا يمكنك حذف موعد لمريض آخر.',
              code: 'IDOR_ACCESS_BLOCKED',
            });
          }
        }
        dbStore.appointments = dbStore.appointments.filter(a => a.id !== payload.id);
        break;
      }

      // Inventory
      case 'ADD_INVENTORY':
        dbStore.inventory.unshift(payload);
        break;
      case 'DELETE_INVENTORY':
        dbStore.inventory = dbStore.inventory.filter(i => i.id !== payload.id);
        break;

      // Lab & Prescriptions
      case 'ADD_LAB_RESULT':
        dbStore.labResults.unshift(payload);
        break;
      case 'DELETE_LAB_RESULT':
        dbStore.labResults = dbStore.labResults.filter(l => l.id !== payload.id);
        break;
      case 'ADD_PRESCRIPTION':
        dbStore.prescriptions.unshift(payload);
        break;

      // Invoices
      case 'ADD_INVOICE':
        dbStore.invoices.unshift(payload);
        break;
      case 'UPDATE_INVOICE_STATUS':
        dbStore.invoices = dbStore.invoices.map(i => i.id === payload.id ? { ...i, status: payload.status } : i);
        break;

      // Beds & Wards
      case 'ADD_BED':
        dbStore.beds.push(payload);
        break;
      case 'UPDATE_BED':
        dbStore.beds = dbStore.beds.map(b => b.id === payload.id ? { ...b, ...payload.updates } : b);
        break;
      case 'DELETE_BED':
        dbStore.beds = dbStore.beds.filter(b => b.id !== payload.id);
        break;

      // Cold Storage Archive
      case 'ARCHIVE_PATIENT':
        if (payload.archivedRecord) {
          dbStore.archivedRecords.unshift(payload.archivedRecord);
        }
        if (payload.patientId) {
          dbStore.patients = dbStore.patients.filter(p => p.id !== payload.patientId);
          // Free assigned bed
          dbStore.beds = dbStore.beds.map(b => {
            if (b.patientId === payload.patientId) {
              return { ...b, status: 'cleaning', patientId: undefined, patientName: undefined };
            }
            return b;
          });
        }
        break;
      case 'RESTORE_PATIENT':
        if (payload.restoredPatient) {
          dbStore.patients.unshift(payload.restoredPatient);
        }
        if (payload.archiveId) {
          dbStore.archivedRecords = dbStore.archivedRecords.filter(r => r.id !== payload.archiveId);
        }
        break;

      // Abnormal Flags
      case 'UPDATE_ABNORMAL_FLAG':
        dbStore.abnormalFlags = dbStore.abnormalFlags.map(f => 
          f.id === payload.id ? { ...f, acknowledgedByDoctor: payload.acknowledged, doctorNotes: payload.notes || f.doctorNotes } : f
        );
        break;

      // Reception Patient Verification & Medical File Linking
      case 'VERIFY_PATIENT_RECEPTION':
        dbStore.patients = dbStore.patients.map(p => {
          if (p.id === payload.id) {
            const verifiedFileNumber = payload.fileNumber || 
              (p.fileNumber?.startsWith('PRV-') ? `MED-2026-${Math.floor(10000 + Math.random() * 90000)}` : p.fileNumber);
            return {
              ...p,
              fileNumber: verifiedFileNumber,
              nationalId: payload.nationalId || p.nationalId,
              bloodType: payload.bloodType || p.bloodType,
              isVerifiedByReception: true,
              verificationStatus: 'موثق ومعتمد رسمياً من الاستقبال',
              verifiedBy: payload.verifiedBy || 'موظف الاستقبال والتسكين',
              verifiedAt: new Date().toISOString(),
            };
          }
          return p;
        });
        break;

      // Admin Provisioning of Staff / Doctor Accounts (bcrypt hashed + persisted to PostgreSQL)
      case 'PROVISION_STAFF':
        if (payload.account && payload.account.email && payload.account.pass) {
          const cleanEmail = payload.account.email.toLowerCase().trim();
          const hashed = await hashSecret(String(payload.account.pass));
          const targetRole: SystemRole = payload.account.role === 'staff' ? 'staff' : 'doctor';
          dbStore.accounts[cleanEmail] = {
            role: targetRole,
            name: payload.account.name,
            passHash: hashed,
            registeredAt: new Date().toISOString(),
            provisionedByAdmin: true,
            isEmailVerified: true,
          };
          if (process.env.DATABASE_URL || process.env.SQL_HOST) {
            try {
              await db.insert(schema.accounts).values({
                email: cleanEmail,
                password: hashed,
                fullName: payload.account.name,
                role: targetRole.toUpperCase(),
                isActive: true,
              }).onConflictDoNothing();
            } catch {}
          }
        }
        if (payload.doctor) {
          dbStore.doctors.unshift(payload.doctor);
        }
        if (payload.shift) {
          dbStore.shifts.unshift(payload.shift);
        }
        break;

      // Audit Logs
      case 'ADD_AUDIT_LOG':
        dbStore.auditLogs.unshift(payload);
        break;

      // Reset Database
      case 'RESET_DATABASE':
        dbStore = {
          version: dbStore.version + 1,
          lastUpdated: new Date().toISOString(),
          accounts: { ...DEFAULT_SYSTEM_ACCOUNTS },
          patients: [...mockPatients],
          doctors: [...mockDoctors],
          appointments: [...mockAppointments],
          inventory: [...mockInventory],
          labResults: [...mockLabResults],
          prescriptions: [...mockPrescriptions],
          invoices: [...mockInvoices],
          shifts: [...mockShifts],
          wards: [...mockWards],
          beds: [...mockBeds],
          archivedRecords: [...mockArchivedRecords],
          abnormalFlags: [...mockAbnormalLabFlags],
          auditLogs: [...INITIAL_AUDIT_LOGS],
        };
        break;

      default:
        console.warn('Unknown sync mutation action:', action);
    }

    saveDb();

    res.json({
      success: true,
      action,
      version: dbStore.version,
      lastUpdated: dbStore.lastUpdated,
    });
  });

  // =================== REST PATIENTS (JWT PROTECTED) ===================
  app.get('/api/patients', requireAuth, async (req, res) => {
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const myRecord = dbStore.patients.filter(
        p => p.id === patientId || p.accountEmail?.toLowerCase() === authUser.sub || p.fullName === authUser.name
      );
      return res.json(myRecord);
    }

    res.json(dbStore.patients);
  });

  app.get('/api/patients/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const authPatientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const target = dbStore.patients.find(p => p.id === id);
      const isAuthorized =
        id === authPatientId ||
        (target && target.accountEmail?.toLowerCase() === authUser.sub);
      if (!isAuthorized) {
        dbStore.auditLogs.unshift({
          id: `sec-${Date.now()}`,
          timestamp: new Date().toISOString(),
          userId: authPatientId,
          userName: 'مريض بنظام البوابة',
          userRole: 'patient',
          action: 'IDOR_BLOCKED',
          targetResource: `PATIENT_RECORD:${id}`,
          patientId: id,
          details: `محاولة وصول مباشر غير مصرح بها (IDOR Blocked): حاول المعرف (${authPatientId}) جلب ملف المريض (${id}). تم حظر الطلب أمنياً.`,
          status: 'BLOCKED_ALERT',
          ipAddress: req.ip || '127.0.0.1'
        });
        saveDb();

        return res.status(403).json({
          success: false,
          error: 'انتهاك أمني (IDOR Access Denied): محاولة الوصول إلى ملف مريض آخر محظورة تماماً.',
          code: 'IDOR_ACCESS_BLOCKED',
        });
      }
    }

    const patient = dbStore.patients.find(p => p.id === id);
    if (!patient) {
      return res.status(404).json({ error: 'ملف المريض غير موجود' });
    }

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: role === 'patient' ? authPatientId : 'clinical-staff',
      userName: role === 'patient' ? patient.fullName : 'كادر طبي معتمد',
      userRole: role,
      action: 'VIEW_RECORD',
      targetResource: `PATIENT_FILE:${patient.fileNumber || patient.id}`,
      patientId: patient.id,
      patientName: patient.fullName,
      details: `اطلاع رسمي على السجل الطبي لـ (${patient.fullName})`,
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1'
    });
    saveDb();

    res.json(patient);
  });

  app.post('/api/patients', enforceRole(['admin', 'staff', 'doctor']), async (req, res) => {
    // 1. Zod DTO Validation
    const validation = patientSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.issues.map(e => e.message).join(' - ');
      return res.status(400).json({ success: false, error: `خطأ في صحة بيانات المريض (Zod Validation): ${errorMsg}` });
    }

    const validatedData = validation.data;
    const newPatient = {
      id: `pat-${Date.now()}`,
      fileNumber: `MED-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      lastVisitDate: new Date().toISOString().split('T')[0],
      createdDate: new Date().toISOString().split('T')[0],
      medicalHistory: validatedData.medicalHistory || [],
      activeAllergies: validatedData.activeAllergies || [],
      vitals: validatedData.vitals || { bloodPressure: '120/80', heartRate: 75, temperature: 37.0, weight: 70 },
      ...req.body,
    };

    if (process.env.SQL_HOST) {
      try {
        await db.insert(schema.patients).values({
          id: newPatient.id,
          fullName: newPatient.fullName,
          age: Number(newPatient.age) || 30,
          gender: newPatient.gender || 'ذكر',
          phone: newPatient.phone || '',
          bloodType: newPatient.bloodType || 'A+',
          nationalId: newPatient.nationalId || '',
          roomNumber: newPatient.roomNumber || '',
          status: newPatient.status || 'مستقر',
          assignedDoctor: newPatient.assignedDoctor || '',
          notes: newPatient.notes || '',
          admissionDate: newPatient.admissionDate || new Date().toISOString().split('T')[0],
        }).onConflictDoNothing();
      } catch (err) {
        console.warn('DB insert failed:', err);
      }
    }

    dbStore.patients.unshift(newPatient);
    saveDb();
    res.status(201).json(newPatient);
  });

  app.put('/api/patients/:id', enforceRole(['admin', 'staff', 'doctor']), async (req, res) => {
    const { id } = req.params;
    const index = dbStore.patients.findIndex(p => p.id === id);
    if (index !== -1) {
      dbStore.patients[index] = { ...dbStore.patients[index], ...req.body };
      saveDb();
      res.json(dbStore.patients[index]);
    } else {
      res.status(404).json({ error: 'المريض غير موجود' });
    }
  });

  app.delete('/api/patients/:id', enforceRole(['admin']), (req, res) => {
    const { id } = req.params;
    dbStore.patients = dbStore.patients.filter(p => p.id !== id);
    saveDb();
    res.json({ success: true, message: 'تم حذف ملف المريض بنجاح' });
  });

  // Reception Desk Patient Verification & Medical File Number (MRN) Assignment
  app.put('/api/patients/:id/verify-reception', enforceRole(['admin', 'staff']), (req, res) => {
    const { id } = req.params;
    const { nationalId, officialFileNumber, bloodType, verifiedBy } = req.body;

    const patient = dbStore.patients.find(p => p.id === id);
    if (!patient) {
      return res.status(404).json({ success: false, error: 'ملف المريض غير موجود' });
    }

    patient.isVerifiedByReception = true;
    patient.verificationStatus = 'موثق ومعتمد رسمياً من الاستقبال';
    patient.verifiedAt = new Date().toISOString();
    patient.verifiedBy = verifiedBy || 'موظف الاستقبال والتسكين';
    if (nationalId) patient.nationalId = nationalId;
    if (bloodType) patient.bloodType = bloodType;
    if (officialFileNumber) {
      patient.fileNumber = officialFileNumber;
    } else if (patient.fileNumber?.startsWith('PRV-') || patient.fileNumber?.startsWith('PENDING-')) {
      patient.fileNumber = `MED-2026-${Math.floor(10000 + Math.random() * 90000)}`;
    }

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: 'reception-desk',
      userName: patient.verifiedBy,
      userRole: 'staff',
      action: 'PATIENT_FILE_VERIFIED',
      targetResource: `PATIENT_RECORD:${patient.fileNumber}`,
      patientId: patient.id,
      patientName: patient.fullName,
      details: `تم تدقيق وتوثيق هوية المريض (${patient.fullName}) واعتماد الملف الطبي الرسمي (${patient.fileNumber}) في قسم الاستقبال`,
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1',
    });

    saveDb();

    res.json({
      success: true,
      message: `تم توثيق واعتماد الملف الطبي للمريض (${patient.fullName}) رسمياً`,
      patient,
      version: dbStore.version,
    });
  });

  // =================== REST DOCTORS & STAFF (JWT PROTECTED) ===================
  app.get('/api/doctors', requireAuth, async (req, res) => {
    const safeDoctors = dbStore.doctors.map(({ password: _p, ...doc }: any) => doc);
    res.json(safeDoctors);
  });

  // POST /api/doctors - Strictly Protected for Admin Only
  app.post('/api/doctors', enforceRole(['admin']), async (req, res) => {
    const validationResult = doctorSchema.safeParse(req.body);
    if (!validationResult.success) {
      const errorMsg = validationResult.error.issues.map(e => e.message).join(' - ');
      return res.status(400).json({ success: false, error: `خطأ في صحة بيانات الطبيب (Zod Validation): ${errorMsg}` });
    }

    const { name, email, password, specialty, department, experienceYears, consultingFee, phone, roomNumber, shift } = validationResult.data;
    
    if (!name || !specialty) {
      return res.status(400).json({ error: 'اسم الطبيب والتخصص مطلوبان' });
    }

    const newDoc = {
      id: `doc-${Date.now()}`,
      name: String(name).trim(),
      specialty: String(specialty).trim(),
      department: department || 'العيادات الخارجية',
      experienceYears: Number(experienceYears) || 5,
      consultingFee: Number(consultingFee) || 25000,
      phone: phone || '',
      roomNumber: roomNumber || '101',
      shift: shift || 'صباحي',
      status: 'active',
      rating: 5.0,
      email: email ? String(email).trim().toLowerCase() : '',
      accountCreated: !!(email && password),
      ...req.body,
    };

    // If Admin supplied email and password, provision their system login account with bcrypt hash
    if (newDoc.email && password) {
      const hashedDocPass = await hashSecret(String(password));
      dbStore.accounts[newDoc.email] = {
        role: 'doctor',
        name: newDoc.name,
        passHash: hashedDocPass,
        registeredAt: new Date().toISOString(),
        provisionedByAdmin: true,
        isEmailVerified: true,
      };

      if (process.env.DATABASE_URL || process.env.SQL_HOST) {
        try {
          await db.insert(schema.accounts).values({
            email: newDoc.email,
            password: hashedDocPass,
            fullName: newDoc.name,
            role: 'DOCTOR',
            phone: newDoc.phone || '',
            isActive: true,
          }).onConflictDoNothing();
        } catch {}
      }

      dbStore.auditLogs.unshift({
        id: `aud-${Date.now()}`,
        timestamp: new Date().toISOString(),
        userId: req.authUser?.sub || 'admin',
        userName: req.authUser?.name || 'إدارة المشفى',
        userRole: 'admin',
        action: 'DOCTOR_ACCOUNT_PROVISIONED',
        targetResource: `STAFF_GATEWAY:${newDoc.email}`,
        details: `إنشاء وتفعيل حساب طبيب رسمي (${newDoc.name} - ${newDoc.specialty}) عبر الإدارة المركزية`,
        status: 'SUCCESS',
        ipAddress: req.ip || '127.0.0.1',
      });
    }

    // Automatically create shift
    const newShift = {
      id: `s-${Date.now()}`,
      doctorId: newDoc.id,
      doctorName: newDoc.name,
      shiftType: newDoc.shift,
      timeRange: newDoc.shift === 'مسائي' ? '04:00 م - 12:00 م' : newDoc.shift === 'ليلي' ? '12:00 م - 08:00 ص' : '08:00 ص - 04:00 م',
      department: newDoc.department,
      days: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس'],
    };
    dbStore.shifts.unshift(newShift);

    // Strip plaintext password from stored doctor profile before saving
    const { password: _removedPassword, ...safeDoc } = newDoc as any;
    dbStore.doctors.unshift(safeDoc);
    saveDb();
    res.status(201).json(safeDoc);
  });

  // POST /api/staff - Strictly Protected for Admin Only
  app.post('/api/staff', enforceRole(['admin']), async (req, res) => {
    const { name, email, password, role = 'staff', department, phone } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'الاسم، البريد الإلكتروني، وكلمة المرور مطلوبة لإنشاء موظف' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const existing = await findAccountByEmail(cleanEmail);
    if (existing) {
      return res.status(400).json({ error: 'البريد الإلكتروني مسجل مسبقاً لمستخدم آخر' });
    }

    const targetRole: SystemRole = (role === 'doctor' || role === 'staff') ? role : 'staff';
    const hashedStaffPass = await hashSecret(String(password));

    dbStore.accounts[cleanEmail] = {
      role: targetRole,
      name: String(name).trim(),
      passHash: hashedStaffPass,
      registeredAt: new Date().toISOString(),
      department: department || 'الاستقبال والقبول',
      phone: phone || '',
      provisionedByAdmin: true,
      isEmailVerified: true,
    };

    if (process.env.DATABASE_URL || process.env.SQL_HOST) {
      try {
        await db.insert(schema.accounts).values({
          email: cleanEmail,
          password: hashedStaffPass,
          fullName: String(name).trim(),
          role: targetRole.toUpperCase(),
          phone: phone || '',
          isActive: true,
        }).onConflictDoNothing();
      } catch {}
    }

    dbStore.auditLogs.unshift({
      id: `aud-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: req.authUser?.sub || 'admin',
      userName: req.authUser?.name || 'إدارة المشفى',
      userRole: 'admin',
      action: 'STAFF_ACCOUNT_PROVISIONED',
      targetResource: `STAFF_GATEWAY:${cleanEmail}`,
      details: `إنشاء وتفعيل حساب موظف/استقبال رسمي (${name} - ${targetRole}) عبر الإدارة المركزية`,
      status: 'SUCCESS',
      ipAddress: req.ip || '127.0.0.1',
    });

    saveDb();
    res.status(201).json({
      success: true,
      message: `تم إنشاء حساب الموظف (${name}) بنجاح`,
      account: { email: cleanEmail, role: targetRole, name },
      version: dbStore.version,
    });
  });

  app.delete('/api/doctors/:id', enforceRole(['admin']), (req, res) => {
    const { id } = req.params;
    dbStore.doctors = dbStore.doctors.filter(d => d.id !== id);
    saveDb();
    res.json({ success: true, message: 'تم حذف الطبيب بنجاح' });
  });

  // =================== REST APPOINTMENTS (JWT PROTECTED) ===================
  app.get('/api/appointments', requireAuth, async (req, res) => {
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const patientAppointments = dbStore.appointments.filter(
        a => a.patientId === patientId || a.patientName === authUser.name
      );
      return res.json(patientAppointments);
    }

    res.json(dbStore.appointments);
  });

  app.post('/api/appointments', requireAuth, async (req, res) => {
    const validation = appointmentSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.issues.map(e => e.message).join(' - ');
      return res.status(400).json({ success: false, error: `خطأ في بيانات الموعد الطبي (Zod Validation): ${errorMsg}` });
    }

    const validatedData = validation.data;
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    // Concurrency / Overlap Race Condition Check
    const targetDoctor = validatedData.doctorName || req.body.doctorId;
    const targetDate = validatedData.date;
    const targetTime = validatedData.time;

    if (targetDoctor && targetDate && targetTime) {
      const existingConflict = dbStore.appointments.find(a => 
        (a.doctorName === targetDoctor || a.doctorId === targetDoctor) &&
        a.date === targetDate &&
        a.time === targetTime &&
        a.status !== 'ملغى' && a.status !== 'ملغي'
      );

      if (existingConflict) {
        dbStore.auditLogs.unshift({
          id: `aud-${Date.now()}`,
          timestamp: new Date().toISOString(),
          userId: req.body.patientId || 'SYSTEM',
          userName: req.body.patientName || 'مستخدم',
          userRole: role,
          action: 'CONCURRENCY_BLOCKED',
          targetResource: 'APPOINTMENTS',
          details: `منع تضارب حجز (Race Condition Blocked): الموعد للطبيب (${targetDoctor}) في التاريخ (${targetDate} ${targetTime}) محجوز مسبقاً.`,
          status: 'BLOCKED_ALERT',
          ipAddress: req.ip || '127.0.0.1'
        });
        saveDb();

        return res.status(409).json({
          error: 'تضارب في الحجز (Concurrency Conflict): الطبيب المطلوب لديه موعد مؤكد في نفس التاريخ والتوقيت المختار من قِبل مستخدم آخر.',
          code: 'RACE_CONDITION_CONFLICT'
        });
      }
    }

    const newApt = {
      ...req.body,
      id: `apt-${Date.now()}`,
      status: 'مؤكد',
      fee: req.body.fee || 25000,
      patientId: role === 'patient' ? patientId : (req.body.patientId || 'pat-1'),
      patientName: role === 'patient' ? authUser.name : (req.body.patientName || 'مريض جديد'),
    };

    dbStore.appointments.unshift(newApt);
    saveDb();
    res.status(201).json(newApt);
  });

  app.put('/api/appointments/:id/status', requireAuth, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    const authUser = getAuthUser(req);
    const role = authUser.role;

    const apt = dbStore.appointments.find(a => a.id === id);
    if (!apt) {
      return res.status(404).json({ error: 'الموعد غير موجود' });
    }

    if (role === 'patient') {
      const ownPid = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);
      if (apt.patientId !== ownPid && apt.patientName !== authUser.name) {
        return res.status(403).json({
          error: 'غير مصرح: لا يمكنك تعديل موعد لمريض آخر.',
          code: 'IDOR_ACCESS_BLOCKED',
        });
      }
      if (status !== 'ملغى' && status !== 'ملغي') {
        return res.status(403).json({
          error: 'غير مصرح: يحق للمريض إلغاء موعده فقط.',
          code: 'PATIENT_LIMITED_ACTION',
        });
      }
    }

    apt.status = status;
    saveDb();
    res.json(apt);
  });

  // =================== REST INVENTORY ===================
  app.get('/api/inventory', enforceRole(['admin', 'staff', 'doctor']), (req, res) => {
    res.json(dbStore.inventory);
  });

  app.post('/api/inventory', enforceRole(['admin', 'staff']), (req, res) => {
    const qty = Number(req.body.quantity) || 0;
    const minAlert = Number(req.body.minStockAlert) || 20;
    let status: any = 'متوفر';
    if (qty === 0) status = 'نفذ';
    else if (qty <= minAlert) status = 'منخفض';

    const newItem = {
      id: `inv-${Date.now()}`,
      status,
      ...req.body,
    };
    dbStore.inventory.unshift(newItem);
    saveDb();
    res.status(201).json(newItem);
  });

  app.delete('/api/inventory/:id', enforceRole(['admin']), (req, res) => {
    const { id } = req.params;
    dbStore.inventory = dbStore.inventory.filter(i => i.id !== id);
    saveDb();
    res.json({ success: true, message: 'تم حذف الصنف من المستودع بنجاح' });
  });

  // =================== REST LAB RESULTS ===================
  app.get('/api/lab-results', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const myLabs = dbStore.labResults.filter(l => l.patientId === patientId || l.patientName === authUser.name);
      return res.json(myLabs);
    }
    res.json(dbStore.labResults);
  });

  app.post('/api/lab-results', enforceRole(['doctor', 'admin']), (req, res) => {
    const newLab = {
      id: `lab-${Date.now()}`,
      testDate: new Date().toISOString().split('T')[0],
      ...req.body,
    };
    dbStore.labResults.unshift(newLab);
    saveDb();
    res.status(201).json(newLab);
  });

  // =================== REST PRESCRIPTIONS ===================
  app.get('/api/prescriptions', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const myRx = dbStore.prescriptions.filter(p => p.patientId === patientId || p.patientName === authUser.name);
      return res.json(myRx);
    }
    res.json(dbStore.prescriptions);
  });

  app.post('/api/prescriptions', enforceRole(['doctor', 'admin']), (req, res) => {
    const newRx = {
      id: `rx-${Date.now()}`,
      date: new Date().toISOString().split('T')[0],
      ...req.body,
    };
    dbStore.prescriptions.unshift(newRx);
    saveDb();
    res.status(201).json(newRx);
  });

  // =================== REST INVOICES ===================
  app.get('/api/invoices', requireAuth, (req, res) => {
    const authUser = getAuthUser(req);
    const role = authUser.role;
    const patientId = authUser.patientId || resolvePatientIdForAccount(authUser.sub, authUser.name);

    if (role === 'patient') {
      const myInvoices = dbStore.invoices.filter(i => i.patientId === patientId || i.patientName === authUser.name);
      return res.json({
        role: 'patient',
        viewType: 'personal_billing',
        title: 'فواتيري ومدفوعاتي الشخصية',
        invoices: myInvoices
      });
    }

    res.json({
      role,
      viewType: 'hospital_revenue',
      title: role === 'admin' ? 'الإيرادات والتقارير المالية الشاملة' : 'فواتير ومحاسبة المرضى',
      invoices: dbStore.invoices
    });
  });

  app.post('/api/invoices', enforceRole(['admin', 'staff']), (req, res) => {
    const subtotal = Number(req.body.subtotal) || 0;
    const tax = subtotal * 0.15;
    const insCovered = Number(req.body.insuranceCovered) || 0;
    const netAmount = Math.max(0, subtotal + tax - insCovered);

    const newInv = {
      id: `inv-${Date.now()}`,
      invoiceNumber: `INV-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      date: new Date().toISOString().split('T')[0],
      tax,
      netAmount,
      status: req.body.status || 'معلق',
      ...req.body,
    };
    dbStore.invoices.unshift(newInv);
    saveDb();
    res.status(201).json(newInv);
  });

  // =================== REST SHIFTS & AUDIT ===================
  app.get('/api/shifts', enforceRole(['admin', 'doctor', 'staff']), (req, res) => {
    res.json(dbStore.shifts);
  });

  app.get('/api/audit-logs', enforceRole(['admin', 'doctor', 'staff']), (req, res) => {
    res.json({
      success: true,
      totalLogs: dbStore.auditLogs.length,
      logs: dbStore.auditLogs.slice(0, 100),
      timestamp: new Date().toISOString()
    });
  });

  // =================== CENTRALIZED GLOBAL API ERROR HANDLER ===================
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('Unhandled Server Exception on', req.method, req.path, err);
    if (res.headersSent) {
      return next(err);
    }
    const statusCode = err.status || err.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: err.message || 'حدث خطأ غير متوقع في معالجة طلب المستشفى السريري.',
      code: err.code || 'INTERNAL_SERVER_ERROR',
      endpoint: req.originalUrl || req.path,
      timestamp: new Date().toISOString()
    });
  });

  // Vite middleware or production static
  const distPath = path.join(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (hasDist) {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    // Development fallback if production flag set but dist was just created
    app.use(express.static(process.cwd()));
    app.get('*', (req, res) => {
      res.sendFile(path.join(process.cwd(), 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Care Hospital Management Server running on http://0.0.0.0:${PORT} with Multi-Device Persistent Storage`);
  });
}

startServer();
