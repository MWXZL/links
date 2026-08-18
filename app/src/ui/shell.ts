export const SIDEBAR_DRAWER_QUERY = "(max-width: 840px)";

export function setSidebarDrawerOpen(
  app: HTMLElement,
  toggle: HTMLButtonElement,
  scrim: HTMLButtonElement,
  open: boolean,
): void {
  app.classList.toggle("sidebar-open", open);
  toggle.setAttribute("aria-expanded", String(open));
  scrim.setAttribute("aria-hidden", String(!open));
}
