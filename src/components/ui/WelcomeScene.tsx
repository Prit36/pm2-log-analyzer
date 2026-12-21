import { createUniqueId } from "solid-js";
import type { AppMode } from "../../store/appModeStore";
import { createIso, type Faces, type World } from "./isometric";

/**
 * The start page's backdrop, drawn as an isometric plate: each server prints its log on
 * continuous-form paper, and the printouts feed in under the upload card. Around them stand two
 * racks, a crash cart, a filing cabinet and archive boxes on a raised floor. Only the server and the
 * printout of the picked log type take the mode colour.
 *
 * Drawing units are CSS pixels at a 1440 × 900 window; the floor's origin is 100 units below the
 * card's bottom edge. Nothing but the mode changes, so the drawing is written once as markup, split
 * into layers so that its motion (CSS in index.css) runs on the compositor. Light comes from the upper left: tops are brightest, faces that
 * look along +y are lit, faces that look along +x are in shade, and shadows fall to the right. Each
 * part is made of a material (steel, graphite, paper) whose three tones live in index.css.
 */
const k = createIso({ precision: 1 });

/** The card's bottom edge; the drawing hangs from it. */
const CARD_BOTTOM = -100;
const VIEW = { x: -1100, y: -1000, w: 2200, h: 1400 };
const DESIGN_WIDTH = 1440;
const DESIGN_HEIGHT = 900;
/** How far a floor circle of radius 1 reaches sideways on screen. */
const DISK_REACH = Math.SQRT2 * Math.cos(Math.PI / 6);

const path = (cls: string, d: string, css?: string) =>
  d ? `<path class="${cls}" d="${d}"${css ? ` style="${css}"` : ""}/>` : "";
const solid = (f: Faces) =>
  path("iso-left", f.left) +
  path("iso-right", f.right) +
  path("iso-edges", f.edges) +
  path("iso-top", f.top);
/** Parts made of something other than the steel most things are made of. */
const mat = (name: "steel" | "graphite" | "sheet", body: string) =>
  `<g class="iso-${name}">${body}</g>`;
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
/**
 * A fan in a lid: the opening, dark whatever the lid is made of, then its guard (two rings, a hub
 * and four struts).
 */
function fan(x: number, y: number, z: number, r: number) {
  const struts = [45, 135, 225, 315].map((a) => {
    const t = (a * Math.PI) / 180;
    const [c, s] = [Math.cos(t), Math.sin(t)];
    return line([x + c * r * 0.25, y + s * r * 0.25, z], [x + c * r, y + s * r, z]);
  });
  return (
    mat("graphite", path("iso-cavity", k.ring("z", [x, y, z], r, 32))) +
    path(
      "iso-edges",
      k.ring("z", [x, y, z], r * 0.62, 24) + k.ring("z", [x, y, z], r * 0.25, 12) + struts.join(""),
    ) +
    path("iso-edges", k.ring("z", [x, y, z], r, 32))
  );
}
/** A screw head on a lid. */
const screw = (x: number, y: number, z: number) => k.ring("z", [x, y, z], 1.3, 10);
/** Negative delays, so the first frame is already mid-motion. */
const delay = (at: number, period: number) =>
  `animation-delay:${(-(((at % period) + period) % period)).toFixed(2)}s`;
/** How a moving part moves; `layers` gives each one a layer of its own. */
type Move = "feed" | "restart" | "light" | "blink" | "sync";
/** A moving path. Its style (timing, travel) goes to its layer, which the compositor animates. */
const moving = (move: Move, cls: string, d: string, css = "") =>
  `<path class="${cls}" d="${d}" data-move="${move}"${css ? ` style="${css}"` : ""}/>`;
/** Distances across and down the drawing, as shares of its box: layers move by these. */
const across = (x: number) => `${((x / VIEW.w) * 100).toFixed(4)}%`;
const down = (y: number) => `${((y / VIEW.h) * 100).toFixed(4)}%`;
/** An LED that blinks on its own rhythm. */
const led = (d: string, seconds: number, at: number) =>
  moving("blink", "iso-led", d, `animation-duration:${seconds.toFixed(2)}s;${delay(at, seconds)}`);

// ── Shadows ─────────────────────────────────────────────────────────────────────────────────────

/** How far a shadow reaches along +x and -y per unit of height (to the right on screen). */
const SUN = 0.6;

/** A cast shadow and the screen x it fades over, from where it leaves the object to its tip. */
type Cast = { d: string; from: number; to: number };

/** The shadow of a box whose top is at height h and its bottom at z0 (on the floor by default). */
function boxShadow(x: number, y: number, w: number, d: number, h: number, z0 = 0): Cast {
  const [b, a] = [z0 * SUN, h * SUN];
  return {
    d: k.face([
      [x + b, y + d - b, 0],
      [x + b, y - b, 0],
      [x + a, y - a, 0],
      [x + w + a, y - a, 0],
      [x + w + a, y + d - a, 0],
      [x + w + b, y + d - b, 0],
    ]),
    from: k.iso(x + w + b, y + d - b)[0],
    to: k.iso(x + w + a, y - a)[0],
  };
}

/** The shadow of an upright cylinder: its base swept along the light. */
function diskShadow(cx: number, cy: number, r: number, h: number): Cast {
  const a = h * SUN;
  const arc = (ox: number, oy: number, from: number): World[] =>
    Array.from({ length: 13 }, (_, i) => {
      const t = ((from + (180 * i) / 12) * Math.PI) / 180;
      return [ox + r * Math.cos(t), oy + r * Math.sin(t), 0];
    });
  return {
    d: k.face([...arc(cx, cy, 45), ...arc(cx + a, cy - a, 225)]),
    from: k.iso(cx, cy)[0],
    to: k.iso(cx + a, cy - a)[0] + r * DISK_REACH,
  };
}

