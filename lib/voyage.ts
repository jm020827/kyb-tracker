import { approachFor } from "./approach";
import type { PathPoint } from "./path";
import { passDay } from "./itinerary";
import { day, distance, start, type Geo } from "./trip";
import goals from "./walk-goals.json";
import { roadAhead, routeMeters } from "./walk-routes";

// One line from 서울대 to the sea for the 3D map: the recorded road up to the
// last public report, then the planned road. A timetable says how far along
// that line the turtle is at any moment.
export type Spot = Geo & { km: number };
export type Knot = { at: number; km: number };
export type Voyage = {
  line: Spot[];
  recorded: Knot[];
  // Destinations still ahead, one per day of the itinerary.
  stops: { km: number; day: number }[];
  // The 대관령 pass, while it is still ahead.
  summit: number | null;
};

const hour = 3600_000;
const kst = 9 * hour;
// Reports sit on a 100 m grid, so a resting walker hops between cells.
const jitter = 160;
const minStop = 10 * 60_000;
// Assumptions for the part that has not happened yet.
const pace = 4.3;
const wake = 10,
  sleep = 23;
const pass = { lat: 37.6847, lng: 128.7577 };
// The sunrise stop belongs to the descent into Gangneung.
const dawn = start + passDay * day + 7 * hour + 20 * 60_000;
const afterDawn = start + passDay * day + 8 * hour;

export function voyageOf(points: PathPoint[], ended = false): Voyage | null {
  const reports = points.filter((p) => !p.markerOnly && p.trainMeters == null);
  if (!reports.length) return null;

  const line: Spot[] = [];
  function extend({ lat, lng }: Geo) {
    const last = line.at(-1);
    if (!last) line.push({ lat, lng, km: 0 });
    else {
      const step = distance(last, { lat, lng });
      if (step >= 20) line.push({ lat, lng, km: last.km + step / 1000 });
    }
    return line.at(-1)!.km;
  }
  // Drawn as walked road, but nobody knows when, so it is not in the timetable.
  for (const p of approachFor(points[0]) ?? []) extend(p);

  const recorded: Knot[] = [];
  let kept: PathPoint | undefined;
  for (const p of reports) {
    const at = Date.parse(p.at);
    const last = recorded.at(-1);
    if (kept && last && distance(kept, p) <= jitter) {
      if (recorded.at(-2)?.km === last.km) last.at = at;
      else recorded.push({ at, km: last.km });
      continue;
    }
    // Walking slowly out of a cell is not a stop.
    const before = recorded.at(-2);
    if (last && before?.km === last.km && last.at - before.at < minStop)
      recorded.pop();
    for (const bend of p.via ?? []) extend(bend);
    const km = extend(p);
    const from = recorded.at(-1);
    if (from) {
      // Without reports for a long time, assume a stop and then a normal walk.
      const hours = (at - from.at) / hour;
      if (hours > 1 && (km - from.km) / hours < 1)
        recorded.push({ at: at - ((km - from.km) / pace) * hour, km: from.km });
    }
    recorded.push({ at, km });
    kept = p;
  }

  const voyage: Voyage = { line, recorded, stops: [], summit: null };
  if (ended || points.at(-1)?.trainMeters != null) return voyage;
  const last = reports.at(-1)!;
  const road = roadAhead(last);
  const from = road[0].meters;
  const joined = line.at(-1)!.km + distance(last, road[0]) / 1000;
  const along = (meters: number) => joined + (meters - from) / 1000;
  for (const { lat, lng, meters } of road) {
    const km = along(meters);
    if (km - line.at(-1)!.km >= 0.02) line.push({ lat, lng, km });
  }
  voyage.stops = goals.flatMap(({ meters }, i) =>
    meters > from + 500 ? [{ km: along(meters), day: i + 1 }] : [],
  );
  const top = routeMeters(pass);
  if (top !== null && top > from + 500) voyage.summit = along(top);
  return voyage;
}

// Recorded times, then a stop until now, then the itinerary at an even pace.
export function timetable({ recorded, stops, summit }: Voyage, now: number) {
  const knots = recorded.slice();
  let { at, km } = knots.at(-1)!;
  function wait(until: number) {
    if (until <= at) return;
    at = until;
    if (knots.at(-2)?.km === km) knots.pop();
    knots.push({ at, km });
  }
  function walk(to: number, until = Infinity) {
    const reach = Math.min(to, km + ((until - at) / hour) * pace);
    at += ((reach - km) / pace) * hour;
    km = reach;
    knots.push({ at, km });
  }
  if (stops.length) wait(now);
  for (const stop of stops) {
    if (summit !== null && stop.day === passDay && km < summit) {
      // Leave early enough to watch the sunrise from the pass.
      const leave = dawn - ((summit - km) / pace) * hour;
      if (leave >= at) {
        wait(leave);
        walk(summit);
        wait(afterDawn);
      }
    } else wait(start + stop.day * day + wake * hour);
    while (km < stop.km) {
      const midnight = Math.floor((at + kst) / day) * day - kst;
      const bedtime = midnight + sleep * hour;
      const early = summit !== null && at === afterDawn;
      if (at >= bedtime) wait(midnight + day + wake * hour);
      else if (at < midnight + wake * hour && !early)
        wait(midnight + wake * hour);
      walk(stop.km, Math.floor((at + kst) / day) * day - kst + sleep * hour);
    }
  }
  return { knots, from: knots[0].at, to: at };
}
export type Timetable = ReturnType<typeof timetable>;

// Index of the last knot at or before this time.
function before(knots: Knot[], time: number) {
  let low = 0,
    high = knots.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (knots[middle].at <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function kmAt({ knots }: Timetable, time: number) {
  const i = before(knots, time);
  const a = knots[i],
    b = knots[i + 1];
  if (!b || time <= a.at) return a.km;
  return a.km + ((b.km - a.km) * (time - a.at)) / (b.at - a.at);
}

// When the turtle first gets this far along the line.
export function reachedAt({ knots }: Timetable, km: number) {
  const i = knots.findIndex((k) => k.km >= km);
  if (i < 1) return knots.at(i)!.at;
  const a = knots[i - 1],
    b = knots[i];
  return a.at + ((b.at - a.at) * (km - a.km)) / (b.km - a.km);
}

// Length of the stop around this time, or 0 while walking.
export function stopAt({ knots }: Timetable, time: number) {
  const i = before(knots, time);
  const a = knots[i],
    b = knots[i + 1];
  return b && time >= a.at && b.km === a.km ? b.at - a.at : 0;
}
