import coordinates from "./return-rail.json";
import { distance, type Geo } from "./trip";
import { linkMeters, type PathPoint } from "./path";

// The first train report was at 12:25:48 KST. Earlier points are in Gangneung.
export const returnStart = Date.parse("2026-12-30T12:25:00+09:00");
const rail = coordinates.map(([lng, lat]) => ({ lat, lng }));
const seoul = rail.at(-1)!;

// Allow for the platform length, GPS error and the public 100 m grid.
// Only a measured fix can end sharing, never an interpolated position.
export function reachedSeoul(at: number, fix: Geo) {
  return at >= returnStart && distance(fix, seoul) <= 350;
}

// Project onto a segment, including the long straight sections in tunnels.
// Keep progress monotone when stationary GPS readings drift backwards.
function project(fix: Geo, from: number) {
  let best = Infinity,
    index = from;
  for (let i = Math.floor(from); i < rail.length - 1; i++) {
    const a = rail[i],
      b = rail[i + 1];
    const dx = (b.lng - a.lng) * 88000,
      dy = (b.lat - a.lat) * 111200;
    const x = (fix.lng - a.lng) * 88000,
      y = (fix.lat - a.lat) * 111200;
    const t = Math.max(
      0,
      from - i,
      Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy)),
    );
    const error = (x - dx * t) ** 2 + (y - dy * t) ** 2;
    if (error < best) {
      best = error;
      index = i + t;
    }
  }
  return index;
}

// Adjust the derived path only. Keep raw fixes and their IDs in the database.
export function applyReturn(points: PathPoint[]) {
  let cursor = 0,
    trainMeters = 0;
  for (const [i, point] of points.entries()) {
    const at = Date.parse(point.at);
    if (at < returnStart) continue;
    const arrived = reachedSeoul(at, point);
    const index = arrived ? rail.length - 1 : project(point, cursor);
    const j = Math.floor(index),
      t = index - j;
    const a = rail[j],
      b = rail[j + 1] ?? a;
    point.lat = a.lat + (b.lat - a.lat) * t;
    point.lng = a.lng + (b.lng - a.lng) * t;
    if (arrived) point.arrived = true;
    const prev = points[i - 1];
    const via = rail.slice(Math.floor(cursor) + 1, Math.ceil(index));
    // The approach from the last walking report ends at Gangneung Station.
    const boarding = prev?.trainMeters == null;

    if (boarding && prev) via.unshift(rail[0]);
    point.via = via;
    delete point.bridge;
    const step = prev ? (linkMeters(prev, point, via) ?? 0) : 0;
    point.meters = (prev?.meters ?? 0) + step;
    trainMeters += Math.max(
      0,
      step - (boarding && prev ? distance(prev, rail[0]) : 0),
    );
    point.trainMeters = trainMeters;
    cursor = index;
  }
}
