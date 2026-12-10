// GIF overlays: pure functions from frame metadata to draw operations, and a
// small painter that applies them to a 2D canvas context.
//
// Operations, in GIF pixels:
//   { kind: "circle", x, y, r, color, lineWidth }      orange ring at a click
//   { kind: "arrow", x1, y1, x2, y2, color, lineWidth } red arrow for a drag
//   { kind: "label", x, y, text, color, background, fontSize, padding }  bottom left
//   { kind: "bar", x, y, width, height, color }         progress along the bottom
//   { kind: "text", x, y, text, color, fontSize, align } watermark, bottom right

import { cleanLine, oneLine } from "./util.js";

export const COLORS = { click: "#FF8C00", drag: "#E5322D", bar: "#FF8C00", label: "#000000", labelText: "#FFFFFF", watermark: "#FFFFFF", watermarkOutline: "#000000" };
export const WATERMARK_TEXT = "Familiar";
// Named fonts first: a worker's canvas may map the bare generic family to a serif.
const FONT = "Helvetica, Arial, \"Liberation Sans\", sans-serif";
const CLICK_ACTIONS = new Set(["left_click", "right_click", "double_click", "triple_click"]);

export const DEFAULT_OPTIONS = {
  showClickIndicators: true,
  showDragPaths: true,
  showActionLabels: true,
  showProgressBar: true,
  showWatermark: false
};

/** Export options with Familiar's defaults (watermark off). */
export function overlayOptions(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const out = { ...DEFAULT_OPTIONS };
  for (const k of Object.keys(DEFAULT_OPTIONS)) if (typeof o[k] === "boolean") out[k] = o[k];
  return out;
}

function hostOf(url) {
  const s = String(url || "");
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    return u.host || s;
  } catch {
    return s;
  }
}

/**
 * A short label for what happened before a frame: the caller's
 * action_summary when it gave one, else generated from the tool and its args.
 * Everything that came from a model or a page goes through cleanLine.
 */
export function frameLabel(tool, args = {}) {
  const a = args || {};
  if (typeof a.action_summary === "string" && a.action_summary.trim()) return cleanLine(a.action_summary, 60);
  if (tool === "navigate") {
    const url = String(a.url || "");
    if (url === "back") return "Go back";
    if (url === "forward") return "Go forward";
    return `Go to ${cleanLine(hostOf(url), 60)}`;
  }
  if (tool !== "computer") return cleanLine(tool, 40);
  switch (a.action) {
    case "left_click":
      return "Click";
    case "right_click":
      return "Right click";
    case "double_click":
      return "Double click";
    case "triple_click":
      return "Triple click";
    case "type":
      return `Type ${oneLine(a.text, 40)}`;
    case "insert_text":
      return `Insert ${oneLine(a.text, 40)}`;
    case "key":
      return `Press ${cleanLine(a.text, 40)}`;
    case "scroll":
      return `Scroll ${cleanLine(a.scroll_direction || "down", 10)}`;
    case "scroll_to":
      return "Scroll to element";
    case "left_click_drag":
      return "Drag";
    case "hover":
      return "Hover";
    case "wait":
      return "Wait";
    case "screenshot":
      return "";
    default:
      return cleanLine(a.action || "", 30);
  }
}

/**
 * Draw operations for one frame.
 * frame: { action, coordinate, start_coordinate, label, viewport: { w, h } }
 * ctx:   { index, total, width, height, options }  (GIF size in pixels)
 */
