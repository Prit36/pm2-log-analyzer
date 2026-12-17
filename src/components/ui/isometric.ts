/**
 * Isometric line drawing as SVG path data, ported from the isometric-technical-drawing skill's
 * kernel (only the parts the start page uses; names kept).
 *
 * World axes: x runs to the lower right on screen, y to the lower left, z straight up. The viewer
 * looks down from the corner with the largest x and y, so a box shows its top, its "left" face (at
 * its largest y, facing +y) and its "right" face (at its largest x, facing +x).
 */

const COS30 = Math.cos(Math.PI / 6);

export type Point = readonly [x: number, y: number];
export type World = readonly [x: number, y: number, z: number];
/** A box standing at height z: w along x, d along y, h tall, its corners rounded by r. */
export type Box = { x: number; y: number; z: number; w: number; d: number; h: number; r?: number };
/** The faces a viewer sees, in the order they paint; `edges` is stroke only. */
export type Faces = { left: string; right: string; edges: string; top: string };

/**
 * The outline of a rounded rectangle on the ground. It starts at the point furthest left on
 * screen and runs through the front corner, so `points[0..split]` faces the viewer and
 * `points[mid]` is the front corner.
 */
function rrect(x: number, y: number, w: number, d: number, r = 0, n = 6) {
  const arcs = [
    [x + r, y + d - r, 135, 90],
    [x + w - r, y + d - r, 90, 0],
    [x + w - r, y + r, 0, -45],
    [x + w - r, y + r, -45, -90],
    [x + r, y + r, -90, -180],
    [x + r, y + d - r, -180, -225],
  ] as const;
  const points: Point[] = [];
  let mid = 0;
  let split = 0;
  arcs.forEach(([cx, cy, from, to], arc) => {
    let steps = r ? Math.max(2, Math.round((n * Math.abs(to - from)) / 90)) : 1;
    // The front corner needs a point of its own, where the left and right faces meet.
    if (arc === 1 && steps % 2) steps += 1;
    // The third and fourth arcs share a centre, so the fourth skips the point they share.
    for (let step = arc === 3 ? 1 : 0; step <= steps; step++) {
      const angle = ((from + ((to - from) * step) / steps) * Math.PI) / 180;
      points.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
      if (arc === 1 && step === steps / 2) mid = points.length - 1;
    }
    if (arc === 2) split = points.length - 1;
  });
  return { points, mid, split };
}

