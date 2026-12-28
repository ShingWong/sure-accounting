// SPDX-License-Identifier: MIT
// Runtime adapter over the generated static vertical UI registry. Exposes
// vertical nav groups, portal nav items and vertical screen mounts without
// leaking compiled modules into Flag-OFF builds.

import { getVerticalUiModule, REGISTERED_VERTICAL_IDS } from "./generated/vertical-ui.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";

type Rec = Record<string, any>;

export interface VerticalNavLeaf {
  screen: string;
  label: string;
  title?: string;
}

export interface VerticalNavGroup {
  id: string;
  label: string;
  icon: string;
  title?: string;
  items: VerticalNavLeaf[];
}

function enabledVerticalIds(session: Rec): string[] {
  const configured = Array.isArray(session?.verticals) ? session.verticals : [];
  const enabled = new Set<string>(
    configured.filter((entry: Rec) => entry && entry.enabled === true).map((entry: Rec) => String(entry.id)),
  );
  return [...REGISTERED_VERTICAL_IDS].filter((id) => enabled.has(id));
}

function moduleFor(id: string): Rec | null {
  return (getVerticalUiModule(id) as Rec | null) ?? null;
}

function normalizeLeaf(value: unknown): VerticalNavLeaf | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Rec;
  if (typeof record.screen !== "string" || record.screen.trim() === "") return null;
  return {
    screen: record.screen,
    label: String(record.label ?? record.title ?? record.screen),
    ...(record.title !== undefined ? { title: String(record.title) } : {}),
  };
}

export function verticalNavGroups(session: Rec): VerticalNavGroup[] {
  const groups: VerticalNavGroup[] = [];
  for (const id of enabledVerticalIds(session)) {
    const mod = moduleFor(id);
    if (!mod) continue;
    const source = typeof mod.navGroups === "function" ? mod.navGroups(session) : mod.default?.navGroups?.(session);
    if (!Array.isArray(source)) continue;
    for (const raw of source) {
      if (!raw || typeof raw !== "object") continue;
      const group = raw as Rec;
      const items = (Array.isArray(group.items) ? group.items : [])
        .map(normalizeLeaf)
        .filter((item: VerticalNavLeaf | null): item is VerticalNavLeaf => item !== null);
      if (items.length === 0) continue;
      groups.push({
        id: String(group.id ?? `${id}-vertical`),
        label: String(group.label ?? id),
        icon: String(group.icon ?? "ledger"),
        ...(group.title !== undefined ? { title: String(group.title) } : {}),
        items,
      });
    }
  }
  return groups;
}

export function verticalPortalNavItems(session: Rec): VerticalNavLeaf[] {
  const items: VerticalNavLeaf[] = [];
  const seen = new Set<string>();
  const add = (leaf: VerticalNavLeaf | null): void => {
    if (!leaf || seen.has(`${leaf.screen}:${leaf.label}`)) return;
    seen.add(`${leaf.screen}:${leaf.label}`);
    items.push(leaf);
  };
  for (const id of enabledVerticalIds(session)) {
    const mod = moduleFor(id);
    if (!mod) continue;
    const portalSource =
      typeof mod.portalNavItems === "function"
        ? mod.portalNavItems(session)
        : mod.default?.portalNavItems?.(session);
    if (Array.isArray(portalSource)) {
      for (const raw of portalSource) add(normalizeLeaf(raw));
      continue;
    }
    const groupSource =
      typeof mod.navGroups === "function" ? mod.navGroups(session) : mod.default?.navGroups?.(session);
    if (Array.isArray(groupSource)) {
      for (const raw of groupSource) {
        const group = raw as Rec;
        for (const item of Array.isArray(group.items) ? group.items : []) add(normalizeLeaf(item));
      }
    }
  }
  return items;
}

export function portalHomeScreen(session: Rec): string | null {
  return verticalPortalNavItems(session)[0]?.screen ?? null;
}

export function portalShell(session: Rec): {
  readonly mode: "portal";
  readonly home: string | null;
  readonly navItems: readonly VerticalNavLeaf[];
  readonly showCoreNavigation: false;
} {
  const navItems = verticalPortalNavItems(session);
  return {
    mode: "portal",
    home: navItems[0]?.screen ?? null,
    navItems,
    showCoreNavigation: false,
  };
}

export function isVerticalPortalScreen(session: Rec, name: string): boolean {
  return verticalPortalNavItems(session).some((item) => item.screen === name);
}

export function isCompiledVerticalScreen(name: string): boolean {
  if (!name) return false;
  for (const id of REGISTERED_VERTICAL_IDS) {
    const mod = moduleFor(id);
    if (!mod) continue;
    if (Array.isArray(mod.screenIds) && mod.screenIds.map(String).includes(name)) return true;
    if (typeof mod.renderScreen === "function" && name.startsWith(`vertical:${id}:`)) return true;
  }
  return false;
}

export function verticalScreenTitle(name: string): string | null {
  for (const id of REGISTERED_VERTICAL_IDS) {
    const mod = moduleFor(id);
    if (!mod) continue;
    if (typeof mod.screenTitle === "function") {
      const title = mod.screenTitle(name);
      if (typeof title === "string" && title.length > 0) return title;
    }
    if (mod.screenTitles && typeof mod.screenTitles === "object" && typeof mod.screenTitles[name] === "string") {
      return mod.screenTitles[name];
    }
  }
  return null;
}

export function verticalScreenHandle(name: string, ctx: ScreenContext): ScreenHandle | null {
  for (const id of REGISTERED_VERTICAL_IDS) {
    const mod = moduleFor(id);
    if (!mod) continue;
    const render =
      typeof mod.renderScreen === "function"
        ? mod.renderScreen
        : mod.default && typeof mod.default.renderScreen === "function"
          ? mod.default.renderScreen
          : null;
    if (!render) continue;
    const result = render(name, ctx);
    if (!result) continue;
    if (typeof result === "object" && "element" in result && result.element) {
      return result as ScreenHandle;
    }
    if (typeof HTMLElement !== "undefined" && result instanceof HTMLElement) {
      return { element: result };
    }
  }
  return null;
}
