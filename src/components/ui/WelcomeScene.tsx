import { createUniqueId } from "solid-js";
import type { AppMode } from "../../store/appModeStore";
import { createIso, type Faces, type World } from "./isometric";

/**
 * The start page's backdrop, drawn as an isometric plate: each server prints its log on
 * continuous-form paper, and the printouts feed in under the upload card. Around them stand a rack, a
 * crash cart, a filing cabinet and archive boxes. Only the server and the printout of the picked log
 * type take the mode colour.
 *
 * Drawing units are CSS pixels at a 1440 × 900 window; the floor's origin is 100 units below the
 * card's bottom edge. Nothing but the mode changes, so the drawing is written once as markup; motion
 * is CSS (index.css, `.iso-scene`). Light comes from the left, so shadows fall to the right.
 */
const k = createIso({ precision: 1 });

/** The card's bottom edge; the drawing hangs from it. */
const CARD_BOTTOM = -100;
const VIEW = { x: -1100, y: -1000, w: 2200, h: 1400 };
const DESIGN_WIDTH = 1440;
const DESIGN_HEIGHT = 900;

const path = (cls: string, d: string, css?: string) =>
  d ? `<path class="${cls}" d="${d}"${css ? ` style="${css}"` : ""}/>` : "";
const solid = (f: Faces) =>
  path("iso-left", f.left) +
  path("iso-right", f.right) +
  path("iso-edges", f.edges) +
  path("iso-top", f.top);
const line = (a: World, b: World) => k.pathOf([k.iso(...a), k.iso(...b)], false);
/** A rectangle on a face that looks along +y (a "left" face) at depth y. */
const onLeft = (y: number, x0: number, x1: number, z0: number, z1: number) =>
  k.face([
    [x0, y, z1],
    [x1, y, z1],
    [x1, y, z0],
    [x0, y, z0],
  ]);
/** A rectangle on a face that looks along +x (a "right" face) at x. */
const onRight = (x: number, y0: number, y1: number, z0: number, z1: number) =>
  k.face([
    [x, y0, z1],
    [x, y1, z1],
    [x, y1, z0],
    [x, y0, z0],
  ]);
/** A point on a face: `u` across it, `v` up it. */
type Face = (u: number, v: number) => World;
const leftFace =
  (y: number): Face =>
  (u, v) => [u, y, v];
const rightFace =
  (x: number): Face =>
  (u, v) => [x, u, v];
/** A rounded slot on a face, from u0 to u1, centred at height v. */
function slot(at: Face, u0: number, u1: number, v: number, r: number) {
  const arc = (u: number, from: number) =>
    Array.from({ length: 7 }, (_, i) => {
      const t = ((from + 30 * i) * Math.PI) / 180;
      return at(u + r * Math.cos(t), v + r * Math.sin(t));
    });
  return k.face([...arc(u1 - r, -90), ...arc(u0 + r, 90)]);
}
/** Evenly spaced upright lines on a face: vents. */
const vents = (at: Face, u0: number, count: number, gap: number, v0: number, v1: number) =>
  Array.from({ length: count }, (_, i) => line(at(u0 + i * gap, v0), at(u0 + i * gap, v1))).join(
    "",
  );
/** A fan guard on a lid: two rings, a hub and four struts. */
function fan(x: number, y: number, z: number, r: number) {
  const struts = [45, 135, 225, 315].map((a) => {
    const t = (a * Math.PI) / 180;
    const [c, s] = [Math.cos(t), Math.sin(t)];
    return line([x + c * r * 0.25, y + s * r * 0.25, z], [x + c * r, y + s * r, z]);
  });
  return (
    k.ring("z", [x, y, z], r, 32) +
    k.ring("z", [x, y, z], r * 0.62, 24) +
    k.ring("z", [x, y, z], r * 0.25, 12) +
    struts.join("")
  );
}
/** A screw head on a lid. */
const screw = (x: number, y: number, z: number) => k.ring("z", [x, y, z], 1.3, 10);
/** Negative delays, so the first frame is already mid-motion. */
const delay = (at: number, period: number) =>
  `animation-delay:${(-(((at % period) + period) % period)).toFixed(2)}s`;
/** An LED that blinks on its own rhythm. */
const led = (d: string, seconds: number, at: number) =>
  path("iso-led", d, `animation-duration:${seconds.toFixed(2)}s;${delay(at, seconds)}`);

// ── Shadows ─────────────────────────────────────────────────────────────────────────────────────

/** How far a shadow reaches along +x and -y per unit of height (to the right on screen). */
const SUN = 0.6;

/** The shadow of a box whose top is at height h and its bottom at z0 (on the floor by default). */
function boxShadow(x: number, y: number, w: number, d: number, h: number, z0 = 0) {
  const [b, a] = [z0 * SUN, h * SUN];
  return k.face([
    [x + b, y + d - b, 0],
    [x + b, y - b, 0],
    [x + a, y - a, 0],
    [x + w + a, y - a, 0],
    [x + w + a, y + d - a, 0],
    [x + w + b, y + d - b, 0],
  ]);
}