/** A projection with its scale and origin baked in, so no group scales its strokes. */
export function createIso({ scale = 1, origin = [0, 0] as Point, precision = 2 } = {}) {
  const [ox, oy] = origin;
  const factor = 10 ** precision;
  const round = (value: number) => Math.round(value * factor) / factor;

  const iso = (x: number, y: number, z = 0): Point => [
    ox + (x - y) * COS30 * scale,
    oy + ((x + y) / 2 - z) * scale,
  ];

  const pathOf = (points: readonly Point[], close = true) =>
    "M" + points.map(([px, py]) => `${round(px)} ${round(py)}`).join("L") + (close ? "Z" : "");

  /** A line between two screen points. */
  const seg = (a: Point, b: Point) =>
    `M${round(a[0])} ${round(a[1])}L${round(b[0])} ${round(b[1])}`;

  /** A polygon through world points. Give a face on a side its fixed x or y in every corner. */
  const face = (corners: readonly World[]) => pathOf(corners.map(([x, y, z]) => iso(x, y, z)));

  /** A flat rectangle at height z. */
  const quad = (x: number, y: number, w: number, d: number, z: number) =>
    face([
      [x, y, z],
      [x + w, y, z],
      [x + w, y + d, z],
      [x, y + d, z],
    ]);

  /** The outline of a rounded rectangle at height z. */
  const outline = (x: number, y: number, w: number, d: number, r: number, z: number) =>
    pathOf(rrect(x, y, w, d, r).points.map(([px, py]) => iso(px, py, z)));

  /** A solid box. `frontEdge: false` leaves out the upright at the front corner. */
  function slab({ x, y, z, w, d, h, r = 0 }: Box, { frontEdge = true } = {}): Faces {
    const { points, mid, split } = rrect(x, y, w, d, r);
    const front = points.slice(0, split + 1);
    const low = front.map(([px, py]) => iso(px, py, z));
    const high = front.map(([px, py]) => iso(px, py, z + h));
    const uprights = frontEdge ? [0, mid, split] : [0, split];
    return {
      left: pathOf([...low.slice(0, mid + 1), ...high.slice(0, mid + 1).reverse()]),
      right: pathOf([...low.slice(mid), ...high.slice(mid).reverse()]),
      edges: pathOf(low, false) + uprights.map((i) => seg(low[i]!, high[i]!)).join(""),
      top: pathOf(points.map(([px, py]) => iso(px, py, z + h))),
    };
  }

  /** An upright cylinder centred on (x, y): a disk, a platter, a database. */
  const cylinder = (c: { x: number; y: number; z: number; radius: number; h: number }) =>
    slab(
      {
        x: c.x - c.radius,
        y: c.y - c.radius,
        z: c.z,
        w: 2 * c.radius,
        d: 2 * c.radius,
        h: c.h,
        r: c.radius,
      },
      { frontEdge: false },
    );

  /**
   * A box open at the top. Paint `outer`, then the inside clipped to `rim` (innerRight,
   * innerLeft, floor, innerEdges, then the contents), then `rim` as a stroke over everything.
   */
  function openBox({ x, y, z, w, d, h, wall, floor }: Box & { wall: number; floor: number }) {
    const [ix, iy, iw, id] = [x + wall, y + wall, w - 2 * wall, d - 2 * wall];
    const [low, high] = [z + floor, z + h];
    const corner = iso(ix, iy, low);
    return {
      outer: slab({ x, y, z, w, d, h }),
      rim: outline(ix, iy, iw, id, 0, high),
      /** The far wall that faces +x. Shade it like a right face. */
      innerRight: face([
        [ix, iy, high],
        [ix, iy + id, high],
        [ix, iy + id, low],
        [ix, iy, low],
      ]),
      /** The far wall that faces +y. Shade it like a left face. */
      innerLeft: face([
        [ix, iy, high],
        [ix + iw, iy, high],
        [ix + iw, iy, low],
        [ix, iy, low],
      ]),
      floor: quad(ix, iy, iw, id, low),
      innerEdges:
        seg(corner, iso(ix, iy + id, low)) +
        seg(corner, iso(ix + iw, iy, low)) +
        seg(corner, iso(ix, iy, high)),
      /** The inside, on the ground plane, for placing contents. */
      inside: { x: ix, y: iy, z: low, w: iw, d: id, h: high - low },
    };
  }

  /** How far the silhouette of a rising box reaches past it, so its own hairlines are not clipped. */
  const bleed = 0.8;

  /**
   * A box that rises out of the surface under it. Clip it to `silhouette` and translate it down by
   * `drop` px to sink it all the way. `base` is its front edge on the surface, drawn outside the clip.
   */
  function rising(box: Box) {
    const { x, y, z, w, d, h, r = 0 } = box;
    const { points, split } = rrect(x, y, w, d, r);
    const [left, right, near, far] = [x - bleed, x + w + bleed, y + d + bleed, y - bleed];
    const [bottom, top] = [z - bleed, z + h + bleed];
    return {
      ...slab(box),
      base: pathOf(
        points.slice(0, split + 1).map(([px, py]) => iso(px, py, z)),
        false,
      ),
      silhouette: pathOf([
        iso(left, near, top),
        iso(left, far, top),
        iso(right, far, top),
        iso(right, far, bottom),
        iso(right, near, bottom),
        iso(left, near, bottom),
      ]),
      drop: h * scale,
    };
  }

  /** A circle of radius r around a world point, lying in plane 'x', 'y' or 'z'. */
  function ring(plane: "x" | "y" | "z", [cx, cy, cz]: World, r: number, n = 32) {
    const points = Array.from({ length: n }, (_, k): Point => {
      const angle = (k / n) * 2 * Math.PI;
      const [u, v] = [r * Math.cos(angle), r * Math.sin(angle)];
      if (plane === "x") return iso(cx, cy + u, cz + v);
      if (plane === "y") return iso(cx + u, cy, cz + v);
      return iso(cx + u, cy + v, cz);
    });
    return pathOf(points);
  }

  /** The screen translate, in px, for moving a part by (dx, dy, dz) world units. */
  const shift = (dx = 0, dy = 0, dz = 0) => {
    const [x0, y0] = iso(0, 0, 0);
    const [x1, y1] = iso(dx, dy, dz);
    return { x: round(x1 - x0), y: round(y1 - y0) };
  };

  return { iso, pathOf, seg, face, quad, slab, cylinder, openBox, rising, ring, shift };
}
