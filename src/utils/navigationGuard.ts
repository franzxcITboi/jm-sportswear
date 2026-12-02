// ============================================================================
// JM MAKER SPORTSWEAR — TRACKPAD BACK-NAVIGATION & UNSAVED CHANGES GUARD
// Minimizes accidental browser Back/Forward triggers caused by laptop trackpad
// horizontal swipe gestures while preserving normal scrolling and intentional
// navigation.
// ============================================================================

let hasUnsavedChanges = false;
let intentionalNavigation = false;
let guardInitialized = false;

/** Marks whether an active form currently has unsaved user edits. */
export function setUnsavedChangesFlag(dirty: boolean): void {
  hasUnsavedChanges = dirty;
}

/** Allows intentional redirects (e.g., Sign Out) without triggering prompts. */
export function allowIntentionalNavigation(): void {
  intentionalNavigation = true;
  hasUnsavedChanges = false;
}

/**
 * Checks whether an element or any ancestor can scroll horizontally in the
 * direction of deltaX so horizontal table scrolling remains intact.
 */
function canElementScrollHorizontally(
  startEl: HTMLElement | null,
  deltaX: number
): boolean {
  let el: HTMLElement | null = startEl;
  while (el && el !== document.body && el !== document.documentElement) {
    const style = window.getComputedStyle(el);
    const overflowX = style.overflowX;
    if (
      (overflowX === "auto" || overflowX === "scroll") &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      if (deltaX < 0 && el.scrollLeft > 0) return true;
      if (deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Installs trackpad horizontal-swipe prevention, dirty-form tracking, and
 * History API back-swipe protection inside the authenticated dashboard.
 */
export function initDashboardNavigationGuard(
  onBlockedBackAttempt?: () => void
): void {
  if (guardInitialized || typeof window === "undefined") return;
  guardInitialized = true;

  // 1. Track dirty state automatically on form inputs inside main workspace
  document.addEventListener("input", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("form") && !target.closest("[data-ignore-dirty]")) {
      hasUnsavedChanges = true;
    }
  });

  document.addEventListener("submit", () => {
    hasUnsavedChanges = false;
  });

  // 2. Intercept horizontal trackpad edge swipes when no container can scroll horizontally
  window.addEventListener(
    "wheel",
    (event: WheelEvent) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY) && Math.abs(event.deltaX) > 4) {
        const target = event.target as HTMLElement | null;
        if (!canElementScrollHorizontally(target, event.deltaX)) {
          event.preventDefault();
        }
      }
    },
    { passive: false }
  );

  // 3. History sentinel prevents accidental swipe-back to index.html while signed in
  try {
    const currentUrl = window.location.href;
    window.history.replaceState({ jmWorkspaceGuard: "root" }, "", currentUrl);
    window.history.pushState({ jmWorkspaceGuard: "active" }, "", currentUrl);

    window.addEventListener("popstate", () => {
      if (intentionalNavigation) return;
      // Keep the owner safely inside the workspace instead of dumping to login
      window.history.pushState({ jmWorkspaceGuard: "active" }, "", window.location.href);
      if (onBlockedBackAttempt) {
        onBlockedBackAttempt();
      }
    });
  } catch {
    // Ignore restricted history contexts
  }

  // 4. Protect unsaved edits if closing tab or manually navigating away
  window.addEventListener("beforeunload", (event: BeforeUnloadEvent) => {
    if (hasUnsavedChanges && !intentionalNavigation) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}