/** The shadow of an upright cylinder: its base swept along the light. */
function diskShadow(cx: number, cy: number, r: number, h: number) {
  const a = h * SUN;
  const arc = (ox: number, oy: number, from: number): World[] =>
    Array.from({ length: 13 }, (_, i) => {
      const t = ((from + (180 * i) / 12) * Math.PI) / 180;
      return [ox + r * Math.cos(t), oy + r * Math.sin(t), 0];
    });
  return k.face([...arc(cx, cy, 45), ...arc(cx + a, cy - a, 225)]);
}

/** Where a point's shadow falls on the floor. */
const onFloor = ([x, y, z]: World): World => [x + z * SUN, y - z * SUN, 0];

// ── Cables ──────────────────────────────────────────────────────────────────────────────────────

/** A cable through world points, its corners bent with radius r: the cable and its shadow. */
function cable(points: World[], r = 6) {
  const bent: World[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1]!, points[i]!, points[i + 1]!];
    const toward = (p: World) => {
      const len = Math.hypot(p[0] - b[0], p[1] - b[1], p[2] - b[2]);
      const s = Math.min(r, len / 2) / len;
      return [0, 1, 2].map((j) => b[j]! + (p[j]! - b[j]!) * s);
    };
    const [from, to] = [toward(a), toward(c)];
    for (let step = 0; step <= 6; step++) {
      const t = step / 6;
      const [u, v, w] = [(1 - t) ** 2, 2 * (1 - t) * t, t ** 2];
      bent.push(
        [0, 1, 2].map((j) => u * from[j]! + v * b[j]! + w * to[j]!) as [number, number, number],
      );
    }
  }
  bent.push(points.at(-1)!);
  const d = k.pathOf(
    bent.map((p) => k.iso(...p)),
    false,
  );
  return {
    art: path("iso-cable", d) + path("iso-cable-core", d),
    shadow: path(
      "iso-cable-shadow",
      k.pathOf(
        bent.map((p) => k.iso(...onFloor(p))),
        false,
      ),
    ),
  };
}

/**
 * A service box let into the floor: its lid and the brush slot cables go down through, `len` long
 * along x or y.
 */
function floorBox(cx: number, cy: number, along: "x" | "y", len: number) {
  const [w, d] = along === "x" ? [len + 10, 13] : [13, len + 10];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const centre = along === "x" ? cx : cy;
  // The slot lies flat: `u` runs along it, `v` across.
  const flat: Face = along === "x" ? (u, v) => [u, cy - v, 0.4] : (u, v) => [cx + v, u, 0.4];
  return (
    path("iso-plate", k.quad(x, y, w, d, 0.4)) +
    path("iso-slot", slot(flat, centre - len / 2, centre + len / 2, 0, 2.2))
  );
}

// ── Paper ───────────────────────────────────────────────────────────────────────────────────────

/** Continuous-form paper: its width, the line pitch and how often the pattern repeats. */
const PAPER = 52;
const PITCH = 6;
const PERIOD = 72;
/** Paper speed, in units per second. */
const FEED = 14;
/** The message column's length on each line of one period. */
const MESSAGES = [14, 9, 17, 6, 12, 16, 8, 13, 5, 15, 10, 11];
/** Lines that carry on the one before (a stack trace): no time, the message indented. */
const CARRIED = new Set([4, 5]);

/** A point on a sheet: `t` along it, `c` across it. */
type Sheet = (t: number, c: number) => World;

/**
 * What is printed on a sheet between t0 and t1: sprocket holes in tear-off margins, a band every
 * three lines, and log lines in columns (time, level, message).
 */
function print(at: Sheet, t0: number, t1: number) {
  const ink = { time: "", level: "", text: "", holes: "", bands: "", tear: "" };
  for (let i = Math.ceil(t0 / PITCH); i * PITCH < t1; i++) {
    const t = i * PITCH + PITCH / 2;
    const n = ((i % MESSAGES.length) + MESSAGES.length) % MESSAGES.length;
    const len = MESSAGES[n]!;
    if (CARRIED.has(n)) {
      ink.text += line(at(t, -4), at(t, -4 + len));
      continue;
    }
    ink.time += line(at(t, -16), at(t, -9.5));
    ink.level += line(at(t, -7.5), at(t, -5));
    ink.text += line(at(t, -2.5), at(t, -2.5 + len));
  }
  for (let t = Math.ceil(t0 / 8) * 8 + 4; t < t1; t += 8) {
    ink.holes += [-22, 22].map((c) => k.ring("z", at(t, c), 1.5, 12)).join("");
  }
  for (let t = Math.floor(t0 / 36) * 36; t < t1; t += 36) {
    const [a, b] = [Math.max(t, t0), Math.min(t + 18, t1)];
    if (a < b) ink.bands += k.face([at(a, -18.5), at(b, -18.5), at(b, 18.5), at(a, 18.5)]);
  }
  ink.tear = line(at(t0, -18.5), at(t1, -18.5)) + line(at(t0, 18.5), at(t1, 18.5));
  // Where the fanfold creases, between pages.
  for (let t = Math.ceil(t0 / PERIOD) * PERIOD; t < t1; t += PERIOD) {
    if (t > t0) ink.tear += line(at(t, -26), at(t, 26));
  }
  return (
    path("iso-band", ink.bands) +
    path("iso-tear", ink.tear) +
    path("iso-ink-faint", ink.time) +
    path("iso-ink-level", ink.level) +
    path("iso-ink", ink.text) +
    path("iso-hole", ink.holes)
  );
}

