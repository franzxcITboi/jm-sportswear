// ============================================================================
// JM MAKER SPORTSWEAR — INFO TOOLTIP (ⓘ) HELPER
// Replaces verbose instructional paragraphs with compact, accessible ⓘ icons
// that work smoothly on desktop hover/focus and mobile tap without clipping.
// ============================================================================

function escapeAttr(val: string): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Returns HTML for a compact ⓘ information icon button carrying a concise tooltip.
 */
export function renderInfoTip(text: string): string {
  const safe = escapeAttr(text.trim());
  return `<button type="button" class="info-tip-btn" data-info-tip="${safe}" aria-label="${safe}" title="${safe}">i</button>`;
}

let floatingEl: HTMLDivElement | null = null;
let activeTrigger: HTMLElement | null = null;
let listenersBound = false;

function ensureFloatingPopover(): HTMLDivElement {
  if (floatingEl && document.body.contains(floatingEl)) return floatingEl;
  const el = document.createElement("div");
  el.id = "globalInfoTipPopover";
  el.className = "info-tip-popover";
  el.setAttribute("role", "tooltip");
  el.hidden = true;
  document.body.appendChild(el);
  floatingEl = el;
  return el;
}

function positionPopover(trigger: HTMLElement, pop: HTMLDivElement): void {
  const rect = trigger.getBoundingClientRect();
  pop.hidden = false;
  const popRect = pop.getBoundingClientRect();
  const pad = 10;

  let left = rect.left + rect.width / 2 - popRect.width / 2;
  left = Math.max(pad, Math.min(left, window.innerWidth - popRect.width - pad));

  let top = rect.bottom + 8;
  if (top + popRect.height > window.innerHeight - pad) {
    top = Math.max(pad, rect.top - popRect.height - 8);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function hidePopover(): void {
  if (floatingEl) floatingEl.hidden = true;
  activeTrigger = null;
}

function showPopoverFor(trigger: HTMLElement): void {
  const text = trigger.getAttribute("data-info-tip");
  if (!text) return;
  const pop = ensureFloatingPopover();
  pop.textContent = text;
  activeTrigger = trigger;
  positionPopover(trigger, pop);
}

/**
 * Binds global delegated hover, focus, tap, and outside-click handlers for all
 * `.info-tip-btn` icons rendered across dashboard modules.
 */
export function initGlobalInfoTipListeners(): void {
  if (listenersBound || typeof document === "undefined") return;
  listenersBound = true;

  document.addEventListener("mouseover", (e) => {
    const target = (e.target as HTMLElement | null)?.closest(
      ".info-tip-btn"
    ) as HTMLElement | null;
    if (target) {
      showPopoverFor(target);
    }
  });

  document.addEventListener("mouseout", (e) => {
    const target = (e.target as HTMLElement | null)?.closest(
      ".info-tip-btn"
    ) as HTMLElement | null;
    if (target && target === activeTrigger) {
      hidePopover();
    }
  });

  document.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement | null)?.closest(
      ".info-tip-btn"
    ) as HTMLElement | null;
    if (target) {
      e.preventDefault();
      e.stopPropagation();
      if (activeTrigger === target && floatingEl && !floatingEl.hidden) {
        hidePopover();
      } else {
        showPopoverFor(target);
      }
      return;
    }
    if (floatingEl && !floatingEl.hidden) {
      hidePopover();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hidePopover();
  });

  window.addEventListener("scroll", hidePopover, true);
  window.addEventListener("resize", hidePopover);
}
