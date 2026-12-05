import nodemailer from 'nodemailer';

export type OtpPurpose = 'REGISTER' | 'LOGIN_2FA' | 'PASSWORD_RESET';

export interface OtpEmailResult {
  delivered: boolean;
  provider: 'brevo' | 'resend' | 'smtp' | 'ethereal' | 'unconfigured';
  previewUrl?: string;
  error?: string;
}

export function getOtpEmailProviderInfo(): {
  configured: boolean;
  provider: 'brevo' | 'resend' | 'smtp' | 'none';
} {
  if (
    process.env.BREVO_API_KEY &&
    process.env.BREVO_API_KEY.trim().length > 0 &&
    (process.env.SENDER_EMAIL?.trim() || process.env.EMAIL_FROM?.trim())
  ) {
    return { configured: true, provider: 'brevo' };
  }
  if (process.env.RESEND_API_KEY && process.env.RESEND_API_KEY.trim().length > 0) {
    return { configured: true, provider: 'resend' };
  }
  if (
    process.env.SMTP_USER &&
    process.env.SMTP_PASS &&
    process.env.SMTP_USER.trim().length > 0 &&
    process.env.SMTP_PASS.trim().length > 0
  ) {
    return { configured: true, provider: 'smtp' };
  }
  return { configured: false, provider: 'none' };
}

function getPurposeMeta(purpose: OtpPurpose): { subject: string; heading: string; intro: string } {
  switch (purpose) {
    case 'REGISTER':
      return {
        subject: 'رمز تفعيل حسابك الجديد - مشفى الرحمة التخصصي',
        heading: 'تأكيد البريد الإلكتروني وتفعيل الحساب',
        intro: 'شكراً لتسجيلك في بوابة المرضى بمشفى الرحمة التخصصي. استخدم رمز التحقق التالي لإتمام إنشاء حسابك:',
      };
    case 'LOGIN_2FA':
      return {
        subject: 'رمز التحقق الثنائي (OTP) لتسجيل الدخول - مشفى الرحمة',
        heading: 'التحقق الثنائي لتسجيل الدخول',
        intro: 'تم طلب تسجيل الدخول إلى حسابك في مشفى الرحمة التخصصي. أدخل رمز التحقق التالي لإتمام الدخول الآمن:',
      };
    case 'PASSWORD_RESET':
      return {
        subject: 'رمز استعادة كلمة المرور - مشفى الرحمة التخصصي',
        heading: 'طلب إعادة تعيين كلمة المرور',
        intro: 'تلقينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابك. استخدم رمز التحقق التالي خلال 5 دقائق:',
      };
  }
}

