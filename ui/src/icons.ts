// SPDX-License-Identifier: MIT
// Monochrome 1-stroke inline SVG icons for the shell toolbar and navigation.
// Built with createElementNS on the fixed SVG namespace (never innerHTML or
// style attributes) so strict `style-src 'self'` CSP stays intact. This file
// intentionally does not export h()/createElement.

const SVG_NS = "http://www.w3.org/2000/svg";
const VIEWBOX = "0 0 24 24";

type Shape = Array<{ tag: "path" | "rect" | "circle" | "line" | "polyline"; attrs: Record<string, string> }>;

const SHAPES: Record<string, Shape> = {
  menu: [
    { tag: "path", attrs: { d: "M4 7h16M4 12h16M4 17h16" } },
  ],
  plus: [
    { tag: "path", attrs: { d: "M12 5v14M5 12h14" } },
  ],
  printer: [
    { tag: "path", attrs: { d: "M7 9V4h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" } },
    { tag: "rect", attrs: { x: "7", y: "14", width: "10", height: "7", rx: "1" } },
    { tag: "circle", attrs: { cx: "17.5", cy: "11.5", r: "0.8", fill: "currentColor", stroke: "none" } },
  ],
  sparkle: [
    { tag: "path", attrs: { d: "M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" } },
    { tag: "path", attrs: { d: "M18.5 15.5l.7 2.3 2.3.7-2.3.7-.7 2.3-.7-2.3-2.3-.7 2.3-.7.7-2.3z" } },
  ],
  shield: [
    { tag: "path", attrs: { d: "M12 3l7 3v5c0 4.6-2.9 8.3-7 10-4.1-1.7-7-5.4-7-10V6l7-3z" } },
    { tag: "path", attrs: { d: "M9.5 12l1.8 1.8 3.4-3.6" } },
  ],
  gear: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "3.2" } },
    { tag: "path", attrs: { d: "M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" } },
  ],
  logout: [
    { tag: "path", attrs: { d: "M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4" } },
    { tag: "path", attrs: { d: "M14 8l4 4-4 4M18 12H9" } },
  ],
  overview: [
    { tag: "rect", attrs: { x: "4", y: "4", width: "6.5", height: "6.5", rx: "1" } },
    { tag: "rect", attrs: { x: "13.5", y: "4", width: "6.5", height: "6.5", rx: "1" } },
    { tag: "rect", attrs: { x: "4", y: "13.5", width: "6.5", height: "6.5", rx: "1" } },
    { tag: "rect", attrs: { x: "13.5", y: "13.5", width: "6.5", height: "6.5", rx: "1" } },
  ],
  ledger: [
    { tag: "path", attrs: { d: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4z" } },
    { tag: "path", attrs: { d: "M5 17a3 3 0 0 1 3-3h11M9 8h6" } },
  ],
  receivables: [
    { tag: "path", attrs: { d: "M5 7h14l-1.5 9.5a2 2 0 0 1-2 1.5H8.5a2 2 0 0 1-2-1.5L5 7z" } },
    { tag: "path", attrs: { d: "M9 7V5a3 3 0 0 1 6 0v2" } },
  ],
  payables: [
    { tag: "path", attrs: { d: "M4 20V8l6-4 6 4v12M16 11h4v9M8 11h4M8 15h4" } },
  ],
  treasury: [
    { tag: "path", attrs: { d: "M3 9l9-5 9 5M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18" } },
  ],
  reports: [
    { tag: "path", attrs: { d: "M5 20V10M12 20V4M19 20v-7" } },
    { tag: "line", attrs: { x1: "3", y1: "20", x2: "21", y2: "20" } },
  ],
  close: [
    { tag: "path", attrs: { d: "M6 6l12 12M18 6L6 18" } },
  ],
  inbox: [
    { tag: "path", attrs: { d: "M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5z" } },
    { tag: "path", attrs: { d: "M4 13h4l1.5 2h5L16 13h4" } },
  ],
};

function appendShape(svg: SVGSVGElement, shape: Shape[number]): void {
  const node = document.createElementNS(SVG_NS, shape.tag);
  for (const [key, value] of Object.entries(shape.attrs)) node.setAttribute(key, value);
  svg.appendChild(node);
}

/** Return a decorative 18x18 monochrome icon (currentColor, no inline style). */
export function icon(name: string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", VIEWBOX);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("sa-icon");
  for (const shape of SHAPES[name] ?? SHAPES.overview!) appendShape(svg, shape);
  return svg;
}

/** Element used as a hit area for an icon (no HTML strings, no handlers). */
export function iconHost(name: string, size = 18): HTMLElement {
  const span = document.createElement("span");
  span.className = "sa-icon-host";
  span.appendChild(icon(name, size));
  return span;
}