export function overlayOps(frame, { index = 0, total = 1, width, height, options } = {}) {
  const o = overlayOptions(options);
  const ops = [];
  const vw = frame && frame.viewport && frame.viewport.w > 0 ? frame.viewport.w : width;
  const vh = frame && frame.viewport && frame.viewport.h > 0 ? frame.viewport.h : height;
  const sx = width / vw;
  const sy = height / vh;
  const unit = Math.max(1, width / 800);
  const pt = (c) => (Array.isArray(c) && c.length === 2 && c.every((v) => Number.isFinite(Number(v))) ? [Number(c[0]) * sx, Number(c[1]) * sy] : null);

  const end = pt(frame && frame.coordinate);
  const start = pt(frame && frame.start_coordinate);
  if (o.showDragPaths && frame && frame.action === "left_click_drag" && start && end) {
    ops.push({ kind: "arrow", x1: start[0], y1: start[1], x2: end[0], y2: end[1], color: COLORS.drag, lineWidth: Math.round(3 * unit) });
  } else if (o.showClickIndicators && frame && CLICK_ACTIONS.has(frame.action) && end) {
    ops.push({ kind: "circle", x: end[0], y: end[1], r: Math.round(14 * unit), color: COLORS.click, lineWidth: Math.round(3 * unit) });
  }

  const barH = o.showProgressBar ? Math.max(3, Math.round(4 * unit)) : 0;
  const fontSize = Math.max(10, Math.round(14 * unit));
  const pad = Math.round(8 * unit);
  if (o.showActionLabels && frame && frame.label) {
    ops.push({
      kind: "label",
      x: pad,
      y: height - barH - pad,
      text: cleanLine(frame.label, 80),
      color: COLORS.labelText,
      background: COLORS.label,
      fontSize,
      padding: Math.round(5 * unit)
    });
  }
  if (o.showProgressBar) {
    const frac = total > 0 ? Math.min(1, (index + 1) / total) : 1;
    ops.push({ kind: "bar", x: 0, y: height - barH, width: Math.round(width * frac), height: barH, color: COLORS.bar });
  }
  if (o.showWatermark) {
    // White with a dark outline, so it reads on a white page and a black one.
    const fontSize = Math.max(10, Math.round(11 * unit));
    ops.push({ kind: "text", x: width - pad, y: height - barH - pad, text: WATERMARK_TEXT, color: COLORS.watermark, outline: COLORS.watermarkOutline, outlineWidth: Math.max(2, Math.round(fontSize / 4)), fontSize, align: "right" });
  }
  return ops;
}

/** Apply draw operations to a CanvasRenderingContext2D (or OffscreenCanvas context). */
export function paintOps(ctx, ops) {
  for (const op of ops || []) {
    ctx.save();
    if (op.kind === "circle") {
      ctx.strokeStyle = op.color;
      ctx.lineWidth = op.lineWidth;
      ctx.beginPath();
      ctx.arc(op.x, op.y, op.r, 0, Math.PI * 2);
      ctx.stroke();
    } else if (op.kind === "arrow") {
      const ang = Math.atan2(op.y2 - op.y1, op.x2 - op.x1);
      const head = op.lineWidth * 4;
      ctx.strokeStyle = op.color;
      ctx.fillStyle = op.color;
      ctx.lineWidth = op.lineWidth;
      ctx.beginPath();
      ctx.moveTo(op.x1, op.y1);
      ctx.lineTo(op.x2, op.y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(op.x2, op.y2);
      ctx.lineTo(op.x2 - head * Math.cos(ang - Math.PI / 6), op.y2 - head * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(op.x2 - head * Math.cos(ang + Math.PI / 6), op.y2 - head * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (op.kind === "label") {
      ctx.font = `${op.fontSize}px ${FONT}`;
      ctx.textBaseline = "bottom";
      const w = ctx.measureText(op.text).width;
      ctx.fillStyle = op.background;
      ctx.globalAlpha = 0.8;
      ctx.fillRect(op.x, op.y - op.fontSize - op.padding * 2, w + op.padding * 2, op.fontSize + op.padding * 2);
      ctx.globalAlpha = 1;
      ctx.fillStyle = op.color;
      ctx.fillText(op.text, op.x + op.padding, op.y - op.padding);
    } else if (op.kind === "bar") {
      ctx.fillStyle = op.color;
      ctx.fillRect(op.x, op.y, op.width, op.height);
    } else if (op.kind === "text") {
      ctx.font = `bold ${op.fontSize}px ${FONT}`;
      ctx.textBaseline = "bottom";
      ctx.textAlign = op.align || "left";
      ctx.globalAlpha = 0.9;
      if (op.outline) {
        ctx.strokeStyle = op.outline;
        ctx.lineWidth = op.outlineWidth || 2;
        ctx.lineJoin = "round";
        ctx.strokeText(op.text, op.x, op.y);
      }
      ctx.fillStyle = op.color;
      ctx.fillText(op.text, op.x, op.y);
    }
    ctx.restore();
  }
}
