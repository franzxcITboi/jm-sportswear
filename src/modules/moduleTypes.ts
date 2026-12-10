// ============================================================================
// JM MAKER SPORTSWEAR — SHARED MODULE CONTEXT CONTRACT
// Passed by dashboardController.ts to every dashboard feature module.
// ============================================================================

import type { ConfirmModalOptions } from "../components/confirmModal";
import type { MagicLinkPurpose } from "../types/auth.types";
import type { PageId, SystemState } from "../types/system.types";

export type ToastTone = "advisory" | "success" | "error" | "info";

export interface ModuleContext {
  state: SystemState;
  navigateTo: (page: PageId, orderId?: string) => void;
  refreshAll: () => void;
  showToast: (message: string, tone?: ToastTone) => void;
  printHtml: (htmlContent: string) => void;
  openImagePreview: (src: string, title: string) => void;
  confirmAction: (options: ConfirmModalOptions) => Promise<boolean>;
  requireOwnerVerification: (
    title: string,
    subtitle?: string,
    purpose?: MagicLinkPurpose
  ) => Promise<boolean>;
}
