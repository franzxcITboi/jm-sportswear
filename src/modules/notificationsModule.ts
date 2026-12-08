// ============================================================================
// JM MAKER SPORTSWEAR — NOTIFICATIONS & STORE ALERTS MODULE
// Clean, compact alert center paired with the upper-right hover/tap preview.
// ============================================================================

import type { NotificationCategory, PageId } from "../types/system.types";
import { escapeHtml } from "../utils/dom";
import { renderNotificationBellIcon } from "../utils/icons";
import { renderInfoTip } from "../utils/infoTip";
import type { ModuleContext } from "./moduleTypes";

type NotifFilter = "ALL" | "UNREAD" | NotificationCategory;

export function initNotificationsModule(ctx: ModuleContext): {
  render: () => void;
} {
  const container = document.getElementById("notificationsPageContent");
  let activeFilter: NotifFilter = "ALL";

  function render(): void {
    if (!container) return;
    const all = ctx.state.notifications || [];
    const unreadCount = all.filter((n) => !n.read).length;

    const filtered = all.filter((n) => {
      if (activeFilter === "ALL") return true;
      if (activeFilter === "UNREAD") return !n.read;
      return n.category === activeFilter;
    });

    const itemsHtml =
      filtered.length > 0
        ? filtered
            .map(
              (n) => `
              <div class="notif-card ${n.read ? "is-read" : "is-unread"}">
                <div class="notif-card-main">
                  <div class="notif-card-meta">
                    <span class="module-tag ${
                      n.severity === "urgent"
                        ? "tag-red"
                        : n.severity === "success"
                        ? "tag-green"
                        : "tag-blue"
                    }">${escapeHtml(n.category)}</span>
                    <small style="color:var(--text-muted);">${escapeHtml(n.timestamp)}</small>
                    ${!n.read ? `<span class="status-pill status-pending">Unread</span>` : ""}
                  </div>
                  <strong>${escapeHtml(n.title)}</strong>
                  <p>${escapeHtml(n.message)}</p>
                </div>
                <div class="notif-card-actions">
                  <button type="button" class="btn btn-red btn-sm" data-open-notif-id="${escapeHtml(n.id)}" data-open-target="${escapeHtml(n.targetPage)}" data-open-order="${escapeHtml(n.linkedOrderId || "")}">
                    View &rarr;
                  </button>
                </div>
              </div>
            `
            )
            .join("")
        : `<div class="empty-state-panel"><p class="empty-state-title">No notifications</p></div>`;

    container.innerHTML = `
      <section class="module-card">
        <div class="module-top">
          <div class="title-with-tip">
            ${renderNotificationBellIcon("red", "sm")}
            <h2>Notifications (${all.length})</h2>
            ${renderInfoTip("Hover or tap the bell icon in the upper-right header anytime for a quick preview.")}
          </div>
          <div class="toolbar-group">
            <button type="button" id="notifMarkAllReadBtn" class="btn btn-light btn-sm" ${
              unreadCount === 0 ? "disabled" : ""
            }>Mark All Read</button>
          </div>
        </div>

        <div class="toolbar-group" style="padding-bottom:8px;">
          <button type="button" class="btn ${activeFilter === "ALL" ? "btn-red" : "btn-light"} btn-sm" data-notif-filter="ALL">All (${all.length})</button>
          <button type="button" class="btn ${activeFilter === "UNREAD" ? "btn-red" : "btn-light"} btn-sm" data-notif-filter="UNREAD">Unread (${unreadCount})</button>
          <button type="button" class="btn ${activeFilter === "Orders & Payments" ? "btn-red" : "btn-light"} btn-sm" data-notif-filter="Orders & Payments">Orders &amp; Payments</button>
          <button type="button" class="btn ${activeFilter === "Fulfillment" ? "btn-red" : "btn-light"} btn-sm" data-notif-filter="Fulfillment">Fulfillment</button>
          <button type="button" class="btn ${activeFilter === "Inventory" ? "btn-red" : "btn-light"} btn-sm" data-notif-filter="Inventory">Stock</button>
        </div>

        <div class="notif-list-stack">${itemsHtml}</div>
      </section>
    `;
  }

  container?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;

    const filterBtn = target.closest("[data-notif-filter]") as HTMLElement | null;
    if (filterBtn) {
      activeFilter = (filterBtn.getAttribute("data-notif-filter") ||
        "ALL") as NotifFilter;
      render();
      return;
    }

    if (target.closest("#notifMarkAllReadBtn")) {
      ctx.state.notifications.forEach((n) => {
        n.read = true;
      });
      ctx.refreshAll();
      ctx.showToast("All notifications marked as read.");
      return;
    }

    const openBtn = target.closest("[data-open-notif-id]") as HTMLElement | null;
    if (openBtn) {
      const nid = openBtn.getAttribute("data-open-notif-id");
      const page = (openBtn.getAttribute("data-open-target") ||
        "overview") as PageId;
      const oid = openBtn.getAttribute("data-open-order") || undefined;
      const item = ctx.state.notifications.find((n) => n.id === nid);
      if (item && !item.read) {
        item.read = true;
        ctx.refreshAll();
      }
      ctx.navigateTo(page, oid);
    }
  });

  return { render };
}