/** A printout running `length` units along [ux, uy] from (sx, sy), the print moving with it. */
function feed(n: number, sx: number, sy: number, [ux, uy]: [number, number], length: number) {
  const [vx, vy] = [-uy, ux];
  const at: Sheet = (t, c) => [sx + ux * t + vx * c, sy + uy * t + vy * c, 0.5];
  const half = PAPER / 2;
  const sheet = k.face([at(0, -half), at(length, -half), at(length, half), at(0, half)]);
  // The paper's own shadow, a hair to its right.
  const lift = k.shift(1.2, -1.2);
  const move = k.shift(ux * PERIOD, uy * PERIOD);
  const seconds = PERIOD / FEED;
  return (
    `<defs><clipPath id="ID-paper-${n}"><path d="${sheet}"/></clipPath></defs>` +
    path("iso-paper-shadow", sheet, `translate:${lift.x}px ${lift.y}px`) +
    path("iso-paper", sheet) +
    `<g clip-path="url(#ID-paper-${n})"><g class="iso-feed" style="--fx:${move.x}px;--fy:${move.y}px;animation-duration:${seconds}s;${delay(n * 1.7, seconds)}">` +
    print(at, -PERIOD, length) +
    `</g></g>`
  );
}

// ── Servers ─────────────────────────────────────────────────────────────────────────────────────

type Machine = {
  /** Its centre on the floor, for depth order. */
  at: [number, number];
  /**
   * Its classes: the log type it stands for (its parts take the mode colour when that type is
   * picked), and `iso-wide` or `iso-mid` for those left out on narrower screens.
   */
  cls: string;
  art: string;
  /** Markup for the shadows it casts on the floor. */
  shadow: string;
  /** Its printout and the classes that hide it, when they differ from the server's. */
  paper?: string;
  paperCls?: string;
};

/** Small feet under a box's visible corners, `lift` tall. */
const feet = (x: number, y: number, w: number, d: number, lift: number, inset = 7) =>
  [
    [x + inset, y + d - inset],
    [x + w - inset, y + d - inset],
    [x + w - inset, y + inset],
  ]
    .map(([fx, fy]) => solid(k.cylinder({ x: fx!, y: fy!, radius: 2.6, z: 0, h: lift })))
    .join("");

/**
 * Nginx: an edge proxy with a row of ports, three of them patched through to the PM2 apps; the
 * printout leaves through a slot in its side.
 */
function gateway(cx: number, cy: number): Machine {
  const [w, d, h, lift] = [124, 76, 26, 2.5];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const [front, side, lid] = [y + d, x + w, lift + h];
  const ports = Array.from({ length: 8 }, (_, i) => x + 34 + i * 10);
  const portZ = lift + 6;
  const rj45 = (px: number) =>
    k.face(
      (
        [
          [px, portZ + 7],
          [px + 7, portZ + 7],
          [px + 7, portZ + 1.6],
          [px + 5, portZ + 1.6],
          [px + 5, portZ],
          [px + 2, portZ],
          [px + 2, portZ + 1.6],
          [px, portZ + 1.6],
        ] as const
      ).map(([u, v]) => [u, front, v] as World),
    );
  // Three ports are patched: their cables drop to the floor and go down through a floor box.
  const patched = [1, 2, 3];
  const box = { x: ports[2]! + 3.5, y: front + 36 };
  const cables = patched.map((i) => {
    const c = ports[i]! + 3.5;
    const end = box.x + (c - box.x) * 0.6;
    return cable([
      [c, front + 6, portZ + 3.5],
      [c, front + 13, portZ + 3.5],
      [c, front + 13, 1.6],
      [c, box.y - 12, 1.6],
      [end, box.y - 2, 1.6],
      [end, box.y, -3],
    ]);
  });
  return {
    at: [cx, cy],
    cls: "iso-nginx iso-wide",
    shadow: path("iso-shadow", boxShadow(x, y, w, d, lid)) + cables.map((c) => c.shadow).join(""),
    paper: feed(0, cx, cy, [1, 0], -200 - cx),
    art:
      floorBox(box.x, box.y, "x", 24) +
      feet(x, y, w, d, lift, 9) +
      solid(k.slab({ x, y, z: lift, w, d, h, r: 3 })) +
      path(
        "iso-etch",
        // On the lid: a panel with screws, two fan guards, vents and a rating plate.
        k.quad(x + 8, y + 8, w - 16, d - 16, lid) +
          [
            [x + 13, y + 13],
            [side - 13, y + 13],
            [x + 13, front - 13],
            [side - 13, front - 13],
          ]
            .map(([sx, sy]) => screw(sx!, sy!, lid))
            .join("") +
          fan(x + 30, y + 30, lid, 12) +
          fan(x + 58, y + 30, lid, 12) +
          Array.from({ length: 9 }, (_, i) =>
            line([x + 76 + i * 4.5, y + 16, lid], [x + 76 + i * 4.5, y + 34, lid]),
          ).join("") +
          k.quad(x + 78, y + 42, 30, 14, lid) +
          line([x + 82, y + 47, lid], [x + 100, y + 47, lid]) +
          line([x + 82, y + 51, lid], [x + 94, y + 51, lid]) +
          // In front: a name plate and the ports; on the side, two banks of vents.
          onLeft(front, x + 9, x + 25, lift + 9, lift + 18) +
          ports.map(rj45).join("") +
          vents(rightFace(side), y + 8, 6, 4, lift + 15, lift + 21) +
          vents(rightFace(side), y + 46, 6, 4, lift + 15, lift + 21),
      ) +
      path("iso-slot", onRight(side, cy - 28, cy + 28, 2.5, 5.5)) +
      path("iso-strip", line([x + 14, front - 9, lid], [x + w - 14, front - 9, lid])) +
      ports
        .map((px, i) =>
          led(
            onLeft(front, px + 2, px + 5, lift + 16, lift + 18.5),
            0.9 + ((i * 5) % 7) * 0.31,
            i * 0.37,
          ),
        )
        .join("") +
      // The plugs, then their cables.
      patched
        .map((i) =>
          solid(k.slab({ x: ports[i]! + 0.8, y: front, z: portZ + 0.8, w: 5.4, d: 6, h: 5.4 })),
        )
        .join("") +
      cables.map((c) => c.art).join(""),
  };
}

