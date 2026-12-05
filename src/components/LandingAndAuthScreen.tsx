import React, { useState, useEffect } from 'react';
import { HospitalLogo } from './HospitalLogo';
import {
  LogIn,
  ShieldCheck,
  Mail,
  Lock,
  User as UserIcon,
  Pill,
  Home,
  AlertCircle,
  KeyRound,
  CheckCircle2,
  ArrowRight,
  RefreshCw,
  Eye,
  EyeOff,
  Send,
  Stethoscope,
  Bed,
  FileText,
  PhoneCall,
  FlaskConical,
  ExternalLink,
} from 'lucide-react';
import { UserRole } from '../types';
import { sanitizeInput, normalizeDigits } from '../utils/security';
import { hospitalApi } from '../services/api';

export interface AuthSessionPayload {
  role: UserRole;
  name: string;
  email: string;
  token: string;
  patientId?: string;
}

interface LandingAndAuthScreenProps {
  onLogin: (session: AuthSessionPayload) => void;
}

export const LandingAndAuthScreen: React.FC<LandingAndAuthScreenProps> = ({
  onLogin,
}) => {
  const [activeTab, setActiveTab] = useState<'landing' | 'login' | 'register' | 'forgot'>('login');

  // Shared form fields
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [phone, setPhone] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Feedback & loading
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Real Server-Side Email OTP states
  const [requireLoginOtp, setRequireLoginOtp] = useState(false);
  const [loginStep, setLoginStep] = useState<1 | 2>(1);
  const [loginOtpCode, setLoginOtpCode] = useState('');

  const [registerStep, setRegisterStep] = useState<1 | 2>(1);
  const [registerOtpCode, setRegisterOtpCode] = useState('');

  const [resetEmail, setResetEmail] = useState('');
  const [resetStep, setResetStep] = useState<1 | 2>(1);
  const [resetOtpCode, setResetOtpCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const [resendCooldown, setResendCooldown] = useState(0);
  const [devPreviewUrl, setDevPreviewUrl] = useState<string | null>(null);

  // Countdown timer for OTP resend cooldown
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const validateEmail = (emailStr: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailStr.trim());

  const extractError = (err: any, fallback: string) => {
    return err?.response?.data?.error || err?.message || fallback;
  };

  const resetMessages = () => {
    setErrorMessage('');
    setSuccessMessage('');
    setDevPreviewUrl(null);
  };

  const handleSwitchToRegister = () => {
    setActiveTab('register');
    setRegisterStep(1);
    setRegisterOtpCode('');
    setEmail('');
    setFullName('');
    setPassword('');
    setPhone('');
    setNationalId('');
    resetMessages();
  };

  const handleSwitchToLogin = () => {
    setActiveTab('login');
    setLoginStep(1);
    setLoginOtpCode('');
    setPassword('');
    resetMessages();
  };

  const handleSwitchToForgot = () => {
    setActiveTab('forgot');
    setResetStep(1);
    setResetEmail(email || '');
    setResetOtpCode('');
    setNewPassword('');
    setConfirmPassword('');
    resetMessages();
  };

  // ==================== 1. LOGIN (STEP 1 & OPTIONAL 2FA OTP STEP 2) ====================
  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanEmail = sanitizeInput(email).trim().toLowerCase();
    const cleanPass = normalizeDigits(password).trim();

    if (!validateEmail(cleanEmail)) {
      setErrorMessage('يرجى إدخال بريد إلكتروني صحيح ومعتمد.');
      return;
    }

    if (loginStep === 1) {
      if (cleanPass.length < 4) {
        setErrorMessage('كلمة المرور يجب أن تتكون من 4 خانات على الأقل.');
        return;
      }

      setIsSubmitting(true);
      try {
        const res = await hospitalApi.login({
          email: cleanEmail,
          pass: cleanPass,
          requireOtp: requireLoginOtp,
        });

        if (res?.success && res?.otpRequired) {
          setLoginStep(2);
          setLoginOtpCode('');
          setResendCooldown(45);
          setDevPreviewUrl(res.previewUrl || null);
          setSuccessMessage(res.message || `تم إرسال رمز التحقق الثنائي (OTP) إلى: ${cleanEmail}`);
          return;
        }

        const token = res?.token || res?.user?.token;
        if (res?.success && res?.user && token) {
          onLogin({
            role: res.user.role,
            name: res.user.name || cleanEmail,
            email: res.user.email || cleanEmail,
            token,
            patientId: res.user.patientId,
          });
          return;
        }

        setErrorMessage(res?.error || 'فشل تسجيل الدخول. يرجى التحقق من البريد وكلمة المرور.');
      } catch (err: any) {
        setErrorMessage(extractError(err, 'تعذر إتمام تسجيل الدخول. يرجى التحقق من البيانات والمحاولة مجدداً.'));
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Step 2: Verify 2FA Email OTP
    const cleanOtp = normalizeDigits(loginOtpCode).replace(/\D/g, '');
    if (cleanOtp.length !== 6) {
      setErrorMessage('يرجى إدخال رمز التحقق المكون من 6 أرقام.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await hospitalApi.verifyLoginOtp({ email: cleanEmail, otp: cleanOtp });
      const token = res?.token || res?.user?.token;
      if (res?.success && res?.user && token) {
        onLogin({
          role: res.user.role,
          name: res.user.name || cleanEmail,
          email: res.user.email || cleanEmail,
          token,
          patientId: res.user.patientId,
        });
        return;
      }
      setErrorMessage(res?.error || 'رمز التحقق غير صحيح أو منتهي الصلاحية.');
    } catch (err: any) {
      setErrorMessage(extractError(err, 'فشل التحقق من رمز OTP. يرجى المحاولة مجدداً.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResendLoginOtp = async () => {
    if (resendCooldown > 0 || isSubmitting) return;
    resetMessages();
    setIsSubmitting(true);
    try {
      const res = await hospitalApi.login({
        email: sanitizeInput(email).trim().toLowerCase(),
        pass: normalizeDigits(password).trim(),
        requireOtp: true,
      });
      if (res?.success && res?.otpRequired) {
        setResendCooldown(45);
        setDevPreviewUrl(res.previewUrl || null);
        setSuccessMessage('تمت إعادة إرسال رمز التحقق الثنائي بنجاح.');
      } else {
        setErrorMessage(res?.error || 'تعذر إعادة إرسال رمز التحقق.');
      }
    } catch (err: any) {
      setErrorMessage(extractError(err, 'تعذر إعادة إرسال رمز التحقق.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  // ==================== 2. PATIENT REGISTRATION (2-STEP REAL EMAIL OTP) ====================
  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanEmail = sanitizeInput(email).trim().toLowerCase();
    const cleanPass = normalizeDigits(password).trim();
    const cleanName = sanitizeInput(fullName).trim();

    if (registerStep === 1) {
      if (cleanName.length < 3) {
        setErrorMessage('يرجى كتابة الاسم الكامل للمريض (3 أحرف على الأقل).');
        return;
      }
      if (!validateEmail(cleanEmail)) {
        setErrorMessage('يرجى إدخال بريد إلكتروني صحيح لاستلام رمز التحقق (OTP).');
        return;
      }
      if (cleanPass.length < 6) {
        setErrorMessage('كلمة المرور يجب أن تتكون من 6 خانات على الأقل لحماية حسابك.');
        return;
      }

      setIsSubmitting(true);
      try {
        const res = await hospitalApi.requestRegisterOtp({
          email: cleanEmail,
          pass: cleanPass,
          fullName: cleanName,
          phone: phone.trim(),
          nationalId: nationalId.trim(),
        });

        if (res?.success) {
          setRegisterStep(2);
          setRegisterOtpCode('');
          setResendCooldown(45);
          setDevPreviewUrl(res.previewUrl || null);
          setSuccessMessage(res.message || `تم إرسال رمز التحقق المكون من 6 أرقام إلى: ${cleanEmail}`);
          return;
        }
        setErrorMessage(res?.error || 'تعذر إرسال رمز التحقق.');
      } catch (err: any) {
        setErrorMessage(extractError(err, 'تعذر إرسال رمز التحقق عبر البريد الإلكتروني.'));
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Step 2: Verify Registration OTP on server -> creates PG account + returns signed JWT
    const cleanOtp = normalizeDigits(registerOtpCode).replace(/\D/g, '');
    if (cleanOtp.length !== 6) {
      setErrorMessage('يرجى إدخال رمز التحقق المكون من 6 أرقام المستلم عبر البريد الإلكتروني.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await hospitalApi.verifyRegisterOtp({ email: cleanEmail, otp: cleanOtp });
      const token = res?.token || res?.user?.token;
      if (res?.success && res?.user && token) {
        onLogin({
          role: res.user.role,
          name: res.user.name || cleanName,
          email: res.user.email || cleanEmail,
          token,
          patientId: res.user.patientId,
        });
        return;
      }
      setErrorMessage(res?.error || 'رمز التحقق غير صحيح أو منتهي الصلاحية.');
    } catch (err: any) {
      setErrorMessage(extractError(err, 'فشل تأكيد رمز التحقق وإتمام التسجيل.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResendRegisterOtp = async () => {
    if (resendCooldown > 0 || isSubmitting) return;
    resetMessages();
    setIsSubmitting(true);
    try {
      const res = await hospitalApi.requestRegisterOtp({
        email: sanitizeInput(email).trim().toLowerCase(),
        pass: normalizeDigits(password).trim(),
        fullName: sanitizeInput(fullName).trim(),
        phone: phone.trim(),
        nationalId: nationalId.trim(),
      });
      if (res?.success) {
        setResendCooldown(45);
        setDevPreviewUrl(res.previewUrl || null);
        setSuccessMessage('تمت إعادة إرسال رمز التحقق إلى بريدك الإلكتروني.');
      } else {
        setErrorMessage(res?.error || 'تعذر إعادة إرسال رمز التحقق.');
      }
    } catch (err: any) {
      setErrorMessage(extractError(err, 'تعذر إعادة إرسال رمز التحقق.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  // ==================== 3. FORGOT PASSWORD (REAL SERVER-SIDE OTP + PG UPDATE) ====================
  const handleSendRecoveryCode = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanEmail = sanitizeInput(resetEmail).trim().toLowerCase();
    if (!validateEmail(cleanEmail)) {
      setErrorMessage('يرجى إدخال بريد إلكتروني صحيح للبحث عن الحساب.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await hospitalApi.requestPasswordResetOtp(cleanEmail);
      if (res?.success) {
        setResetStep(2);
        setResetOtpCode('');
        setResendCooldown(45);
        setDevPreviewUrl(res.previewUrl || null);
        setSuccessMessage(res.message || `تم إرسال رمز استعادة كلمة المرور إلى: ${cleanEmail}`);
        return;
      }
      setErrorMessage(res?.error || 'تعذر إرسال رمز الاستعادة.');
    } catch (err: any) {
      setErrorMessage(extractError(err, 'تعذر إرسال رمز الاستعادة إلى البريد الإلكتروني.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanEmail = sanitizeInput(resetEmail).trim().toLowerCase();
    const cleanOtp = normalizeDigits(resetOtpCode).replace(/\D/g, '');
    const cleanNewPass = normalizeDigits(newPassword).trim();
    const cleanConfirmPass = normalizeDigits(confirmPassword).trim();

    if (cleanOtp.length !== 6) {
      setErrorMessage('يرجى إدخال رمز التحقق المكون من 6 أرقام.');
      return;
    }
    if (cleanNewPass.length < 6) {
      setErrorMessage('كلمة المرور الجديدة يجب ألا تقل عن 6 خانات.');
      return;
    }
    if (cleanNewPass !== cleanConfirmPass) {
      setErrorMessage('كلمتا المرور غير متطابقتين.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await hospitalApi.confirmPasswordReset({
        email: cleanEmail,
        otp: cleanOtp,
        newPassword: cleanNewPass,
      });

      if (res?.success) {
        setEmail(cleanEmail);
        setPassword('');
        setResetStep(1);
        setResetOtpCode('');
        setNewPassword('');
        setConfirmPassword('');
        setDevPreviewUrl(null);
        setActiveTab('login');
        setLoginStep(1);
        setSuccessMessage(res.message || 'تم تحديث كلمة المرور بنجاح! يمكنك الآن تسجيل الدخول.');
        return;
      }
      setErrorMessage(res?.error || 'فشل تحديث كلمة المرور.');
    } catch (err: any) {
      setErrorMessage(extractError(err, 'رمز التحقق غير صحيح أو منتهي الصلاحية.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col justify-between font-sans dir-rtl bg-slate-950 text-slate-100" dir="rtl">
      {/* Top Header Bar */}
      <header className="sticky top-0 z-40 border-b backdrop-blur-md bg-slate-900/95 border-slate-800/90 text-white shadow-xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          <div
            onClick={() => setActiveTab('landing')}
            className="flex items-center gap-3 cursor-pointer group shrink-0 select-none"
            role="button"
            tabIndex={0}
          >
            <HospitalLogo size="sm" className="shrink-0" />
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base sm:text-lg font-bold tracking-tight text-white group-hover:text-sky-400 transition-colors whitespace-nowrap">
                  مشفى الرحمة التخصصي
                </span>
                <span className="hidden sm:inline-block px-2 py-0.5 text-[10px] font-semibold rounded bg-sky-950/60 text-sky-300 border border-sky-800/50">
                  معتمد
                </span>
              </div>
            </div>
          </div>

          <nav className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setActiveTab('landing')}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 ${
                activeTab === 'landing'
                  ? 'bg-slate-800 text-white font-bold'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Home className="w-4 h-4" />
              <span>الرئيسية</span>
            </button>

            <button
              onClick={handleSwitchToLogin}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 ${
                activeTab === 'login' || activeTab === 'register' || activeTab === 'forgot'
                  ? 'bg-sky-600 text-white font-bold shadow-xs'
                  : 'bg-slate-800 text-slate-300 hover:text-white'
              }`}
            >
              <LogIn className="w-4 h-4" />
              <span>تسجيل الدخول</span>
            </button>
          </nav>
        </div>
      </header>

      {/* Main Screen Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12 flex items-center justify-center relative">
        {/* LANDING PAGE */}
        {activeTab === 'landing' && (
          <div className="w-full space-y-12 my-auto">
            <div className="text-center max-w-3xl mx-auto space-y-5">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-md bg-slate-800 text-slate-300 text-xs font-semibold border border-slate-700">
                <ShieldCheck className="w-3.5 h-3.5 text-sky-400" />
                <span>المنظومة السريرية والرقمية المعتمدة للمستشفيات</span>
              </div>

              <h1 className="text-2xl sm:text-4xl lg:text-5xl font-black text-white tracking-tight leading-tight">
                رعاية صحية متكاملة وإدارة سريرية دقيقة
              </h1>

              <p className="text-slate-300 text-sm sm:text-base leading-relaxed max-w-2xl mx-auto">
                منظومة إلكترونية موحدة تربط بين بوابة المرضى، إدارة العيادات التخصصية، الجدولة الذكية، المختبرات السريرية، الصيدلية، وأقسام التنويم.
              </p>

              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                <button
                  onClick={handleSwitchToLogin}
                  className="px-6 py-2.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs sm:text-sm shadow-xs transition-colors flex items-center gap-2 cursor-pointer"
                >
                  <LogIn className="w-4 h-4" />
                  <span>الدخول إلى البوابة الطبية</span>
                </button>
                <button
                  onClick={handleSwitchToRegister}
                  className="px-5 py-2.5 rounded-lg bg-slate-900 border border-slate-700 hover:bg-slate-800 text-slate-200 font-semibold text-xs sm:text-sm transition-colors cursor-pointer"
                >
                  <span>تسجيل ملف مريض جديد</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 max-w-6xl mx-auto pt-4">
              <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-xs hover:border-slate-700 transition-colors">
                <div className="w-9 h-9 rounded-lg bg-sky-950/60 text-sky-300 flex items-center justify-center mb-3 border border-sky-900/50">
                  <Stethoscope className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-white text-sm mb-1.5">العيادات والجدولة الذكية</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  حجز المواعيد بدون تضارب، اقتراح أقرب وقت متاح، وتنظيم مناوبات الكادر الطبي.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-xs hover:border-slate-700 transition-colors">
                <div className="w-9 h-9 rounded-lg bg-teal-950/60 text-teal-300 flex items-center justify-center mb-3 border border-teal-900/50">
                  <FlaskConical className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-white text-sm mb-1.5">المختبر والتحاليل الفورية</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  تتبع دقيق للمؤشرات الحيوية، فحص الدهون التراكمي، ورسم بياني لتطور الحالة.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-xs hover:border-slate-700 transition-colors">
                <div className="w-9 h-9 rounded-lg bg-emerald-950/60 text-emerald-300 flex items-center justify-center mb-3 border border-emerald-900/50">
                  <Bed className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-white text-sm mb-1.5">أجنحة التنويم والأسِرّة</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  مراقبة فورية لإشغال العناية المشددة، تعقيم الغرف، وتسجيل ملخصات التخريج.
                </p>
              </div>

              <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-xs hover:border-slate-700 transition-colors">
                <div className="w-9 h-9 rounded-lg bg-amber-950/60 text-amber-300 flex items-center justify-center mb-3 border border-amber-900/50">
                  <Pill className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-white text-sm mb-1.5">الصيدلية والفوترة الآلية</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  تنبيهات نقص الأدوية، توثيق المطالبات التأمينية، والدفع الإلكتروني عبر شام كاش.
                </p>
              </div>
            </div>

            <div className="max-w-2xl mx-auto p-4 rounded-xl bg-rose-950/30 border border-rose-900/50 text-rose-200 text-xs flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <PhoneCall className="w-4 h-4 text-rose-400 shrink-0" />
                <div>
                  <strong className="block font-bold">مركز طوارئ الإسعاف (110)</strong>
                  <span className="text-[11px] text-rose-300">خدمات استقبال الحالات الحرجة وإنعاش القلب متوفرة 24/7</span>
                </div>
              </div>
              <span className="font-mono font-bold text-sm text-rose-400">110</span>
            </div>
          </div>
        )}

        {/* LOGIN CARD */}
        {activeTab === 'login' && (
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-sm p-6 sm:p-8 my-auto relative">
            <div className="flex flex-col items-center text-center pb-5 border-b border-slate-800 mb-5">
              <HospitalLogo size="md" />
              <h2 className="text-xl font-bold text-white mt-3">مشفى الرحمة التخصصي</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {loginStep === 1
                  ? 'تسجيل الدخول الآمن إلى البوابة الطبية الموحدة'
                  : 'التحقق الثنائي عبر رمز البريد الإلكتروني (Email OTP)'}
              </p>
            </div>

            {successMessage && (
              <div className="mb-4 p-3.5 rounded-xl bg-emerald-950/50 border border-emerald-800 text-emerald-200 text-xs flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1.5">
                  <span className="font-semibold block">{successMessage}</span>
                  {devPreviewUrl && (
                    <a
                      href={devPreviewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sky-300 hover:underline font-bold"
                    >
                      <span>فتح رسالة OTP في صندوق المعاينة التجريبي</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>
            )}

            {errorMessage && (
              <div className="mb-4 p-3.5 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                <span className="font-semibold">{errorMessage}</span>
              </div>
            )}

            <form onSubmit={handleLoginSubmit} className="space-y-4">
              {loginStep === 1 ? (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      البريد الإلكتروني *
                    </label>
                    <div className="relative">
                      <Mail className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(sanitizeInput(e.target.value))}
                        placeholder="user@hospital.com"
                        required
                        autoComplete="email"
                        className="w-full pr-10 pl-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors text-right"
                        dir="ltr"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      كلمة المرور *
                    </label>
                    <div className="relative">
                      <Lock className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="أدخل كلمة المرور..."
                        required
                        autoComplete="current-password"
                        className="w-full pr-10 pl-10 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors text-right"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                        title={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 text-xs">
                    <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={requireLoginOtp}
                        onChange={(e) => setRequireLoginOtp(e.target.checked)}
                        className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-sky-600 focus:ring-sky-500"
                      />
                      <span>دخول بالتحقق الثنائي (Email OTP)</span>
                    </label>

                    <button
                      type="button"
                      onClick={handleSwitchToForgot}
                      className="text-sky-400 hover:underline font-semibold cursor-pointer shrink-0"
                    >
                      نسيت كلمة المرور؟
                    </button>
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="w-full py-2.5 px-4 mt-1 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>جارٍ التحقق عبر الخادم...</span>
                      </>
                    ) : (
                      <>
                        <LogIn className="w-4 h-4" />
                        <span>{requireLoginOtp ? 'إرسال رمز التحقق والدخول' : 'تسجيل الدخول للنظام'}</span>
                      </>
                    )}
                  </button>
                </>
              ) : (
                <>
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-1.5">
                    <span className="text-slate-300 font-bold block">
                      أدخل رمز التحقق المكون من 6 أرقام المرسل إلى:
                    </span>
                    <span className="font-mono text-sky-300 font-bold block text-right" dir="ltr">
                      {email}
                    </span>
                    <button
                      type="button"
                      disabled={resendCooldown > 0 || isSubmitting}
                      onClick={handleResendLoginOtp}
                      className="text-sky-400 hover:underline font-bold text-[11px] disabled:text-slate-500 cursor-pointer inline-flex items-center gap-1 pt-1"
                    >
                      <RefreshCw className={`w-3 h-3 ${isSubmitting ? 'animate-spin' : ''}`} />
                      <span>
                        {resendCooldown > 0 ? `إعادة الإرسال بعد (${resendCooldown} ث)` : 'إعادة إرسال الرمز'}
                      </span>
                    </button>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      رمز التحقق (6 أرقام) *
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={loginOtpCode}
                      onChange={(e) => setLoginOtpCode(normalizeDigits(e.target.value).replace(/\D/g, ''))}
                      placeholder="••••••"
                      required
                      autoFocus
                      className="w-full px-4 py-3 rounded-xl bg-slate-950 border border-slate-700 text-lg font-mono tracking-[0.4em] text-center text-slate-100 placeholder-slate-600 focus:outline-none focus:border-sky-500"
                      dir="ltr"
                    />
                  </div>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setLoginStep(1);
                        setLoginOtpCode('');
                        resetMessages();
                      }}
                      className="py-2.5 px-4 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      رجوع
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmitting ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <ShieldCheck className="w-4 h-4" />
                      )}
                      <span>تأكيد الرمز والدخول</span>
                    </button>
                  </div>
                </>
              )}
            </form>

            <div className="mt-5 text-center border-t border-slate-800 pt-4">
              <button
                type="button"
                onClick={handleSwitchToRegister}
                className="text-xs text-sky-400 hover:underline font-semibold cursor-pointer"
              >
                ليس لديك حساب مريض؟ إنشاء حساب جديد مع التحقق بالبريد (OTP)
              </button>
            </div>
          </div>
        )}

        {/* REGISTER CARD (2-STEP REAL EMAIL OTP) */}
        {activeTab === 'register' && (
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-sm p-6 sm:p-8 my-auto relative">
            <div className="flex flex-col items-center text-center pb-5 border-b border-slate-800 mb-5">
              <HospitalLogo size="md" />
              <h2 className="text-xl font-bold text-white mt-3">فتح ملف مريض جديد</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {registerStep === 1
                  ? 'الخطوة 1 من 2: بيانات المريض وإرسال رمز التحقق (OTP)'
                  : 'الخطوة 2 من 2: تأكيد رمز التحقق المرسل لبريدك الإلكتروني'}
              </p>
            </div>

            {successMessage && (
              <div className="mb-4 p-3.5 rounded-xl bg-emerald-950/50 border border-emerald-800 text-emerald-200 text-xs flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1.5">
                  <span className="font-semibold block">{successMessage}</span>
                  {devPreviewUrl && (
                    <a
                      href={devPreviewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sky-300 hover:underline font-bold"
                    >
                      <span>فتح رسالة OTP في صندوق المعاينة التجريبي</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>
            )}

            {errorMessage && (
              <div className="mb-4 p-3.5 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                <span className="font-semibold">{errorMessage}</span>
              </div>
            )}

            <form onSubmit={handleRegisterSubmit} className="space-y-4">
              {registerStep === 1 ? (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      الاسم الكامل للمريض *
                    </label>
                    <div className="relative">
                      <UserIcon className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        type="text"
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="الاسم الثلاثي أو الرباعي للمريض..."
                        required
                        className="w-full pr-10 pl-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        رقم الهوية الوطنية / جواز السفر
                      </label>
                      <div className="relative">
                        <FileText className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                        <input
                          type="text"
                          value={nationalId}
                          onChange={(e) => setNationalId(e.target.value)}
                          placeholder="مثال: 01020304050"
                          className="w-full pr-10 pl-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                        رقم هاتف التواصل *
                      </label>
                      <div className="relative">
                        <PhoneCall className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                        <input
                          type="tel"
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                          placeholder="09XXXXXXXX"
                          required
                          className="w-full pr-10 pl-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors"
                          dir="ltr"
                        />
                      </div>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      البريد الإلكتروني (لاستلام رمز OTP) *
                    </label>
                    <div className="relative">
                      <Mail className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(sanitizeInput(e.target.value))}
                        placeholder="patient@example.com"
                        required
                        autoComplete="email"
                        className="w-full pr-10 pl-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors text-right"
                        dir="ltr"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      كلمة المرور (6 خانات على الأقل) *
                    </label>
                    <div className="relative">
                      <Lock className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="أدخل كلمة مرور قوية..."
                        required
                        minLength={6}
                        autoComplete="new-password"
                        className="w-full pr-10 pl-10 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors text-right"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="w-full py-2.5 px-4 mt-1 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>جارٍ إرسال رمز التحقق (OTP)...</span>
                      </>
                    ) : (
                      <>
                        <Send className="w-4 h-4" />
                        <span>إرسال رمز التحقق إلى البريد</span>
                      </>
                    )}
                  </button>
                </>
              ) : (
                <>
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-1.5">
                    <span className="text-slate-300 font-bold block">
                      تم إرسال رمز تفعيل الحساب (6 أرقام) إلى بريدك:
                    </span>
                    <span className="font-mono text-sky-300 font-bold block text-right" dir="ltr">
                      {email}
                    </span>
                    <button
                      type="button"
                      disabled={resendCooldown > 0 || isSubmitting}
                      onClick={handleResendRegisterOtp}
                      className="text-sky-400 hover:underline font-bold text-[11px] disabled:text-slate-500 cursor-pointer inline-flex items-center gap-1 pt-1"
                    >
                      <RefreshCw className={`w-3 h-3 ${isSubmitting ? 'animate-spin' : ''}`} />
                      <span>
                        {resendCooldown > 0 ? `إعادة الإرسال بعد (${resendCooldown} ث)` : 'إعادة إرسال الرمز'}
                      </span>
                    </button>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      أدخل رمز التحقق (6 أرقام) *
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={registerOtpCode}
                      onChange={(e) => setRegisterOtpCode(normalizeDigits(e.target.value).replace(/\D/g, ''))}
                      placeholder="••••••"
                      required
                      autoFocus
                      className="w-full px-4 py-3 rounded-xl bg-slate-950 border border-slate-700 text-lg font-mono tracking-[0.4em] text-center text-slate-100 placeholder-slate-600 focus:outline-none focus:border-sky-500"
                      dir="ltr"
                    />
                  </div>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRegisterStep(1);
                        setRegisterOtpCode('');
                        resetMessages();
                      }}
                      className="py-2.5 px-4 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      تعديل البيانات
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmitting ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <CheckCircle2 className="w-4 h-4" />
                      )}
                      <span>تأكيد الرمز وتفعيل الحساب</span>
                    </button>
                  </div>
                </>
              )}
            </form>

            <div className="mt-5 text-center border-t border-slate-800 pt-4">
              <button
                type="button"
                onClick={handleSwitchToLogin}
                className="text-xs text-sky-400 hover:underline font-semibold cursor-pointer"
              >
                لديك حساب مسبقاً؟ العودة لتسجيل الدخول
              </button>
            </div>
          </div>
        )}

        {/* FORGOT PASSWORD CARD (REAL SERVER OTP + POSTGRES UPDATE) */}
        {activeTab === 'forgot' && (
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-sm p-6 sm:p-8 my-auto relative">
            <div className="flex flex-col items-center text-center pb-5 border-b border-slate-800 mb-5">
              <div className="w-12 h-12 rounded-xl bg-sky-950/60 border border-sky-800 text-sky-400 flex items-center justify-center mb-2">
                <KeyRound className="w-6 h-6" />
              </div>
              <h2 className="text-xl font-bold text-white">استعادة كلمة المرور</h2>
              <p className="text-xs text-slate-400 mt-1">
                التحقق الأمني عبر رمز OTP حقيقي من الخادم
              </p>
            </div>

            {successMessage && (
              <div className="mb-4 p-3 rounded-xl bg-emerald-950/50 border border-emerald-800 text-emerald-200 text-xs flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1.5">
                  <span className="font-semibold block">{successMessage}</span>
                  {devPreviewUrl && (
                    <a
                      href={devPreviewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sky-300 hover:underline font-bold"
                    >
                      <span>فتح رسالة OTP في صندوق المعاينة التجريبي</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>
            )}

            {errorMessage && (
              <div className="mb-4 p-3 rounded-xl bg-rose-950/50 border border-rose-800 text-rose-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                <span className="font-semibold">{errorMessage}</span>
              </div>
            )}

            {resetStep === 1 && (
              <form onSubmit={handleSendRecoveryCode} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    البريد الإلكتروني المسجل في النظام *
                  </label>
                  <div className="relative">
                    <Mail className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      type="email"
                      value={resetEmail}
                      onChange={(e) => setResetEmail(sanitizeInput(e.target.value))}
                      placeholder="user@hospital.com"
                      required
                      className="w-full pr-10 pl-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500 text-right"
                      dir="ltr"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isSubmitting ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>جارٍ إرسال رمز التحقق...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>إرسال رمز الاستعادة (OTP)</span>
                    </>
                  )}
                </button>
              </form>
            )}

            {resetStep === 2 && (
              <form onSubmit={handleResetPasswordSubmit} className="space-y-4">
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-2">
                  <span className="text-slate-300 font-bold block">
                    تم إرسال رمز التحقق المكون من 6 أرقام إلى:
                  </span>
                  <span className="font-mono text-sky-300 font-bold block text-right" dir="ltr">
                    {resetEmail}
                  </span>
                  <button
                    type="button"
                    disabled={resendCooldown > 0 || isSubmitting}
                    onClick={(e) => handleSendRecoveryCode(e)}
                    className="text-sky-400 hover:underline font-bold text-[11px] disabled:text-slate-500 cursor-pointer flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${isSubmitting ? 'animate-spin' : ''}`} />
                    <span>
                      {resendCooldown > 0 ? `إعادة الإرسال بعد (${resendCooldown} ث)` : 'إعادة إرسال الرمز'}
                    </span>
                  </button>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    أدخل رمز التحقق (6 أرقام) *
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={resetOtpCode}
                    onChange={(e) => setResetOtpCode(normalizeDigits(e.target.value).replace(/\D/g, ''))}
                    placeholder="••••••"
                    required
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-base font-mono tracking-[0.35em] text-center text-slate-100 placeholder-slate-600 focus:outline-none focus:border-sky-500"
                    dir="ltr"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    كلمة المرور الجديدة (6 خانات على الأقل) *
                  </label>
                  <input
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="أدخل كلمة المرور الجديدة..."
                    required
                    minLength={6}
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    تأكيد كلمة المرور الجديدة *
                  </label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="أعد إدخال كلمة المرور..."
                    required
                    minLength={6}
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
                  />
                </div>

                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setResetStep(1);
                      resetMessages();
                    }}
                    className="py-2.5 px-4 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold hover:bg-slate-700 transition-colors cursor-pointer"
                  >
                    رجوع
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-700 text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isSubmitting ? (
                      <RefreshCw className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>تحديث كلمة المرور</span>
                  </button>
                </div>
              </form>
            )}

            <div className="mt-5 text-center border-t border-slate-800 pt-4">
              <button
                type="button"
                onClick={handleSwitchToLogin}
                className="text-xs text-slate-400 hover:text-white inline-flex items-center gap-1.5 font-semibold cursor-pointer"
              >
                <ArrowRight className="w-3.5 h-3.5" />
                <span>العودة لتسجيل الدخول</span>
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-800/80 py-4 text-center text-[11px] text-slate-500">
        مشفى الرحمة التخصصي © {new Date().getFullYear()} — جميع الحقوق محفوظة
      </footer>
    </div>
  );
};
