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
    { tag: "path", attrs: { d: "M7 9V5h10v4" } },
    { tag: "path", attrs: { d: "M6 15H5a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-1" } },
    { tag: "rect", attrs: { x: "7", y: "13", width: "10", height: "6", rx: "1" } },
  ],
  sparkle: [
    { tag: "path", attrs: { d: "M12 4l1.5 4.8L18 10.3l-4.5 1.5L12 16.5l-1.5-4.7L6 10.3l4.5-1.5L12 4z" } },
    { tag: "path", attrs: { d: "M18 15l.6 1.9 1.9.6-1.9.6-.6 1.9-.6-1.9-1.9-.6 1.9-.6.6-1.9z" } },
  ],
  shield: [
    { tag: "path", attrs: { d: "M12 4l6 2.5v4.5c0 4-2.5 7.2-6 8.8-3.5-1.6-6-4.8-6-8.8V6.5L12 4z" } },
    { tag: "path", attrs: { d: "M9.5 11.8l1.7 1.7 3.3-3.5" } },
  ],
  theme: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "4" } },
    { tag: "path", attrs: { d: "M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M17.7 6.3l-1.4 1.4M7.7 16.3l-1.4 1.4" } },
  ],
  gear: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "2.8" } },
    { tag: "path", attrs: { d: "M12 4.5v2M12 17.5v2M4.5 12h2M17.5 12h2M6.7 6.7l1.4 1.4M15.9 15.9l1.4 1.4M17.3 6.7l-1.4 1.4M8.1 15.9l-1.4 1.4" } },
  ],
  logout: [
    { tag: "path", attrs: { d: "M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19H10" } },
    { tag: "path", attrs: { d: "M14.5 8.5L18.5 12l-4 3.5M18 12H9.5" } },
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
  portfolio: [
    { tag: "rect", attrs: { x: "4", y: "4", width: "7", height: "7", rx: "1" } },
    { tag: "rect", attrs: { x: "13", y: "4", width: "7", height: "7", rx: "1" } },
    { tag: "rect", attrs: { x: "4", y: "13", width: "7", height: "7", rx: "1" } },
    { tag: "path", attrs: { d: "M13 16.5h7M16.5 13v7" } },
  ],
  inventory: [
    { tag: "path", attrs: { d: "M4 8l8-4 8 4-8 4-8-4z" } },
    { tag: "path", attrs: { d: "M4 8v8l8 4 8-4V8M12 12v8" } },
  ],
  projects: [
    { tag: "path", attrs: { d: "M5 5h14v14H5z" } },
    { tag: "path", attrs: { d: "M8 9h8M8 13h8M8 17h5" } },
    { tag: "path", attrs: { d: "M4 5l-2 2M20 5l2 2" } },
  ],
  payroll: [
    { tag: "rect", attrs: { x: "4", y: "5", width: "16", height: "14", rx: "2" } },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "2.5" } },
    { tag: "path", attrs: { d: "M8 16h8" } },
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
  svg.setAttribute("stroke-width", "1.65");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("sa-icon");
  for (const shape of SHAPES[name] ?? SHAPES.overview!) appendShape(svg, shape);
  return svg;
}