/** PM2: an open chassis with one blade per app instance; two of them restart now and then. */
function cluster(cx: number, cy: number): Machine {
  const [w, d, h] = [112, 78, 22];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const front = y + d;
  const chassis = k.openBox({ x, y, z: 0, w, d, h, wall: 4, floor: 4 });
  const blades = [0, 1, 2, 3].map((i) => {
    const box = { x: x + 8 + i * 25, y: y + 7, z: 4, w: 20, d: d - 14, h: 16 };
    const top = box.z + box.h;
    const part = k.rising(box);
    return {
      part,
      body:
        solid(part) +
        path(
          "iso-etch",
          // A heatsink, then a latch at the front end.
          k.quad(box.x + 4, box.y + 5, box.w - 8, 24, top) +
            [7, 10, 13]
              .map((u) => line([box.x + u, box.y + 7, top], [box.x + u, box.y + 27, top]))
              .join("") +
            k.quad(box.x + 4, box.y + box.d - 6, box.w - 8, 3, top),
        ) +
        path(
          "iso-strip",
          line([box.x + 10, box.y + 35, top], [box.x + 10, box.y + box.d - 10, top]),
        ),
    };
  });
  const slots = blades
    .map(({ part, body }, i) => {
      const restart = i === 1 ? "-11s" : i === 3 ? "-3.5s" : "";
      const sink = restart
        ? ` class="iso-restart" style="--drop:${part.drop}px;animation-delay:${restart}"`
        : "";
      return `<g clip-path="url(#ID-slot-${i})"><g${sink}>${body}</g></g>${path("iso-edges", part.base)}`;
    })
    .join("");
  const clips = blades
    .map(({ part }, i) => `<clipPath id="ID-slot-${i}"><path d="${part.silhouette}"/></clipPath>`)
    .join("");
  // Carry handles at both ends of the front.
  const handle = (hx: number) =>
    path(
      "iso-handle",
      k.pathOf(
        (
          [
            [hx, front, 5],
            [hx, front + 4, 6.5],
            [hx, front + 4, 15.5],
            [hx, front, 17],
          ] as const
        ).map(([px, py, pz]) => k.iso(px, py, pz)),
        false,
      ),
    );
  // Two network ports on the side, cabled down into the floor beside it.
  const side = x + w;
  const ports = [y + 50, y + 59];
  const box = { x: side + 34, y: y + 54.5 };
  const cables = ports.map((py) => {
    const end = box.y + (py - box.y) * 0.6;
    return cable([
      [side + 6, py, 11],
      [side + 13, py, 11],
      [side + 13, py, 1.6],
      [box.x - 12, py, 1.6],
      [box.x - 2, end, 1.6],
      [box.x, end, -3],
    ]);
  });
  return {
    at: [cx, cy],
    cls: "iso-pm2 iso-mid",
    shadow: path("iso-shadow", boxShadow(x, y, w, d, h)) + cables.map((c) => c.shadow).join(""),
    paper: feed(1, cx, cy + 30, [0, -1], cy + 30 + 120),
    paperCls: "iso-pm2",
    art:
      `<defs><clipPath id="ID-cavity"><path d="${chassis.rim}"/></clipPath>${clips}</defs>` +
      floorBox(box.x, box.y, "y", 20) +
      solid(chassis.outer) +
      path(
        "iso-etch",
        vents(leftFace(front), x + 30, 14, 4, 6, 15) +
          k.ring("y", [x + w - 14, front, 11], 3.2, 16) +
          k.ring("y", [x + w - 14, front, 11], 1.2, 8) +
          onRight(side, y + 10, y + 35, 6, 15) +
          onRight(side, y + 43, y + 68, 6, 15) +
          vents(rightFace(side), y + 14, 5, 4, 8, 13) +
          ports.map((py) => onRight(side, py - 3.5, py + 3.5, 7.5, 14.5)).join(""),
      ) +
      ports
        .map((py) => solid(k.slab({ x: side, y: py - 2.7, z: 8.3, w: 6, d: 5.4, h: 5.4 })))
        .join("") +
      cables.map((c) => c.art).join("") +
      led(onLeft(front, x + 12, x + 17, 8, 13), 1.1, 0) +
      led(onLeft(front, x + 20, x + 25, 8, 13), 2.3, 0.7) +
      handle(x + 5) +
      handle(x + w - 5) +
      `<g clip-path="url(#ID-cavity)">` +
      path("iso-right", chassis.innerRight) +
      path("iso-left", chassis.innerLeft + chassis.floor) +
      path("iso-edges", chassis.innerEdges) +
      slots +
      `</g>` +
      path("iso-edges", chassis.rim),
  };
}