/**
 * A machine's cast shadows as one shape, so where they overlap it does not darken twice. It is
 * darkest where it leaves the machine and fades toward its tip, as a shadow softens with distance.
 */
function castShadows(casts: Cast[], n: number) {
  const from = Math.min(...casts.map((c) => c.from));
  const to = Math.max(...casts.map((c) => c.to));
  return (
    `<linearGradient id="ID-cast-${n}" gradientUnits="userSpaceOnUse" x1="${from.toFixed(1)}" x2="${to.toFixed(1)}" y1="0" y2="0">` +
    `<stop class="iso-cast-0" offset="0"/><stop class="iso-cast-1" offset="1"/></linearGradient>` +
    `<path fill="url(#ID-cast-${n})" d="${casts.map((c) => c.d).join("")}"/>`
  );
}

/** Where a thing meets the floor: a wide and a narrow rim round its foot, darkest close in. */
type Contact = [wide: string, close: string];
const RIMS = [5, 1.8] as const;
const boxContact = (x: number, y: number, w: number, d: number, r = 0): Contact =>
  RIMS.map(
    (s) => k.slab({ x: x - s, y: y - s, z: 0, w: w + 2 * s, d: d + 2 * s, h: 0, r: r + s }).top,
  ) as Contact;
const diskContact = (cx: number, cy: number, r: number): Contact =>
  RIMS.map((s) => k.ring("z", [cx, cy, 0], r + s, 48)) as Contact;
const contacts = (...all: Contact[]): Contact => [
  all.map((c) => c[0]).join(""),
  all.map((c) => c[1]).join(""),
];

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

/** Continuous-form paper: its width, the line pitch and the page length the pattern repeats at. */
const PAPER = 52;
const PITCH = 6;
const PERIOD = 72;
/** Paper speed, in units per second. */
const FEED = 14;
/** The message column's length on each line of one page. */
const MESSAGES = [14, 9, 17, 6, 12, 16, 8, 13, 5, 15, 10, 11];
/** Lines that carry on the one before (a stack trace): no time, the message indented. */
const CARRIED = new Set([4, 5]);

/** A point on a sheet: `t` along it, `c` across it. */
type Sheet = (t: number, c: number) => World;

/**
 * What is printed on a sheet between t0 and t1: every other page a shade darker (fanfold paper
 * keeps a slight zigzag where it was folded), a band every three lines, sprocket holes in tear-off
 * margins, and log lines in columns (time, level, message).
 */
function print(at: Sheet, t0: number, t1: number) {
  const ink = { pages: "", time: "", level: "", text: "", holes: "", bands: "", tear: "" };
  const half = PAPER / 2;
  const span = (a: number, b: number, c: number) =>
    k.face([at(a, -c), at(b, -c), at(b, c), at(a, c)]);
  for (let p = Math.floor(t0 / PERIOD); p * PERIOD < t1; p++) {
    const [a, b] = [Math.max(p * PERIOD, t0), Math.min((p + 1) * PERIOD, t1)];
    if (p % 2 && a < b) ink.pages += span(a, b, half);
  }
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
    if (a < b) ink.bands += span(a, b, 18.5);
  }
  ink.tear = line(at(t0, -18.5), at(t1, -18.5)) + line(at(t0, 18.5), at(t1, 18.5));
  // Where the fanfold creases, between pages.
  for (let t = Math.ceil(t0 / PERIOD) * PERIOD; t < t1; t += PERIOD) {
    if (t > t0) ink.tear += line(at(t, -half), at(t, half));
  }
  return (
    path("iso-page", ink.pages) +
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
  const lift = k.shift(1.4, -1.4);
  const move = k.shift(ux * PERIOD, uy * PERIOD);
  const seconds = PERIOD / FEED;
  return (
    path("iso-paper-shadow", sheet, `translate:${lift.x}px ${lift.y}px`) +
    path("iso-paper", sheet) +
    `<g data-move="feed" data-clip="${sheet}" style="--fx:${across(move.x)};--fy:${down(move.y)};animation-duration:${seconds}s;${delay(n * 1.7, seconds)}">` +
    print(at, -PERIOD, length) +
    `</g>`
  );
}

// ── The floor ───────────────────────────────────────────────────────────────────────────────────

/** Raised-floor tiles, a rack's width a side; racks stand on the grid. */
const TILE = 60;

/** The seams between floor tiles, across the whole plate; the scene's mask fades them out. */
const SEAMS = Array.from({ length: 48 }, (_, i) => {
  const v = (i - 29) * TILE;
  return line([v, -1800, 0], [v, 1200, 0]) + line([-1800, v, 0], [1200, v, 0]);
}).join("");

/** A perforated tile, which lets cold air up in front of a rack. */
function perforated(tx: number, ty: number) {
  let holes = "";
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) {
      holes += k.ring("z", [tx + 7.5 + i * 9, ty + 7.5 + j * 9, 0], 1.6, 8);
    }
  }
  return holes;
}

// ── Machines ────────────────────────────────────────────────────────────────────────────────────

type Machine = {
  /** Its centre on the floor, for depth order. */
  at: [number, number];
  /**
   * Its classes: the log type it stands for (its parts take the mode colour when that type is
   * picked), and `iso-wide` or `iso-mid` for those left out on narrower screens.
   */
  cls: string;
  art: string;
  /** The shadows it casts on the floor. */
  casts: Cast[];
  contact: Contact;
  /** Other marks on the floor under it: cable shadows, floor tiles. */
  floor?: string;
  /** Its printout, which hides with it. */
  paper?: string;
};

