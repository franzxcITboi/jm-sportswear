// ============================================================================
// JM MAKER SPORTSWEAR — AUTHENTICATION & TWO-STEP VERIFICATION (2FA) TYPES
// Owner-only access protected by email/password plus 6-digit OTP verification
// via either registered Gmail address or Philippine mobile number (+63).
// ============================================================================

export type OtpChannel = "gmail" | "mobile";

export type OtpPurpose =
  | "login_2fa"
  | "owner_register"
  | "password_reset"
  | "restricted_action";

export interface Owner2FASettings {
  preferredMethod: OtpChannel;
  gmailAddress: string;
  mobileNumber: string;
  enabled: boolean;
}

export interface LoginFormValues {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface OwnerRegistrationValues {
  ownerName: string;
  email: string;
  mobileNumber: string;
  preferred2faMethod: OtpChannel;
  password: string;
  confirmPassword: string;
  otpVerified?: boolean;
}

export interface PasswordResetValues {
  email: string;
  mobileNumber?: string;
  verificationChannel: OtpChannel;
  newPassword: string;
  otpVerified?: boolean;
}

export interface ValidationResult {
  isValid: boolean;
  errors: {
    ownerName?: string;
    email?: string;
    mobileNumber?: string;
    password?: string;
    confirmPassword?: string;
    otp?: string;
    auth?: string;
  };
}

export interface OwnerAccount {
  ownerName: string;
  email: string;
  mobileNumber?: string;
  preferred2faMethod?: OtpChannel;
  password: string;
  createdAt: string;
}

export interface OwnerSession {
  userId?: string;
  email: string;
  mobileNumber?: string;
  preferred2faMethod?: OtpChannel;
  ownerName: string;
  loggedInAt: string;
  role?: "owner_manager" | "owner";
}