/** A database: a stack of platters on a plinth, each with a light on its front. */
function platters(cx: number, cy: number, radius: number, count: number, h: number, at: number) {
  const base = 3;
  const lightAt = 1.05;
  const [lx, ly] = [cx + radius * Math.cos(lightAt), cy + radius * Math.sin(lightAt)];
  const [tx, ty] = [-Math.sin(lightAt) * 2.5, Math.cos(lightAt) * 2.5];
  return (
    solid(k.cylinder({ x: cx, y: cy, radius: radius + 4, z: 0, h: base })) +
    Array.from({ length: count }, (_, i) => {
      const z = base + i * (h + 2);
      const mid = z + h / 2;
      return (
        solid(k.cylinder({ x: cx, y: cy, radius, z, h })) +
        led(
          k.face([
            [lx - tx, ly - ty, mid + 2],
            [lx + tx, ly + ty, mid + 2],
            [lx + tx, ly + ty, mid - 2],
            [lx - tx, ly - ty, mid - 2],
          ]),
          1.7 + i * 0.8,
          at + i,
        )
      );
    }).join("")
  );
}

/** MongoDB: a replica set, the primary in front; its writes travel out to the secondaries. */
function replicaSet(cx: number, cy: number): Machine {
  const r = 40;
  const height = 3 + 3 * 15 - 2;
  const top: World = [cx, cy, height];
  const secondaries: [number, number][] = [
    [cx - 130, cy - 20],
    [cx - 40, cy - 130],
  ];
  const links = secondaries.map(([sx, sy]) =>
    cable([
      [cx, cy, 1.6],
      [sx, sy, 1.6],
    ]),
  );
  return {
    at: [cx, cy],
    cls: "iso-mongo iso-wide",
    shadow:
      path(
        "iso-shadow",
        diskShadow(cx, cy, r + 4, height) +
          secondaries.map(([sx, sy]) => diskShadow(sx, sy, 30, 25)).join(""),
      ) + links.map((l) => l.shadow).join(""),
    paper: feed(2, cx, cy, [0, 1], -250 - cy),
    art:
      links.map((l) => l.art).join("") +
      secondaries
        .map(([sx, sy], i) =>
          path(
            "iso-sync",
            line([cx, cy, 1.6], [sx, sy, 1.6]),
            `--len:${Math.hypot(cx - sx, cy - sy).toFixed(0)}px;${delay(i * 1.6, 3.2)}`,
          ),
        )
        .join("") +
      secondaries
        .map(
          ([sx, sy], i) =>
            platters(sx, sy, 26, 2, 10, i * 1.3) +
            path("iso-etch", k.ring("z", [sx, sy, 3 + 24], 16, 40)),
        )
        .join("") +
      platters(cx, cy, r, 3, 13, 0.4) +
      path(
        "iso-etch",
        k.ring("z", top, 27, 48) +
          k.ring("z", top, 8, 24) +
          [0, 90, 180, 270]
            .map((a) => {
              const t = ((a + 45) * Math.PI) / 180;
              return screw(cx + Math.cos(t) * 34, cy + Math.sin(t) * 34, height);
            })
            .join(""),
      ),
  };
}

/** Log files: a fanfold stack of the same paper, feeding the printout off its top. */
function fanfold(cx: number, cy: number): Machine {
  const [w, d] = [64, PAPER];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const sheets = 14;
  const h = sheets * 1.5;
  const at: Sheet = (t, c) => [x + w - t, cy - c, h];
  return {
    at: [cx, cy],
    cls: "iso-logs iso-mid",
    shadow: path("iso-shadow", boxShadow(x, y, w, d, h)),
    paper: feed(3, x + w - 4, cy, [-1, 0], x + w - 4 + 150),
    paperCls: "iso-logs",
    art:
      solid(k.slab({ x, y, z: 0, w, d, h })) +
      path(
        "iso-etch",
        Array.from({ length: sheets - 1 }, (_, i) => {
          const z = (i + 1) * 1.5;
          // The folds alternate ends, so every other sheet's edge stands a little proud.
          const lip = i % 2 ? 0 : 0.8;
          return (
            line([x + 2, y + d, z], [x + w + lip, y + d, z]) +
            line([x + w + lip, y, z], [x + w + lip, y + d, z])
          );
        }).join(""),
      ) +
      print(at, 0, w),
  };
}

