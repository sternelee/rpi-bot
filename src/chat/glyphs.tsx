// 聊天界面自绘的线性图标，20×20 画布，参考 nsh gallery 的 chat demo。
import { Canvas, type CanvasRenderingContext2D } from "nsh";

export type GlyphName =
  | "copy"
  | "regenerate"
  | "stop"
  | "globe"
  | "terminal"
  | "close"
  | "caret-down"
  | "alert"
  | "check"
  | "brain"
  | "file"
  | "send"
  | "plus"
  | "arrow-down"
  | "folder"
  | "users"
  | "search";

type Draw = (cx: CanvasRenderingContext2D) => void;

const line = (cx: CanvasRenderingContext2D, points: number[]) => {
  cx.beginPath();
  cx.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) cx.lineTo(points[i], points[i + 1]);
  cx.stroke();
};

const rect = (
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill = false,
) => {
  cx.beginPath();
  cx.roundRect(x, y, w, h, r);
  if (fill) cx.fill();
  else cx.stroke();
};

const arc = (
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  from = 0,
  to = Math.PI * 2,
) => {
  cx.beginPath();
  cx.arc(x, y, r, from, to);
  cx.stroke();
};

const glyphs: Record<GlyphName, Draw> = {
  copy: (c) => {
    rect(c, 7, 7, 10, 10, 2.5);
    line(c, [13, 4.5, 13, 4, 12, 3, 4, 3, 3, 4, 3, 12, 4, 13, 4.5, 13]);
  },
  regenerate: (c) => {
    arc(c, 10, 10, 6, -Math.PI * 0.25, Math.PI * 1.45);
    line(c, [14.5, 2.5, 14.5, 6, 11, 6]);
  },
  stop: (c) => rect(c, 5, 5, 10, 10, 2.5, true),
  globe: (c) => {
    arc(c, 10, 10, 7);
    c.beginPath();
    c.ellipse(10, 10, 3, 7, 0, 0, Math.PI * 2);
    c.stroke();
    line(c, [3, 10, 17, 10]);
  },
  terminal: (c) => {
    rect(c, 2.5, 4, 15, 12, 2.5);
    line(c, [6, 8, 8.5, 10, 6, 12]);
    line(c, [10.5, 12.5, 14, 12.5]);
  },
  close: (c) => {
    line(c, [5.5, 5.5, 14.5, 14.5]);
    line(c, [14.5, 5.5, 5.5, 14.5]);
  },
  "caret-down": (c) => line(c, [6, 8, 10, 12, 14, 8]),
  alert: (c) => {
    arc(c, 10, 10, 7);
    line(c, [10, 6, 10, 11]);
    line(c, [10, 13.8, 10, 14]);
  },
  check: (c) => line(c, [4.5, 10.5, 8.5, 14, 15.5, 6]),
  brain: (c) => {
    c.beginPath();
    c.moveTo(10, 4.5);
    c.bezierCurveTo(5, 2.5, 2.5, 7, 4.5, 10);
    c.bezierCurveTo(2.5, 13.5, 6, 17, 10, 15.5);
    c.bezierCurveTo(14, 17, 17.5, 13.5, 15.5, 10);
    c.bezierCurveTo(17.5, 7, 15, 2.5, 10, 4.5);
    c.stroke();
    line(c, [10, 4.5, 10, 15.5]);
  },
  file: (c) => {
    line(c, [5, 3, 12, 3, 15.5, 6.5, 15.5, 17, 5, 17, 5, 3]);
    line(c, [12, 3, 12, 6.5, 15.5, 6.5]);
  },
  send: (c) => {
    line(c, [10, 16, 10, 4]);
    line(c, [5, 9, 10, 4, 15, 9]);
  },
  plus: (c) => {
    line(c, [10, 5, 10, 15]);
    line(c, [5, 10, 15, 10]);
  },
  "arrow-down": (c) => {
    line(c, [10, 4, 10, 16]);
    line(c, [5, 11, 10, 16, 15, 11]);
  },
  folder: (c) => {
    line(c, [3, 5.5, 8, 5.5, 9.6, 7.2, 17, 7.2, 17, 15.5, 3, 15.5, 3, 5.5]);
  },
  users: (c) => {
    arc(c, 7.5, 7.2, 2.7);
    line(c, [2.5, 16, 2.5, 14.8, 3.4, 13.2, 5, 12.6, 10, 12.6, 11.6, 13.2, 12.5, 14.8, 12.5, 16]);
    arc(c, 14.6, 7.8, 2.1);
    line(c, [15, 12.6, 16.4, 13.1, 17.5, 14.6, 17.5, 16]);
  },
  search: (c) => {
    arc(c, 9, 9, 5.5);
    line(c, [13.2, 13.2, 17, 17]);
  },
};

/** 按 `tint` 描边的一个图标。 */
export function Glyph(props: { name: GlyphName; size?: number; tint: string }) {
  const size = props.size ?? 20;
  return (
    <Canvas
      style={{ pointerEvents: "none", width: size, height: size }}
      draw={(cx, { width }) => {
        cx.scale(width / 20, width / 20);
        cx.strokeStyle = props.tint;
        cx.fillStyle = props.tint;
        cx.lineWidth = 1.6;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        glyphs[props.name](cx);
      }}
    />
  );
}