function buildOtpHtml(purpose: OtpPurpose, otpCode: string, recipientName?: string): string {
  const meta = getPurposeMeta(purpose);
  const safeName = recipientName
    ? recipientName.replace(/[<>&"']/g, '')
    : 'عزيزي المستخدم';

  return `
    <div dir="rtl" style="font-family: 'Cairo', 'Tajawal', Arial, sans-serif; background-color: #021714; color: #f0fdfa; padding: 32px 16px;">
      <div style="max-width: 520px; margin: 0 auto; background-color: #062420; border: 1px solid #174f46; border-radius: 16px; padding: 28px;">
        <div style="text-align: center; border-bottom: 1px solid #174f46; padding-bottom: 16px; margin-bottom: 20px;">
          <h1 style="margin: 0; font-size: 20px; color: #2dd4bf;">مشفى الرحمة التخصصي</h1>
          <p style="margin: 4px 0 0; font-size: 12px; color: #88b7ae;">Al-Rahma Medical Center — نظام المصادقة الآمن</p>
        </div>
        <h2 style="margin: 0 0 12px; font-size: 17px; color: #ffffff;">${meta.heading}</h2>
        <p style="margin: 0 0 10px; font-size: 14px; color: #c2e3dc;">مرحباً ${safeName}،</p>
        <p style="margin: 0 0 22px; font-size: 14px; line-height: 1.7; color: #c2e3dc;">${meta.intro}</p>
        <div style="text-align: center; background-color: #021714; border: 1px dashed #2dd4bf; border-radius: 12px; padding: 18px; margin-bottom: 20px;">
          <span style="display: block; font-size: 11px; color: #88b7ae; margin-bottom: 6px;">رمز التحقق (صالح لمدة 5 دقائق فقط)</span>
          <span dir="ltr" style="font-family: monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #38bdf8;">${otpCode}</span>
        </div>
        <p style="margin: 0; font-size: 12px; line-height: 1.6; color: #88b7ae;">
          لا تشارك هذا الرمز مع أي شخص. إذا لم تطلب هذا الرمز، يمكنك تجاهل هذه الرسالة بأمان.
        </p>
      </div>
    </div>
  `;
}

export async function sendOtpEmail(params: {
  to: string;
  otpCode: string;
  purpose: OtpPurpose;
  recipientName?: string;
}): Promise<OtpEmailResult> {
  const { to, otpCode, purpose, recipientName } = params;
  const meta = getPurposeMeta(purpose);
  const html = buildOtpHtml(purpose, otpCode, recipientName);
  const text = `${meta.heading}\nرمز التحقق الخاص بك في مشفى الرحمة التخصصي هو: ${otpCode}\nصالح لمدة 5 دقائق فقط.`;

  // Provider 1: Brevo HTTPS API (No custom domain or Google App Password required)
  const brevoKey = process.env.BREVO_API_KEY?.trim();
  const senderEmail = process.env.SENDER_EMAIL?.trim() || process.env.EMAIL_FROM?.trim();
  if (brevoKey && senderEmail) {
    const senderName = process.env.SENDER_NAME?.trim() || 'مشفى الرحمة التخصصي';
    try {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: senderName, email: senderEmail },
          to: [{ email: to, name: recipientName || to }],
          subject: meta.subject,
          htmlContent: html,
          textContent: text,
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        console.error('[OTP Mailer] Brevo API error:', response.status, errBody);
        return {
          delivered: false,
          provider: 'brevo',
          error: 'تعذر إرسال رمز التحقق عبر البريد الإلكتروني حالياً. يرجى المحاولة لاحقاً.',
        };
      }

      return { delivered: true, provider: 'brevo' };
    } catch (err) {
      console.error('[OTP Mailer] Brevo fetch failed:', err);
      return {
        delivered: false,
        provider: 'brevo',
        error: 'تعذر الاتصال بخدمة البريد الإلكتروني حالياً.',
      };
    }
  }

  // Provider 2: Resend HTTPS API
  const resendKey = process.env.RESEND_API_KEY?.trim();
  if (resendKey) {
    const fromAddr = process.env.EMAIL_FROM?.trim() || 'Al-Rahma Hospital <onboarding@resend.dev>';
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromAddr,
          to: [to],
          subject: meta.subject,
          html,
          text,
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        console.error('[OTP Mailer] Resend API error:', response.status, errBody);
        return {
          delivered: false,
          provider: 'resend',
          error: 'تعذر إرسال رمز التحقق عبر البريد الإلكتروني حالياً. يرجى المحاولة لاحقاً.',
        };
      }

      return { delivered: true, provider: 'resend' };
    } catch (err) {
      console.error('[OTP Mailer] Resend fetch failed:', err);
      return {
        delivered: false,
        provider: 'resend',
        error: 'تعذر الاتصال بخدمة إرسال البريد الإلكتروني.',
      };
    }
  }

  // Provider 2: Standard SMTP via Nodemailer (Gmail App Password, Brevo, Mailtrap, etc.)
  const smtpUser = process.env.SMTP_USER?.trim();
  const smtpPass = process.env.SMTP_PASS?.trim();
  if (smtpUser && smtpPass) {
    const smtpHost = process.env.SMTP_HOST?.trim() || 'smtp.gmail.com';
    const smtpPort = Number(process.env.SMTP_PORT || 465);
    const smtpSecure = smtpPort === 465;
    const fromAddr = process.env.SMTP_FROM?.trim() || `مشفى الرحمة التخصصي <${smtpUser}>`;

    try {
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      });

      await transporter.sendMail({
        from: fromAddr,
        to,
        subject: meta.subject,
        text,
        html,
      });

      return { delivered: true, provider: 'smtp' };
    } catch (err) {
      console.error('[OTP Mailer] SMTP sendMail failed:', err);
      return {
        delivered: false,
        provider: 'smtp',
        error: 'تعذر إرسال رمز التحقق عبر البريد الإلكتروني حالياً. يرجى المحاولة لاحقاً.',
      };
    }
  }

  // Non-production developer sandbox fallback: Ethereal real SMTP test inbox (never used in production)
  if (process.env.NODE_ENV !== 'production') {
    try {
      const testAccount = await nodemailer.createTestAccount();
      const transporter = nodemailer.createTransport({
        host: testAccount.smtp.host,
        port: testAccount.smtp.port,
        secure: testAccount.smtp.secure,
        auth: {
          user: testAccount.user,
          pass: testAccount.pass,
        },
      });
      const info = await transporter.sendMail({
        from: '"مشفى الرحمة التخصصي" <no-reply@alrahma-hospital.local>',
        to,
        subject: meta.subject,
        text,
        html,
      });
      const previewUrl = nodemailer.getTestMessageUrl(info) || undefined;
      console.info(`[OTP Mailer - Dev Sandbox] Email sent to Ethereal test inbox: ${previewUrl}`);
      return {
        delivered: true,
        provider: 'ethereal',
        previewUrl,
      };
    } catch (ethErr) {
      console.warn('[OTP Mailer] Ethereal test account unavailable:', ethErr);
    }
  }

  console.warn('[OTP Mailer] No email OTP provider configured (set BREVO_API_KEY+SENDER_EMAIL, RESEND_API_KEY, or SMTP_USER+SMTP_PASS).');
  return {
    delivered: false,
    provider: 'unconfigured',
    error: 'تعذر إرسال رمز التحقق عبر البريد الإلكتروني حالياً. يرجى المحاولة لاحقاً.',
  };
}