/** Old logs, boxed: two archive boxes side by side and a third on top of them. */
function archive(cx: number, cy: number): Machine {
  const [w, d, h, lid] = [44, 32, 24, 6];
  const [x, y] = [cx - (2 * w + 3) / 2, cy - d / 2];
  const box = (bx: number, by: number, bz: number) => {
    const [front, side] = [by + d, bx + w];
    return (
      solid(k.slab({ x: bx, y: by, z: bz, w, d, h: h - lid + 1 })) +
      solid(k.slab({ x: bx - 1, y: by - 1, z: bz + h - lid, w: w + 2, d: d + 2, h: lid })) +
      path(
        "iso-slot",
        slot(leftFace(front), bx + w / 2 - 6, bx + w / 2 + 6, bz + 12.5, 1.6) +
          slot(rightFace(side), by + d / 2 - 6, by + d / 2 + 6, bz + 12.5, 1.6),
      ) +
      path(
        "iso-etch",
        onLeft(front, bx + 5, bx + 15, bz + 3, bz + 10) +
          line([bx + 7, front, bz + 7.5], [bx + 13, front, bz + 7.5]) +
          line([bx + 7, front, bz + 5.5], [bx + 11, front, bz + 5.5]),
      )
    );
  };
  const top = { x: x + 22, y: y + 1 };
  return {
    at: [cx, cy],
    cls: "iso-mid",
    shadow: path(
      "iso-shadow",
      boxShadow(x, y, w, d, h) +
        boxShadow(x + w + 3, y, w, d, h) +
        boxShadow(top.x, top.y, w, d, 2 * h),
    ),
    art: box(x, y, 0) + box(x + w + 3, y, 0) + box(top.x, top.y, h),
  };
}

/** A rack behind the proxy: a UPS, three servers, a switch and a patch panel. */
function rack(cx: number, cy: number): Machine {
  const [w, d, h, lift] = [56, 62, 124, 3];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const [front, side, top] = [y + d, x + w, lift + h];
  const face = leftFace(front);
  const [u0, u1] = [x + 6, side - 6];
  const unit = (z0: number, z1: number) => onLeft(front, u0, u1, lift + z0, lift + z1);
  const servers = [36, 52, 68];
  return {
    at: [cx, cy],
    cls: "iso-wide",
    shadow: path("iso-shadow", boxShadow(x, y, w, d, top)),
    art:
      feet(x, y, w, d, lift, 5) +
      solid(k.slab({ x, y, z: lift, w, d, h, r: 2 })) +
      path(
        "iso-etch",
        // The rails, then each unit from the bottom up.
        line(face(u0 - 1, lift + 4), face(u0 - 1, top - 4)) +
          line(face(u1 + 1, lift + 4), face(u1 + 1, top - 4)) +
          unit(6, 26) +
          onLeft(front, x + 10, x + 22, lift + 15, lift + 22) +
          vents(face, x + 28, 7, 3, lift + 10, lift + 22) +
          unit(28, 34) +
          servers
            .map(
              (z) =>
                unit(z, z + 14) +
                [0, 1, 2]
                  .map((i) =>
                    onLeft(front, u0 + 2 + i * 10, u0 + 10 + i * 10, lift + z + 2, lift + z + 12),
                  )
                  .join(""),
            )
            .join("") +
          unit(86, 93) +
          Array.from({ length: 8 }, (_, i) =>
            onLeft(front, u0 + 3 + i * 4.2, u0 + 6 + i * 4.2, lift + 88, lift + 91),
          ).join("") +
          unit(95, 102) +
          vents(face, u0 + 3, 12, 3.4, lift + 97, lift + 100) +
          slot(face, u0 + 4, u1 - 4, lift + 108, 2.4) +
          // On the side, two panels; on top, two fans.
          onRight(side, y + 5, y + d / 2 - 1.5, lift + 5, top - 5) +
          onRight(side, y + d / 2 + 1.5, front - 5, lift + 5, top - 5) +
          vents(rightFace(side), y + 10, 5, 3, top - 22, top - 12) +
          fan(x + w / 2, y + 18, top, 10) +
          fan(x + w / 2, y + 44, top, 10),
      ) +
      servers
        .flatMap((z, i) => [
          led(onLeft(front, u1 - 6, u1 - 3, lift + z + 8, lift + z + 10.5), 1.3 + i * 0.7, i * 0.9),
          led(onLeft(front, u1 - 6, u1 - 3, lift + z + 3.5, lift + z + 6), 2.1 + i * 0.4, i * 0.5),
        ])
        .join("") +
      led(onLeft(front, u1 - 5, u1 - 2, lift + 88.5, lift + 90.5), 0.8, 0.3) +
      led(onLeft(front, x + 12, x + 15, lift + 9, lift + 11.5), 3.1, 0.2),
  };
}

