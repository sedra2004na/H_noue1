import axios from 'axios';
import { UserRole } from '../types';

// Set API Backend Base URL (defaults to Express server /api routes)
const API_BASE_URL = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_BASE_URL) || '/api';

// In-memory JWT store (never persisted to localStorage or sessionStorage)
let inMemoryAuthToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export const setAuthToken = (token: string | null) => {
  inMemoryAuthToken = token;
};

export const getAuthToken = (): string | null => inMemoryAuthToken;

export const clearAuthToken = () => {
  inMemoryAuthToken = null;
};

export const setOnUnauthorizedCallback = (cb: (() => void) | null) => {
  onUnauthorizedCallback = cb;
};

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  },
  timeout: 20000,
});

// Request Interceptor: Attach server-verified Bearer JWT only (never spoofable role headers)
apiClient.interceptors.request.use(
  (config) => {
    if (inMemoryAuthToken) {
      config.headers.Authorization = `Bearer ${inMemoryAuthToken}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response Interceptor: Handle expired/revoked JWTs cleanly
apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const requestUrl: string = error?.config?.url || '';
    const isAuthEndpoint =
      requestUrl.includes('/auth/login') ||
      requestUrl.includes('/auth/register') ||
      requestUrl.includes('/auth/forgot-password') ||
      requestUrl.includes('/auth/status');

    if (error.response && error.response.status === 401 && !isAuthEndpoint && inMemoryAuthToken) {
      clearAuthToken();
      if (onUnauthorizedCallback) {
        onUnauthorizedCallback();
      }
    }
    return Promise.reject(error);
  }
);

export interface SyncDataResponse {
  success: boolean;
  version: number;
  lastUpdated: string;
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

export interface AuthStatusResponse {
  success: boolean;
  authMethod: string;
  otpEmailConfigured: boolean;
  otpEmailProvider: string;
}

export interface AuthSuccessResponse {
  success: boolean;
  token?: string;
  expiresInSeconds?: number;
  otpRequired?: boolean;
  email?: string;
  provider?: string;
  previewUrl?: string;
  message?: string;
  error?: string;
  code?: string;
  attemptsLeft?: number;
  cooldownSeconds?: number;
  user?: {
    email: string;
    role: UserRole;
    name: string;
    patientId?: string;
    token?: string;
  };
  version?: number;
}

// High-level API Methods for Al-Rahma Hospital System
export const hospitalApi = {
  // 1. Universal Real-Time Database Synchronization (JWT protected)
  getSyncData: async (): Promise<SyncDataResponse> => {
    const res = await apiClient.get<SyncDataResponse>('/sync');
    return res.data;
  },

  getSyncVersion: async (): Promise<{ version: number; lastUpdated: string }> => {
    const res = await apiClient.get<{ version: number; lastUpdated: string }>('/sync/version');
    return res.data;
  },

  syncMutate: async (action: string, payload: any): Promise<{ success: boolean; version: number; lastUpdated: string }> => {
    const res = await apiClient.post('/sync/mutate', { action, payload });
    return res.data;
  },

  // 2. Cryptographic JWT + Real Server-Side Email OTP Authentication
  getAuthStatus: async (): Promise<AuthStatusResponse> => {
    const res = await apiClient.get<AuthStatusResponse>('/auth/status');
    return res.data;
  },

  getMe: async () => {
    const res = await apiClient.get('/auth/me');
    return res.data;
  },

  logout: async () => {
    const res = await apiClient.post('/auth/logout');
    return res.data;
  },

  login: async (credentials: { email: string; pass: string; requireOtp?: boolean }): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/login', {
      email: credentials.email.trim().toLowerCase(),
      pass: credentials.pass.trim(),
      password: credentials.pass.trim(),
      requireOtp: Boolean(credentials.requireOtp),
    });
    return res.data;
  },

  verifyLoginOtp: async (payload: { email: string; otp: string }): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/login/verify-otp', {
      email: payload.email.trim().toLowerCase(),
      otp: payload.otp.trim(),
    });
    return res.data;
  },

  requestRegisterOtp: async (accountData: {
    email: string;
    pass: string;
    fullName: string;
    phone?: string;
    nationalId?: string;
  }): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/register/request-otp', {
      email: accountData.email.trim().toLowerCase(),
      pass: accountData.pass.trim(),
      password: accountData.pass.trim(),
      fullName: accountData.fullName.trim(),
      phone: accountData.phone?.trim() || '',
      nationalId: accountData.nationalId?.trim() || '',
    });
    return res.data;
  },

  verifyRegisterOtp: async (payload: { email: string; otp: string }): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/register/verify-otp', {
      email: payload.email.trim().toLowerCase(),
      otp: payload.otp.trim(),
    });
    return res.data;
  },

  requestPasswordResetOtp: async (email: string): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/forgot-password/request-otp', {
      email: email.trim().toLowerCase(),
    });
    return res.data;
  },

  confirmPasswordReset: async (payload: {
    email: string;
    otp: string;
    newPassword: string;
  }): Promise<AuthSuccessResponse> => {
    const res = await apiClient.post<AuthSuccessResponse>('/auth/forgot-password/reset', {
      email: payload.email.trim().toLowerCase(),
      otp: payload.otp.trim(),
      newPassword: payload.newPassword.trim(),
    });
    return res.data;
  },

  // 3. Health & Diagnostic
  getHealth: async () => {
    const res = await apiClient.get('/health');
    return res.data;
  },

  // 4. REST Domain Endpoints (all protected by server-verified JWT)
  getPatients: (search?: string) => apiClient.get('/patients', { params: { search } }),
  getPatientById: (id: string) => apiClient.get(`/patients/${id}`),
  createPatient: (data: any) => apiClient.post('/patients', data),
  updatePatient: (id: string, data: any) => apiClient.put(`/patients/${id}`, data),
  deletePatient: (id: string) => apiClient.delete(`/patients/${id}`),
  verifyPatientReception: (id: string, data: { nationalId?: string; officialFileNumber?: string; bloodType?: string; verifiedBy?: string }) =>
    apiClient.put(`/patients/${id}/verify-reception`, data),

  getDoctors: () => apiClient.get('/doctors'),
  createDoctor: (data: any) => apiClient.post('/doctors', data),
  deleteDoctor: (id: string) => apiClient.delete(`/doctors/${id}`),
  provisionStaff: (data: { name: string; email: string; password: string; role: UserRole; department?: string; phone?: string }) =>
    apiClient.post('/staff', data),

  getAppointments: () => apiClient.get('/appointments'),
  createAppointment: (data: any) => apiClient.post('/appointments', data),
  updateAppointmentStatus: (id: string, status: string) => apiClient.put(`/appointments/${id}/status`, { status }),

  getInventory: () => apiClient.get('/inventory'),
  addInventoryItem: (data: any) => apiClient.post('/inventory', data),
  deleteInventoryItem: (id: string) => apiClient.delete(`/inventory/${id}`),

  getLabResults: () => apiClient.get('/lab-results'),
  createLabResult: (data: any) => apiClient.post('/lab-results', data),

  getPrescriptions: () => apiClient.get('/prescriptions'),
  createPrescription: (data: any) => apiClient.post('/prescriptions', data),

  getInvoices: () => apiClient.get('/invoices'),
  createInvoice: (data: any) => apiClient.post('/invoices', data),

  getShifts: () => apiClient.get('/shifts'),
  getAuditLogs: () => apiClient.get('/audit-logs'),
  getSecurityStatus: () => apiClient.get('/security-status'),
};
