import fs from "node:fs";
import path from "node:path";
import { Window } from "happy-dom";

const root = process.cwd();
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const window = new Window();
window.document.write(html);
window.document.close();
const { document } = window;

const compact = (value) => value.replace(/\s+/g, " ").trim();
const describe = (element) =>
  element.id ? `#${element.id}` : `<${element.tagName.toLowerCase()}>`;
const violations = [];

function referencedText(element, attribute) {
  const ids = compact(element.getAttribute(attribute) ?? "").split(" ").filter(Boolean);
  return compact(
    ids
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" "),
  );
}

function ariaName(element) {
  return (
    compact(element.getAttribute("aria-label") ?? "") ||
    referencedText(element, "aria-labelledby")
  );
}

function buttonName(element) {
  return (
    ariaName(element) ||
    compact(element.textContent ?? "") ||
    compact(element.getAttribute("title") ?? "")
  );
}

function controlName(element) {
  const explicit = ariaName(element);
  if (explicit) return explicit;
  const wrappingLabel = element.closest("label");
  if (wrappingLabel) return compact(wrappingLabel.textContent ?? "");
  if (!element.id) return "";
  const label = document.querySelector(`label[for="${element.id}"]`);
  return compact(label?.textContent ?? "");
}

for (const button of document.querySelectorAll("button")) {
  if (button.getAttribute("aria-hidden") === "true") continue;
  if (!buttonName(button)) violations.push(`${describe(button)} button has no accessible name`);
}

for (const control of document.querySelectorAll("input, select, textarea")) {
  if (control.getAttribute("aria-hidden") === "true") continue;
  if (control instanceof window.HTMLInputElement && control.type === "hidden") continue;
  if (control.classList.contains("hidden")) continue;
  if (!controlName(control)) violations.push(`${describe(control)} form control has no label`);
}

const tablist = document.querySelector('[role="tablist"]');
if (!tablist) {
  violations.push("settings tablist is missing");
} else {
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];
  if (tabs.length < 2) violations.push("settings tablist must contain at least two tabs");
  const selected = tabs.filter((tab) => tab.getAttribute("aria-selected") === "true");
  if (selected.length !== 1) violations.push("settings tablist must have exactly one selected tab");
  for (const tab of tabs) {
    const selectedValue = tab.getAttribute("aria-selected");
    if (!tab.id) violations.push(`${describe(tab)} tab has no id`);
    if (!['true', 'false'].includes(selectedValue ?? "")) {
      violations.push(`${describe(tab)} tab has invalid aria-selected`);
    }
    const panelId = tab.getAttribute("aria-controls") ?? "";
    const panel = document.getElementById(panelId);
    if (!panel || panel.getAttribute("role") !== "tabpanel") {
      violations.push(`${describe(tab)} aria-controls does not reference a tabpanel`);
    } else if (panel.getAttribute("aria-labelledby") !== tab.id) {
      violations.push(`#${panel.id} does not point back to ${describe(tab)}`);
    }
  }
}

const sidebarToggle = document.getElementById("sidebar-toggle");
const sidebar = document.getElementById("sidebar");
if (!sidebarToggle || !sidebar) {
  violations.push("sidebar drawer controls are missing");
} else {
  if (sidebarToggle.getAttribute("aria-controls") !== sidebar.id) {
    violations.push("#sidebar-toggle does not control #sidebar");
  }
  if (!['true', 'false'].includes(sidebarToggle.getAttribute("aria-expanded") ?? "")) {
    violations.push("#sidebar-toggle has invalid aria-expanded");
  }
}

const dialogs = [...document.querySelectorAll(".overlay, #lightbox")];
if (!document.getElementById("lightbox")) violations.push("#lightbox dialog is missing");
for (const dialog of dialogs) {
  const label = describe(dialog);
  if (dialog.getAttribute("role") !== "dialog") violations.push(`${label} has no dialog role`);
  if (dialog.getAttribute("aria-modal") !== "true") violations.push(`${label} is not aria-modal`);
  if (!ariaName(dialog)) violations.push(`${label} dialog has no accessible name`);
}

for (const id of ["header-status", "setup-banner", "composer-hint", "toast-root"]) {
  const status = document.getElementById(id);
  if (!status) {
    violations.push(`#${id} status region is missing`);
    continue;
  }
  if (status.getAttribute("role") !== "status") violations.push(`#${id} has no status role`);
  if (status.getAttribute("aria-live") !== "polite") violations.push(`#${id} is not aria-live=polite`);
}

if (violations.length) {
  console.error(`ACCESSIBILITY_SMOKE_FAIL (${violations.length})`);
  for (const violation of violations) console.error(`- ${violation}`);
  process.exitCode = 1;
} else {
  console.log(
    `ACCESSIBILITY_SMOKE_OK ${document.querySelectorAll("button").length} buttons ${document.querySelectorAll("input, select, textarea").length} controls ${dialogs.length} dialogs`,
  );
}