/** Small feet under a box's visible corners, `lift` tall. */
const feet = (x: number, y: number, w: number, d: number, lift: number, inset = 7) =>
  mat(
    "graphite",
    [
      [x + inset, y + d - inset],
      [x + w - inset, y + d - inset],
      [x + w - inset, y + inset],
    ]
      .map(([fx, fy]) => solid(k.cylinder({ x: fx!, y: fy!, radius: 2.6, z: 0, h: lift })))
      .join(""),
  );

/**
 * Nginx: an edge proxy with a row of ports in a dark bezel, three of them patched through to the
 * PM2 apps; the printout leaves through a slot in its side.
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
    casts: [boxShadow(x, y, w, d, lid)],
    contact: boxContact(x, y, w, d, 3),
    floor: cables.map((c) => c.shadow).join(""),
    paper: feed(0, cx, cy, [1, 0], -200 - cx),
    art:
      floorBox(box.x, box.y, "x", 24) +
      feet(x, y, w, d, lift, 9) +
      solid(k.slab({ x, y, z: lift, w, d, h, r: 3 })) +
      path(
        "iso-etch",
        // On the lid: a panel with screws, vents and a rating plate.
        k.quad(x + 8, y + 8, w - 16, d - 16, lid) +
          [
            [x + 13, y + 13],
            [side - 13, y + 13],
            [x + 13, front - 13],
            [side - 13, front - 13],
          ]
            .map(([sx, sy]) => screw(sx!, sy!, lid))
            .join("") +
          Array.from({ length: 9 }, (_, i) =>
            line([x + 76 + i * 4.5, y + 16, lid], [x + 76 + i * 4.5, y + 34, lid]),
          ).join("") +
          k.quad(x + 78, y + 42, 30, 14, lid) +
          line([x + 82, y + 47, lid], [x + 100, y + 47, lid]) +
          line([x + 82, y + 51, lid], [x + 94, y + 51, lid]) +
          // In front a name plate; on the side, two banks of vents.
          onLeft(front, x + 9, x + 25, lift + 9, lift + 18) +
          vents(rightFace(side), y + 8, 6, 4, lift + 15, lift + 21) +
          vents(rightFace(side), y + 46, 6, 4, lift + 15, lift + 21),
      ) +
      fan(x + 30, y + 30, lid, 12) +
      fan(x + 58, y + 30, lid, 12) +
      path("iso-slot", onRight(side, cy - 28, cy + 28, 2.5, 5.5)) +
      path("iso-strip", line([x + 14, front - 9, lid], [x + w - 14, front - 9, lid])) +
      // The bezel round the ports, the ports, and a light over each.
      mat(
        "graphite",
        path("iso-left", onLeft(front, x + 31, side - 7, lift + 3.5, lift + 21)) +
          path("iso-cavity", ports.map(rj45).join("")) +
          ports
            .map((px, i) =>
              led(
                onLeft(front, px + 2, px + 5, lift + 16, lift + 18.5),
                0.9 + ((i * 5) % 7) * 0.31,
                i * 0.37,
              ),
            )
            .join(""),
      ) +
      // The plugs, then their cables.
      patched
        .map((i) =>
          solid(k.slab({ x: ports[i]! + 0.8, y: front, z: portZ + 0.8, w: 5.4, d: 6, h: 5.4 })),
        )
        .join("") +
      mat("graphite", cables.map((c) => c.art).join("")),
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
        // A heatsink, then a latch at the front end.
        path("iso-cavity", k.quad(box.x + 4, box.y + 5, box.w - 8, 24, top)) +
        path(
          "iso-etch",
          [7, 10, 13]
            .map((u) => line([box.x + u, box.y + 5, top], [box.x + u, box.y + 29, top]))
            .join("") + k.quad(box.x + 4, box.y + box.d - 6, box.w - 8, 3, top),
        ),
      strip: line([box.x + 10, box.y + 35, top], [box.x + 10, box.y + box.d - 10, top]),
      restart: i === 1 ? "-11s" : i === 3 ? "-3.5s" : "",
    };
  });
  // A restarting blade sinks into its slot, clipped by its layer's wrapper; the rest sit still.
  const slots = blades
    .map(
      ({ part, body, strip, restart }, i) =>
        (restart
          ? `<g data-move="restart" data-clip="${part.silhouette}" style="--drop:${down(part.drop)};animation-delay:${restart}">${body}${moving("light", "iso-strip", strip)}</g>`
          : `<g clip-path="url(#ID-slot-${i})">${body}${path("iso-strip", strip)}</g>`) +
        path("iso-edges", part.base),
    )
    .join("");
  const clips = blades
    .map(({ part, restart }, i) =>
      restart ? "" : `<clipPath id="ID-slot-${i}"><path d="${part.silhouette}"/></clipPath>`,
    )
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
  // A spare blade on the floor in front, swapped out or waiting to go in.
  const spare = { x: x + 12, y: front + 16, z: 0, w: 64, d: 20, h: 14 };
  const spareTop = spare.h;
  return {
    at: [cx, cy],
    cls: "iso-pm2 iso-mid",
    casts: [boxShadow(x, y, w, d, h), boxShadow(spare.x, spare.y, spare.w, spare.d, spare.h)],
    contact: contacts(boxContact(x, y, w, d), boxContact(spare.x, spare.y, spare.w, spare.d)),
    floor: cables.map((c) => c.shadow).join(""),
    paper: feed(1, cx, cy + 30, [0, -1], cy + 30 + 120),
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
          vents(rightFace(side), y + 14, 5, 4, 8, 13),
      ) +
      path("iso-cavity", ports.map((py) => onRight(side, py - 3.5, py + 3.5, 7.5, 14.5)).join("")) +
      ports
        .map((py) => solid(k.slab({ x: side, y: py - 2.7, z: 8.3, w: 6, d: 5.4, h: 5.4 })))
        .join("") +
      mat("graphite", cables.map((c) => c.art).join("")) +
      led(onLeft(front, x + 12, x + 17, 8, 13), 1.1, 0) +
      led(onLeft(front, x + 20, x + 25, 8, 13), 2.3, 0.7) +
      mat("graphite", handle(x + 5) + handle(x + w - 5)) +
      // The inside is in its own shade: walls darker than the outside, the floor between.
      `<g clip-path="url(#ID-cavity)">` +
      path("iso-cavity", chassis.innerRight) +
      path("iso-right", chassis.innerLeft + chassis.floor) +
      path("iso-edges", chassis.innerEdges) +
      slots +
      `</g>` +
      path("iso-edges", chassis.rim) +
      solid(k.slab(spare)) +
      path("iso-cavity", k.quad(spare.x + 5, spare.y + 4, 24, spare.d - 8, spareTop)) +
      path(
        "iso-etch",
        [7, 10, 13]
          .map((v) =>
            line([spare.x + 5, spare.y + v, spareTop], [spare.x + 29, spare.y + v, spareTop]),
          )
          .join("") + k.quad(spare.x + spare.w - 6, spare.y + 4, 3, spare.d - 8, spareTop),
      ) +
      path(
        "iso-strip",
        line(
          [spare.x + 35, spare.y + 10, spareTop],
          [spare.x + spare.w - 10, spare.y + 10, spareTop],
        ),
      ),
  };
}

/** The plinth under a stack of platters, and the gap between platters. */
const PLINTH = 3;
const GAP = 3;
const stackTop = (count: number, h: number) => PLINTH + count * (h + GAP) - GAP;

