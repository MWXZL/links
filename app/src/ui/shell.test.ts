// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { setSidebarDrawerOpen } from "./shell";

describe("responsive app shell", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="app"></div>
      <button id="toggle" aria-expanded="false"></button>
      <button id="scrim" aria-hidden="true"></button>
    `;
  });

  it("keeps drawer class and accessibility state in sync", () => {
    const app = document.querySelector<HTMLElement>("#app")!;
    const toggle = document.querySelector<HTMLButtonElement>("#toggle")!;
    const scrim = document.querySelector<HTMLButtonElement>("#scrim")!;

    setSidebarDrawerOpen(app, toggle, scrim, true);
    expect(app.classList.contains("sidebar-open")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(scrim.getAttribute("aria-hidden")).toBe("false");

    setSidebarDrawerOpen(app, toggle, scrim, false);
    expect(app.classList.contains("sidebar-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(scrim.getAttribute("aria-hidden")).toBe("true");
  });
});