/** A crash cart: a monitor and keyboard on a trolley, for reading a server's console on the spot. */
function cart(cx: number, cy: number): Machine {
  const [w, d, deck] = [52, 34, 42];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const [front, side] = [y + d, x + w];
  const post = (px: number, py: number) =>
    solid(k.slab({ x: px, y: py, z: 6, w: 2.5, d: 2.5, h: deck - 9 }));
  const screen = { y: y + 11, x0: cx - 17, x1: cx + 17, z0: deck + 12, z1: deck + 32 };
  // Console lines, newest at the bottom, and a cursor after the last one.
  const lines = [16, 22, 9, 19, 13].map((len, i) => {
    const z = screen.z1 - 3.5 - i * 3.6;
    return {
      time: line([screen.x0 + 3, screen.y, z], [screen.x0 + 8, screen.y, z]),
      text: line([screen.x0 + 10, screen.y, z], [screen.x0 + 10 + len * 0.95, screen.y, z]),
    };
  });
  const cursorZ = screen.z1 - 3.5 - 5 * 3.6;
  return {
    at: [cx, cy],
    cls: "iso-wide",
    shadow: path(
      "iso-shadow",
      boxShadow(x, y, w, d, deck) + boxShadow(cx - 20, y + 8, 40, 3, deck + 35, deck),
    ),
    art:
      [
        [x + 4, front - 4],
        [side - 4, front - 4],
        [side - 4, y + 4],
      ]
        .map(([px, py]) => solid(k.cylinder({ x: px!, y: py!, radius: 2.6, z: 0, h: 3 })))
        .join("") +
      solid(k.slab({ x, y, z: 3, w, d, h: 3 })) +
      // A stack of printouts on the lower shelf.
      solid(k.slab({ x: x + 9, y: y + 8, z: 6, w: 26, d: 18, h: 9 })) +
      path(
        "iso-etch",
        [1.5, 3, 4.5, 6, 7.5]
          .map(
            (z) =>
              line([x + 10, y + 26, 6 + z], [x + 35, y + 26, 6 + z]) +
              line([x + 35, y + 9, 6 + z], [x + 35, y + 26, 6 + z]),
          )
          .join(""),
      ) +
      post(side - 3.5, y + 1) +
      post(x + 1, front - 3.5) +
      post(side - 3.5, front - 3.5) +
      solid(k.slab({ x, y, z: deck - 3, w, d, h: 3 })) +
      // The monitor on its stand, then the keyboard in front of it.
      solid(k.slab({ x: cx - 7, y: y + 4, z: deck, w: 14, d: 9, h: 1.5 })) +
      solid(k.slab({ x: cx - 2, y: y + 8.5, z: deck + 1.5, w: 4, d: 2, h: 8 })) +
      solid(k.slab({ x: cx - 20, y: y + 8, z: deck + 9, w: 40, d: 3, h: 26, r: 1 })) +
      path("iso-folder", onLeft(screen.y, screen.x0, screen.x1, screen.z0, screen.z1)) +
      path("iso-ink-faint", lines.map((l) => l.time).join("")) +
      path("iso-ink", lines.map((l) => l.text).join("")) +
      led(onLeft(screen.y, screen.x0 + 3, screen.x0 + 6, cursorZ - 1.2, cursorZ + 1.2), 1.1, 0) +
      solid(k.slab({ x: cx - 15, y: y + 18, z: deck, w: 30, d: 11, h: 1.5, r: 1 })) +
      path(
        "iso-etch",
        [20.5, 23, 25.5]
          .map((r) => line([cx - 13, y + r, deck + 1.5], [cx + 13, y + r, deck + 1.5]))
          .join("") + k.quad(cx - 6, y + 26, 12, 1.8, deck + 1.5),
      ),
  };
}

/** A filing cabinet, its top drawer pulled out to show the folders hanging in it. */
function cabinet(cx: number, cy: number): Machine {
  const [w, d, h] = [40, 46, 66];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const front = y + d;
  const fronts = [2, 23, 44].map((z) => ({ z, top: z + 19 }));
  const pull = 18;
  const open = fronts[2]!;
  const drawer = k.openBox({
    x: x + 2.5,
    y: front,
    z: open.z,
    w: w - 5,
    d: pull,
    h: open.top - open.z,
    wall: 1.5,
    floor: 1.5,
  });
  const handle = (z: number, y0: number) =>
    path("iso-slot", slot(leftFace(y0), cx - 6, cx + 6, z, 1.3)) +
    path("iso-etch", onLeft(y0, cx - 5, cx + 5, z + 3.5, z + 6.5));
  // Folders from the back of the drawer to the front, their tabs staggered.
  const folders = [3.5, 7.5, 11.5, 15.5]
    .map((fy, i) => {
      const [y0, tab] = [front + fy, x + 7 + ((i * 11) % 22)];
      return path(
        "iso-folder",
        k.face([
          [x + 5, y0, open.z + 3],
          [x + 5, y0, open.top + 1.5],
          [tab, y0, open.top + 1.5],
          [tab + 1, y0, open.top + 4.5],
          [tab + 9, y0, open.top + 4.5],
          [tab + 10, y0, open.top + 1.5],
          [x + w - 5, y0, open.top + 1.5],
          [x + w - 5, y0, open.z + 3],
        ]),
      );
    })
    .join("");
  return {
    at: [cx, cy],
    cls: "iso-wide",
    shadow: path(
      "iso-shadow",
      boxShadow(x, y, w, d, h) + boxShadow(x + 2.5, front, w - 5, pull, open.top, open.z),
    ),
    art:
      solid(k.slab({ x, y, z: 0, w, d, h, r: 1.5 })) +
      path(
        "iso-etch",
        fronts.map((f) => onLeft(front, x + 2.5, x + w - 2.5, f.z, f.top)).join("") +
          onRight(x + w, y + 4, front - 4, 4, h - 4),
      ) +
      fronts
        .slice(0, 2)
        .map((f) => handle(f.top - 8, front))
        .join("") +
      // The open drawer: its inside, the folders, then its front and side over them.
      path("iso-top", drawer.outer.top) +
      path("iso-right", drawer.innerRight) +
      path("iso-left", drawer.innerLeft + drawer.floor) +
      path("iso-edges", drawer.innerEdges) +
      folders +
      path("iso-left", drawer.outer.left) +
      path("iso-right", drawer.outer.right) +
      path("iso-edges", drawer.outer.edges + drawer.rim) +
      handle(open.top - 8, front + pull),
  };
}

