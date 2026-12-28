// SPDX-License-Identifier: MIT
// Generic dummy vertical UI mount for P0b portalShell and internal workbench tests.
import { h } from "@shing.wong/sure-ui";

const SCREEN_ID = "vertical:dummy:welcome";

export const screenIds = [SCREEN_ID] as const;

export function screenTitle(screen: string): string | null {
  return screen === SCREEN_ID ? "Dummy Widgets" : null;
}

function isEnabled(session: any): boolean {
  return Boolean(
    Array.isArray(session?.verticals) &&
      session.verticals.some((entry: any) => entry.id === "dummy" && entry.enabled === true),
  );
}

export function navGroups(_session: any): any[] {
  if (!isEnabled(_session)) return [];
  return [
    {
      id: "dummy",
      label: "Dummy",
      icon: "ledger",
      title: "Dummy Vertical",
      items: [{ screen: SCREEN_ID, label: "Dummy Widgets", title: "Dummy Widgets" }],
    },
  ];
}

export function portalNavItems(_session: any): any[] {
  if (!isEnabled(_session)) return [];
  return [{ screen: SCREEN_ID, label: "Dummy Portal", title: "Dummy Portal" }];
}

export function renderScreen(screen: string, _ctx: any): any {
  if (screen !== SCREEN_ID) return null;
  const root = h(
    "section",
    { class: "sa-screen sa-vertical-screen", "data-vertical": "dummy", "data-vertical-screen": screen },
    h("h2", null, "Dummy Vertical"),
    h("p", { class: "sa-muted" }, "Generic dummy vertical portal and workbench screen."),
  );
  return { element: root };
}

export function renderPortalScreen(screen: string, ctx: any): any {
  return renderScreen(screen, ctx);
}

export default { id: "dummy", navGroups, portalNavItems, renderScreen, renderPortalScreen };