/**
 * A database: a stack of platters on a plinth round a dark core, which shows in the gaps between
 * them; each platter has a light on its front.
 */
function platters(cx: number, cy: number, radius: number, count: number, h: number, at: number) {
  const base = PLINTH;
  const lightAt = 1.05;
  const [lx, ly] = [cx + radius * Math.cos(lightAt), cy + radius * Math.sin(lightAt)];
  const [tx, ty] = [-Math.sin(lightAt) * 2.5, Math.cos(lightAt) * 2.5];
  const top = stackTop(count, h);
  return (
    solid(k.cylinder({ x: cx, y: cy, radius: radius + 4, z: 0, h: base })) +
    mat(
      "graphite",
      solid(k.cylinder({ x: cx, y: cy, radius: radius - 2, z: base, h: top - base })),
    ) +
    Array.from({ length: count }, (_, i) => {
      const z = base + i * (h + GAP);
      const mid = z + h / 2;
      const platter = k.cylinder({ x: cx, y: cy, radius, z, h });
      // The platter above shades the top of each one under it.
      const lid = i < count - 1 ? "iso-cavity" : "iso-top";
      return (
        path("iso-left", platter.left) +
        path("iso-right", platter.right) +
        path("iso-edges", platter.edges) +
        path(lid, platter.top) +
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
  const height = stackTop(3, 13);
  const top: World = [cx, cy, height];
  const secondaries: [number, number][] = [
    [cx - 110, cy - 30],
    [cx - 20, cy - 130],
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
    casts: [
      diskShadow(cx, cy, r + 4, height),
      ...secondaries.map(([sx, sy]) => diskShadow(sx, sy, 30, 25)),
    ],
    contact: contacts(
      diskContact(cx, cy, r + 4),
      ...secondaries.map(([sx, sy]) => diskContact(sx, sy, 30)),
    ),
    floor: links.map((l) => l.shadow).join(""),
    paper: feed(2, cx, cy, [0, 1], -250 - cy),
    art:
      mat("graphite", links.map((l) => l.art).join("")) +
      secondaries
        .map(([sx, sy], i) => {
          // A write is a dot on the link, moved by the link's length on the floor. That is longer
          // than the line on screen, so the dot runs on under the secondary's platters.
          const len = Math.round(Math.hypot(cx - sx, cy - sy));
          const [a, b] = [k.iso(cx, cy, 1.6), k.iso(sx, sy, 1.6)];
          const reach = len / Math.hypot(b[0] - a[0], b[1] - a[1]);
          const [dx, dy] = [(b[0] - a[0]) * reach, (b[1] - a[1]) * reach];
          return moving(
            "sync",
            "iso-sync",
            line([cx, cy, 1.6], [sx, sy, 1.6]),
            `--len:${len}px;--dx:${across(dx)};--dy:${down(dy)};${delay(i * 1.6, 3.2)}`,
          );
        })
        .join("") +
      secondaries
        .map(
          ([sx, sy], i) =>
            platters(sx, sy, 26, 2, 10, i * 1.3) +
            path("iso-etch", k.ring("z", [sx, sy, stackTop(2, 10)], 16, 40)),
        )
        .join("") +
      platters(cx, cy, r, 3, 13, 0.4) +
      path(
        "iso-etch",
        k.ring("z", top, 27, 48) +
          [0, 90, 180, 270]
            .map((a) => {
              const t = ((a + 45) * Math.PI) / 180;
              return screw(cx + Math.cos(t) * 34, cy + Math.sin(t) * 34, height);
            })
            .join(""),
      ) +
      path("iso-cavity", k.ring("z", top, 8, 24)),
  };
}

/**
 * Log files: fanfold paper in its open carton. The printout comes off the top of the stack, up the
 * carton's far wall and over it, so it reaches the floor behind the carton.
 */
function fanfold(cx: number, cy: number): Machine {
  const [w, d, h] = [68, 58, 22];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const [front, side] = [y + d, x + w];
  const carton = k.openBox({ x, y, z: 0, w, d, h, wall: 1.6, floor: 2 });
  const inner = carton.inside;
  const stack = { x: inner.x, y: cy - PAPER / 2, w: 64, d: PAPER, h: h - 6 - inner.z };
  const top = inner.z + stack.h;
  const at: Sheet = (t, c) => [stack.x + stack.w - t, cy - c, top];
  // Flaps folded out from the rim, a little below level. The near one catches the most light.
  const sag = (len: number) => [len * Math.cos(0.44), -len * Math.sin(0.44)] as const;
  const [major, minor] = [sag(21), sag(17)];
  const flap = (cls: string, corners: World[]) =>
    path(cls, k.face(corners)) + path("iso-edges", k.face(corners));
  const across = (y0: number, dy: number, dz: number): World[] => [
    [x, y0, h],
    [side, y0, h],
    [side, y0 + dy, h + dz],
    [x, y0 + dy, h + dz],
  ];
  const sheet = (corners: World[]) => path("iso-paper", k.face(corners));
  return {
    at: [cx, cy],
    cls: "iso-logs iso-mid",
    casts: [boxShadow(x, y, w, d, h)],
    contact: boxContact(x, y, w, d),
    paper: feed(3, x + 6, cy, [-1, 0], x + 6 + 150),
    art: mat(
      "steel",
      `<defs><clipPath id="ID-carton"><path d="${carton.rim}"/></clipPath></defs>` +
        flap("iso-left", across(y, -major[0], major[1])) +
        solid(carton.outer) +
        `<g clip-path="url(#ID-carton)">` +
        path("iso-cavity", carton.innerRight) +
        path("iso-right", carton.innerLeft + carton.floor) +
        path("iso-edges", carton.innerEdges) +
        mat(
          "sheet",
          solid(k.slab({ ...stack, z: inner.z })) +
            path(
              "iso-etch",
              Array.from({ length: 9 }, (_, i) => {
                const z = inner.z + (i + 1) * 1.6;
                return line(
                  [stack.x + 2, stack.y + stack.d, z],
                  [stack.x + stack.w, stack.y + stack.d, z],
                );
              }).join(""),
            ) +
            print(at, 0, stack.w) +
            // The sheet on its way up the far wall.
            sheet([
              [inner.x + 0.3, cy - PAPER / 2, h],
              [inner.x + 0.3, cy + PAPER / 2, h],
              [inner.x + 0.3, cy + PAPER / 2, top],
              [inner.x + 0.3, cy - PAPER / 2, top],
            ]),
        ) +
        `</g>` +
        path("iso-edges", carton.rim) +
        // Over the wall's top edge.
        mat(
          "sheet",
          sheet([
            [x - 0.6, cy - PAPER / 2, h + 0.4],
            [inner.x + 0.3, cy - PAPER / 2, h + 0.4],
            [inner.x + 0.3, cy + PAPER / 2, h + 0.4],
            [x - 0.6, cy + PAPER / 2, h + 0.4],
          ]),
        ) +
        // The maker's label in front and a hand hole at the end.
        path("iso-label", onLeft(front, x + 7, x + 29, 4, 12.5)) +
        path(
          "iso-ink",
          line([x + 10, front, 9.5], [x + 25, front, 9.5]) +
            line([x + 10, front, 6.5], [x + 19, front, 6.5]),
        ) +
        path("iso-cavity", slot(rightFace(side), cy - 7, cy + 7, h - 7, 2)) +
        flap("iso-top", across(front, major[0], major[1])) +
        flap("iso-left", [
          [side, y, h],
          [side, front, h],
          [side + minor[0], front, h + minor[1]],
          [side + minor[0], y, h + minor[1]],
        ]),
    ),
  };
}

/** Old logs, boxed in card: two archive boxes side by side and a third on top of them. */
function archive(cx: number, cy: number): Machine {
  const [w, d, h, lid] = [44, 32, 24, 6];
  const [x, y] = [cx - (2 * w + 3) / 2, cy - d / 2];
  const box = (bx: number, by: number, bz: number) => {
    const [front, side] = [by + d, bx + w];
    return (
      solid(k.slab({ x: bx, y: by, z: bz, w, d, h: h - lid + 1 })) +
      solid(k.slab({ x: bx - 1, y: by - 1, z: bz + h - lid, w: w + 2, d: d + 2, h: lid })) +
      path(
        "iso-cavity",
        slot(leftFace(front), bx + w / 2 - 6, bx + w / 2 + 6, bz + 12.5, 1.6) +
          slot(rightFace(side), by + d / 2 - 6, by + d / 2 + 6, bz + 12.5, 1.6),
      ) +
      // A paper label with what is inside written on it.
      path("iso-label", onLeft(front, bx + 5, bx + 15, bz + 3, bz + 10)) +
      path(
        "iso-ink",
        line([bx + 7, front, bz + 7.5], [bx + 13, front, bz + 7.5]) +
          line([bx + 7, front, bz + 5.5], [bx + 11, front, bz + 5.5]),
      )
    );
  };
  const top = { x: x + 22, y: y + 1 };
  return {
    at: [cx, cy],
    cls: "iso-wide",
    casts: [
      boxShadow(x, y, w, d, h),
      boxShadow(x + w + 3, y, w, d, h),
      boxShadow(top.x, top.y, w, d, 2 * h),
    ],
    contact: boxContact(x, y, 2 * w + 3, d),
    art: mat("steel", box(x, y, 0) + box(x + w + 3, y, 0) + box(top.x, top.y, h)),
  };
}

/**
 * A rack on the raised floor, with a perforated tile in front of it. An open one shows a UPS,
 * servers, a switch, a patch panel and a cable manager; a closed one, a perforated door.
 */
function rack(cx: number, cy: number, door: boolean): Machine {
  const [w, d, h, lift] = [58, 58, 128, 3];
  const [x, y] = [cx - w / 2, cy - d / 2];
  const [front, side, top] = [y + d, x + w, lift + h];
  const face = leftFace(front);
  const [u0, u1] = [x + 5, side - 5];
  const z = (v: number) => lift + v;
  const plate = (v0: number, v1: number) => onLeft(front, u0 + 0.6, u1 - 0.6, z(v0), z(v1));
  const servers = [30, 44, 58, 102];
  const units = mat(
    "steel",
    path(
      "iso-left",
      plate(6, 26) + servers.map((v) => plate(v, v + 12)).join("") + plate(74, 80) + plate(84, 90),
    ) +
      path(
        "iso-etch",
        // The UPS's vents; four drive bays in each server; the patch panel's labels.
        vents(face, u0 + 26, 7, 2.6, z(11), z(21)) +
          servers
            .map((v) =>
              [0, 1, 2, 3]
                .map((i) =>
                  onLeft(front, u0 + 2.5 + i * 8.5, u0 + 9.5 + i * 8.5, z(v + 2), z(v + 10)),
                )
                .join(""),
            )
            .join("") +
          line(face(u0 + 3, z(88.5)), face(u1 - 3, z(88.5))),
      ) +
      path(
        "iso-cavity",
        // The UPS's display, the switch's ports, the patch panel's ports.
        onLeft(front, u0 + 4, u0 + 19, z(15), z(21)) +
          Array.from({ length: 11 }, (_, i) =>
            onLeft(front, u0 + 2.5 + i * 3.9, u0 + 5.2 + i * 3.9, z(75.5), z(78)),
          ).join("") +
          Array.from({ length: 12 }, (_, i) =>
            onLeft(front, u0 + 3 + i * 3.6, u0 + 5 + i * 3.6, z(85.2), z(87)),
          ).join(""),
      ) +
      servers
        .flatMap((v, i) => [
          led(onLeft(front, u1 - 6, u1 - 3.5, z(v + 7.5), z(v + 9.5)), 1.3 + i * 0.7, i * 0.9),
          led(onLeft(front, u1 - 6, u1 - 3.5, z(v + 3.5), z(v + 5.5)), 2.1 + i * 0.4, i * 0.5),
        ])
        .join("") +
      led(onLeft(front, u0 + 22, u0 + 24.5, z(16.5), z(19)), 3.1, 0.2),
  );
  // A perforated door: staggered rows of slots, a handle and a label at the top.
  const slots = Array.from({ length: 30 }, (_, row) =>
    Array.from({ length: 7 }, (_, col) => {
      const u = u0 + 2 + col * 6.6 + (row % 2) * 3.3;
      return line(face(u, z(8 + row * 3.6)), face(u + 3, z(8 + row * 3.6)));
    }).join(""),
  ).join("");
  const closed =
    path("iso-left", onLeft(front, u0 - 1.5, u1 + 1.5, z(2), top - 2.5)) +
    path("iso-cavity-line", slots) +
    path("iso-edges", onLeft(front, u0 - 1.5, u1 + 1.5, z(2), top - 2.5)) +
    mat(
      "steel",
      path("iso-left", onLeft(front, u1 - 5, u1 - 2, z(52), z(72))) +
        path("iso-label", onLeft(front, u0 + 4, u0 + 24, top - 11, top - 5.5)) +
        path("iso-ink", line(face(u0 + 6, top - 8.2), face(u0 + 18, top - 8.2))),
    );
  return {
    at: [cx, cy],
    cls: "iso-wide",
    casts: [boxShadow(x, y, w, d, top)],
    contact: boxContact(x, y, w, d, 2),
    floor: path("iso-perf", perforated(x - 1, front + 1)),
    art: mat(
      "graphite",
      feet(x, y, w, d, lift, 5) +
        solid(k.slab({ x, y, z: lift, w, d, h, r: 2 })) +
        (door
          ? closed
          : path("iso-cavity", onLeft(front, u0, u1, z(3), top - 4)) +
            units +
            // The rails either side of the units.
            path(
              "iso-etch",
              line(face(u0 + 0.3, z(4)), face(u0 + 0.3, top - 5)) +
                line(face(u1 - 0.3, z(4)), face(u1 - 0.3, top - 5)),
            )) +
        path(
          "iso-etch",
          // On the side, two panels; on top, a brush slot for cables.
          onRight(side, y + 5, y + d / 2 - 1.5, lift + 5, top - 5) +
            onRight(side, y + d / 2 + 1.5, front - 5, lift + 5, top - 5) +
            vents(rightFace(side), y + 10, 5, 3, top - 22, top - 12),
        ) +
        path(
          "iso-cavity",
          slot((u, v) => [u, v, top], x + 12, side - 12, y + 10, 2.2),
        ) +
        fan(x + w / 2, y + 30, top, 9.5) +
        fan(x + w / 2, front - 10, top, 6),
    ),
  };
}

/**
 * A crash cart: a monitor and keyboard on a trolley, for reading a server's console on the spot,
 * with somebody's coffee beside the keyboard.
 */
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
  const mug = { x: side - 6, y: front - 7, r: 3.2, h: 6.5 };
  return {
    at: [cx, cy],
    cls: "iso-wide",
    // The trolley is open, so its shelves and the monitor each cast their own shadow.
    casts: [
      boxShadow(x, y, w, d, 6, 3),
      boxShadow(x, y, w, d, deck, deck - 3),
      boxShadow(cx - 20, y + 8, 40, 3, deck + 35, deck),
    ],
    contact: contacts(
      ...[
        [x + 4, front - 4],
        [side - 4, front - 4],
        [side - 4, y + 4],
        [x + 4, y + 4],
      ].map(([px, py]) => diskContact(px!, py!, 2.6)),
    ),
    art:
      mat(
        "graphite",
        [
          [x + 4, front - 4],
          [side - 4, front - 4],
          [side - 4, y + 4],
        ]
          .map(([px, py]) => solid(k.cylinder({ x: px!, y: py!, radius: 2.6, z: 0, h: 3 })))
          .join(""),
      ) +
      solid(k.slab({ x, y, z: 3, w, d, h: 3 })) +
      // A stack of printouts on the lower shelf.
      mat(
        "sheet",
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
          ),
      ) +
      mat(
        "graphite",
        post(side - 3.5, y + 1) + post(x + 1, front - 3.5) + post(side - 3.5, front - 3.5),
      ) +
      solid(k.slab({ x, y, z: deck - 3, w, d, h: 3 })) +
      // The monitor on its stand, its console lit, then the keyboard in front of it.
      mat(
        "graphite",
        solid(k.slab({ x: cx - 7, y: y + 4, z: deck, w: 14, d: 9, h: 1.5 })) +
          solid(k.slab({ x: cx - 2, y: y + 8.5, z: deck + 1.5, w: 4, d: 2, h: 8 })) +
          solid(k.slab({ x: cx - 20, y: y + 8, z: deck + 9, w: 40, d: 3, h: 26, r: 1 })) +
          path("iso-screen", onLeft(screen.y, screen.x0, screen.x1, screen.z0, screen.z1)) +
          path("iso-screen-faint", lines.map((l) => l.time).join("")) +
          path("iso-screen-ink", lines.map((l) => l.text).join("")) +
          moving(
            "blink",
            "iso-cursor",
            onLeft(screen.y, screen.x0 + 3, screen.x0 + 6, cursorZ - 1.2, cursorZ + 1.2),
            "animation-duration:1.1s",
          ) +
          solid(k.slab({ x: cx - 15, y: y + 18, z: deck, w: 30, d: 11, h: 1.5, r: 1 })) +
          path(
            "iso-etch",
            [20.5, 23, 25.5]
              .map((r) => line([cx - 13, y + r, deck + 1.5], [cx + 13, y + r, deck + 1.5]))
              .join("") + k.quad(cx - 6, y + 26, 12, 1.8, deck + 1.5),
          ),
      ) +
      // The mug, its handle toward the viewer.
      solid(k.cylinder({ x: mug.x, y: mug.y, radius: mug.r, z: deck, h: mug.h })) +
      path("iso-coffee", k.ring("z", [mug.x, mug.y, deck + mug.h - 0.6], mug.r - 0.7, 16)) +
      path("iso-handle", k.ring("x", [mug.x, mug.y + mug.r + 0.9, deck + 3.4], 1.8, 12)),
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
    path("iso-cavity", slot(leftFace(y0), cx - 6, cx + 6, z, 1.3)) +
    path("iso-label", onLeft(y0, cx - 5, cx + 5, z + 3.5, z + 6.5));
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
    casts: [boxShadow(x, y, w, d, h), boxShadow(x + 2.5, front, w - 5, pull, open.top, open.z)],
    contact: boxContact(x, y, w, d, 1.5),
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
      // The open drawer: its inside in shade, the folders, then its front and side over them.
      path("iso-top", drawer.outer.top) +
      path("iso-cavity", drawer.innerRight) +
      path("iso-right", drawer.innerLeft + drawer.floor) +
      path("iso-edges", drawer.innerEdges) +
      folders +
      path("iso-left", drawer.outer.left) +
      path("iso-right", drawer.outer.right) +
      path("iso-edges", drawer.outer.edges + drawer.rim) +
      handle(open.top - 8, front + pull),
  };
}

/** Machines side by side, drawn as one in the order given so their shadows merge. */
const together = (at: [number, number], ...parts: Machine[]): Machine => ({
  at,
  cls: parts[0]!.cls,
  art: parts.map((p) => p.art).join(""),
  casts: parts.flatMap((p) => p.casts),
  contact: contacts(...parts.map((p) => p.contact)),
  floor: parts.map((p) => p.floor ?? "").join(""),
});

const MACHINES: Machine[] = [
  together([-780, -180], rack(-810, -180, false), rack(-750, -180, true)),
  gateway(-700, -50),
  replicaSet(-40, -660),
  cluster(-150, 270),
  fanfold(268, -120),
  archive(230, -420),
  cabinet(120, -480),
  cart(-553, 93),
].sort((a, b) => a.at[0] + a.at[1] - (b.at[0] + b.at[1]));

// ── The drawing ─────────────────────────────────────────────────────────────────────────────────

const VIEW_BOX = `${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`;

/** The drawing's markup in painting order, its ids still to be made unique (`ID-`). */
function scene() {
  const group = (cls: string, body: string) => `<g class="${cls}">${body}</g>`;
  return (
    path("iso-seam", SEAMS) +
    MACHINES.map((m) => (m.floor ? group(m.cls, m.floor) : "")).join("") +
    MACHINES.map((m) => (m.paper ? group(m.cls, m.paper) : "")).join("") +
    MACHINES.map((m, i) =>
      group(
        m.cls,
        castShadows(m.casts, i) +
          path("iso-contact", m.contact[0]) +
          path("iso-contact", m.contact[1]),
      ),
    ).join("") +
    MACHINES.map((m) => group(m.cls, m.art)).join("")
  );
}

// ── Layers ──────────────────────────────────────────────────────────────────────────────────────

/**
 * An element of the drawing's markup: its opening tag, children and whole markup, and whether a
 * moving part is in it. A tag without children is just its text.
 */
type Tag = { name: string; open: string; kids: (Tag | string)[]; moves: boolean; text: string };

/** Reads the drawing's own markup (tags only, no `>` in attributes) into a tree. */
function parse(markup: string) {
  const root: Tag = { name: "", open: "", kids: [], moves: false, text: "" };
  const open = [root];
  const starts = [0];
  for (const match of markup.matchAll(/<(\/?)([a-zA-Z]+)[^>]*?(\/?)>/g)) {
    const [text, end, name, empty] = match;
    if (end) open.pop()!.text = markup.slice(starts.pop(), match.index + text.length);
    else if (empty) open.at(-1)!.kids.push(text);
    else {
      const tag: Tag = { name: name!, open: text, kids: [], moves: false, text: "" };
      open.at(-1)!.kids.push(tag);
      open.push(tag);
      starts.push(match.index);
    }
    if (text.includes("data-move")) for (const tag of open) tag.moves = true;
  }
  return root.kids;
}

const attr = (tag: string, name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? "";

/** A clip of straight lines, as a CSS polygon in shares of the drawing's box. */
function polygon(d: string) {
  const n = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const points = [];
  for (let i = 0; i < n.length; i += 2) {
    points.push(`${across(n[i]! - VIEW.x)} ${down(n[i + 1]! - VIEW.y)}`);
  }
  return `polygon(${points.join(",")})`;
}

/**
 * Splits the drawing into layers in painting order, so motion never repaints it: each run of still
 * parts is one SVG, and each moving part a layer of its own that the compositor animates. A layer
 * reopens the groups its parts sit in, for their material, mode colour and breakpoint. A part that
 * moves under a clip (a printout under its sheet, a blade in its slot and the chassis round it)
 * moves inside wrappers that hold the clips still, and its layer reopens its groups without theirs.
 */
function layers(nodes: (Tag | string)[], groups: Tag[] = []): string {
  const svg = (body: string, around = groups) =>
    `<svg class="iso-layer" viewBox="${VIEW_BOX}">` +
    around.map((g) => g.open).join("") +
    body +
    around
      .map((g) => `</${g.name}>`)
      .reverse()
      .join("") +
    "</svg>";
  // A moving part's layer hides with its machine, which also stops its motion.
  const hides = groups
    .flatMap((g) => attr(g.open, "class").split(" "))
    .filter((c) => c === "iso-wide" || c === "iso-mid")
    .map((c) => ` ${c}`)
    .join("");
  let out = "";
  let still = "";
  for (const node of nodes) {
    if (typeof node === "string" ? !node.includes("data-move") : !node.moves) {
      still += typeof node === "string" ? node : node.text;
      continue;
    }
    if (still) out += svg(still);
    still = "";
    const open = typeof node === "string" ? node : node.open;
    const [move, css] = [attr(open, "data-move"), attr(open, "style")];
    if (!move) {
      out += layers((node as Tag).kids, [...groups, node as Tag]);
      continue;
    }
    const clips = groups.flatMap((g) => CLIPS.get(attr(g.open, "clip-path").slice(5, -1)) ?? []);
    if (attr(open, "data-clip")) clips.push(attr(open, "data-clip"));
    const free = groups.map((g) => ({ ...g, open: g.open.replace(/ clip-path="[^"]*"/, "") }));
    // The moving element is a div: Chrome does not composite translate on an SVG element. The
    // outermost div hides with the machine.
    let layer =
      `<div class="iso-layer iso-move-${move}${clips.length ? "" : hides}" style="${css}">` +
      (typeof node === "string"
        ? svg(node.replace(/ (data-move|style)="[^"]*"/g, ""), free)
        : layers(node.kids, free)) +
      "</div>";
    for (let i = clips.length - 1; i >= 0; i--) {
      layer = `<div class="iso-layer${i ? "" : hides}" style="clip-path:${polygon(clips[i]!)}">${layer}</div>`;
    }
    out += layer;
  }
  if (still) out += svg(still);
  return out;
}

/**
 * The layers, built once, then the veil: over the page's own colour, fading toward it equals the
 * drawing at 0.4 opacity under a radial mask, without the offscreen buffers those take.
 */
const MARKUP = scene();
/** The drawing's clip shapes by id (`ID-` and its name), each a single path. */
const CLIPS = new Map(
  Array.from(MARKUP.matchAll(/<clipPath id="([^"]+)"><path d="([^"]+)"\/><\/clipPath>/g), (m) => [
    m[1]!,
    m[2]!,
  ]),
);
const LAYERS = layers(parse(MARKUP)) + `<div class="iso-layer iso-veil"></div>`;

/** Width that keeps the drawing at its designed size beside the card, within limits. */
const WIDTH = `clamp(${VIEW.w * 0.6}px, min(${((VIEW.w / DESIGN_WIDTH) * 100).toFixed(2)}cqw, ${((VIEW.w / DESIGN_HEIGHT) * 100).toFixed(2)}vh), ${VIEW.w * 1.4}px)`;
const LIFT = `${(((CARD_BOTTOM - VIEW.y) / VIEW.h) * 100).toFixed(2)}%`;

/**
 * Sits behind the upload card, hanging from the card's bottom edge. `still` holds the motion while
 * a log is parsed: its frames cost the import about a tenth of its time.
 */
export function WelcomeScene(props: { mode: AppMode; still: boolean }) {
  // Built here, not in the attribute: an expression there would share the mode's effect and
  // redraw the whole scene (restarting its motion) on every mode switch. Ids are per instance, as
  // a hidden mode view can hold a second one.
  const markup = LAYERS.replaceAll("ID-", `${createUniqueId()}-`);
  return (
    <div
      class="iso-scene pointer-events-none absolute top-full left-1/2 -z-10"
      data-mode={props.mode}
      data-still={props.still ? "" : undefined}
      style={{
        width: WIDTH,
        "aspect-ratio": `${VIEW.w} / ${VIEW.h}`,
        translate: `-50% -${LIFT}`,
      }}
      aria-hidden="true"
      innerHTML={markup}
    />
  );
}