const MACHINES: Machine[] = [
  rack(-762, -141),
  gateway(-707, -60),
  replicaSet(-30, -723),
  cluster(-150, 270),
  fanfold(268, -120),
  archive(310, -250),
  cabinet(120, -480),
  cart(-465, 205),
].sort((a, b) => a.at[0] + a.at[1] - (b.at[0] + b.at[1]));

// ── The floor ───────────────────────────────────────────────────────────────────────────────────

const VIEW_RECT = `x="${VIEW.x}" y="${VIEW.y}" width="${VIEW.w}" height="${VIEW.h}"`;
const VIEW_BOX = `${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`;
/** One floor cell, 40 units a side, on screen. */
const CELL_W = 2 * Math.cos(Math.PI / 6) * 40;

/** A dot at each corner of the floor's cells. */
const DOTS = [
  [0, 0],
  [CELL_W, 0],
  [0, 40],
  [CELL_W, 40],
  [CELL_W / 2, 20],
]
  .map(([px, py]) => `<circle class="iso-grid" cx="${px!.toFixed(2)}" cy="${py}" r="1.1"/>`)
  .join("");

/** The drawing's markup; ids are per instance, as a hidden mode view can hold a second one. */
function scene(id: string) {
  const url = (name: string) => `url(#${id}-${name})`;
  const stops = (cls: string, offsets: number[]) =>
    offsets.map((o, i) => `<stop class="${cls}-${i}" offset="${o}"/>`).join("");
  const group = (cls: string, body: string) => `<g class="${cls}">${body}</g>`;
  return (
    `<defs>` +
    `<pattern id="${id}-grid" patternUnits="userSpaceOnUse" width="${CELL_W}" height="40">${DOTS}</pattern>` +
    `<radialGradient id="${id}-fade">${stops("iso-fade", [0.3, 0.7, 1])}</radialGradient>` +
    `<radialGradient id="${id}-pool">${stops("iso-pool", [0, 1])}</radialGradient>` +
    `<mask id="${id}-floor" maskUnits="userSpaceOnUse" ${VIEW_RECT}><ellipse cx="0" cy="-220" rx="1000" ry="460" fill="${url("fade")}"/></mask>` +
    `</defs>` +
    `<ellipse cx="0" cy="-200" rx="900" ry="420" fill="${url("pool")}"/>` +
    `<rect ${VIEW_RECT} fill="${url("grid")}" mask="${url("floor")}"/>` +
    MACHINES.map((m) => (m.paper ? group(m.paperCls ?? m.cls, m.paper) : "")).join("") +
    MACHINES.map((m) => group(m.cls, m.shadow)).join("") +
    MACHINES.map((m) => group(m.cls, m.art)).join("")
  ).replaceAll("ID-", `${id}-`);
}

/** Width that keeps the drawing at its designed size beside the card, within limits. */
const WIDTH = `clamp(${VIEW.w * 0.6}px, min(${((VIEW.w / DESIGN_WIDTH) * 100).toFixed(2)}cqw, ${((VIEW.w / DESIGN_HEIGHT) * 100).toFixed(2)}vh), ${VIEW.w * 1.4}px)`;
const LIFT = `${(((CARD_BOTTOM - VIEW.y) / VIEW.h) * 100).toFixed(2)}%`;

/**
 * Sits behind the upload card, hanging from the card's bottom edge. `still` holds the motion while
 * a log is parsed: its frames cost the import about a tenth of its time.
 */
export function WelcomeScene(props: { mode: AppMode; still: boolean }) {
  // Built here, not in the attribute: an expression there would share the mode's effect and
  // redraw the whole scene (restarting its motion) on every mode switch.
  const markup = scene(createUniqueId());
  return (
    <svg
      class="iso-scene pointer-events-none absolute top-full left-1/2 -z-10 h-auto max-w-none"
      data-mode={props.mode}
      data-still={props.still ? "" : undefined}
      viewBox={VIEW_BOX}
      style={{ width: WIDTH, translate: `-50% -${LIFT}` }}
      aria-hidden="true"
      innerHTML={markup}
    />
  );
}
