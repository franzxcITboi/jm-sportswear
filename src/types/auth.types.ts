// ============================================================================
// JM MAKER SPORTSWEAR — AUTHENTICATION & MAGIC LINK VERIFICATION TYPES
// Owner-only access protected by Supabase Magic Link email verification
// plus Owner Gmail & Password authentication.
// ============================================================================

export type OtpChannel = "gmail" | "mobile";

export type MagicLinkPurpose =
  | "login_gate"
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
  password: string;
  confirmPassword: string;
}

export interface PasswordResetValues {
  email: string;
  newPassword: string;
  confirmNewPassword?: string;
}

export interface ValidationResult {
  isValid: boolean;
  errors: {
    ownerName?: string;
    email?: string;
    mobileNumber?: string;
    password?: string;
    confirmPassword?: string;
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
