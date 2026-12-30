import { distance, Geo } from "./trip";

export type Sample = Geo & { id: string; at: string; segment: number };
export type RoadLink = { start: Geo; end: Geo; via: Geo[] };
export type PathPoint = Sample & {
  meters: number;
  bridge?: boolean;
  report?: boolean;
  markerOnly?: boolean;
  trainMeters?: number;
  arrived?: boolean;
  // Interior vertices on the incoming link, never independent GPS reports.
  via?: Geo[];
};
export function linkMeters(a: Sample, b: Sample, via?: Geo[]) {
  if (!(Date.parse(b.at) > Date.parse(a.at))) return null;
  let from: Geo = a,
    meters = 0;
  for (const v of via ?? []) {
    meters += distance(from, v);
    from = v;
  }
  return meters + distance(from, b);
}

// Segment changes indicate estimated links between GPS recordings. Keep the
// boundary for GPX export/import, but include the link in distance and time.
export function pathFrom<T extends Sample>(
  samples: T[],
  connect?: (a: T, b: T, anchor?: Geo) => RoadLink | undefined,
): PathPoint[] {
  const adjusted = samples.slice();
  const bends: (Geo[] | undefined)[] = [];
  let anchor: Geo | undefined;
  for (let i = 1; connect && i < samples.length; i++) {
    const a = samples[i - 1],
      b = samples[i];
    const link =
      Date.parse(a.at) < Date.parse(b.at) ? connect(a, b, anchor) : undefined;
    anchor = link?.end;
    if (!link) continue;
    adjusted[i - 1] = { ...a, ...link.start };
    adjusted[i] = { ...b, ...link.end };
    bends[i] = link.via;
  }

  let meters = 0,
    segment = 0;
  return adjusted.map((p, i) => {
    const prev = adjusted[i - 1];
    if (prev) {
      const via = bends[i];
      const step = linkMeters(prev, p, via);
      meters += step ?? 0;
      const boundary = prev.segment !== p.segment || step === null;
      if (boundary) segment++;
      if (step && via)
        return {
          ...p,
          meters,
          segment,
          via,
          ...(boundary ? { bridge: true } : {}),
        };
      if (step && boundary) return { ...p, meters, segment, bridge: true };
    }
    return { ...p, meters, segment };
  });
}

export function positionAt(points: PathPoint[], time: number) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const middle = (lo + hi) >>> 1;
    if (Date.parse(points[middle].at) < time) lo = middle + 1;
    else hi = middle;
  }
  if (points[lo] && Date.parse(points[lo].at) === time) {
    while (points[lo + 1] && Date.parse(points[lo + 1].at) === time) lo++;
    return { ...points[lo], estimated: false };
  }
  let left = lo - 1;
  while (points[left]?.markerOnly) left--;
  while (points[lo]?.markerOnly) lo++;
  const a = points[left],
    b = points[lo];
  if (!a || !b || linkMeters(a, b) === null) return null;
  const ratio =
    (time - Date.parse(a.at)) / (Date.parse(b.at) - Date.parse(a.at));
  const travel = (b.meters - a.meters) * ratio;
  let from: Geo = a,
    to: Geo = b,
    fraction = ratio;
  if (b.via) {
    let remaining = travel;
    for (const v of [...b.via, b]) {
      const length = distance(from, v);
      if (length && remaining <= length) {
        to = v;
        fraction = remaining / length;
        break;
      }
      remaining -= length;
      from = v;
    }
  }
  return {
    lat: from.lat + (to.lat - from.lat) * fraction,
    lng: from.lng + (to.lng - from.lng) * fraction,
    meters: Math.round(a.meters + travel),
    ...(b.trainMeters != null
      ? {
          trainMeters: Math.round(
            b.trainMeters - (b.meters - a.meters - travel),
          ),
        }
      : {}),
    estimated: true,
  };
}

// Keep the first recording in overlapping time ranges.
export function joinWalks(walks: Sample[][]) {
  const ordered = walks
    .filter((w) => w.length)
    .sort(
      (a, b) =>
        Date.parse(a[0].at) - Date.parse(b[0].at) ||
        Date.parse(b.at(-1)!.at) - Date.parse(a.at(-1)!.at),
    );
  const samples: Sample[] = [];
  let segment = 0,
    overlap = false;
  for (const walk of ordered) {
    const previous = samples.at(-1);
    const cutoff = previous ? Date.parse(previous.at) : -Infinity;
    const start = walk.findIndex((p) => Date.parse(p.at) > cutoff);
    if (Date.parse(walk[0].at) < cutoff) overlap = true;
    if (start < 0) continue;
    if (previous) segment++;
    for (let i = start; i < walk.length; i++) {
      const p = walk[i];
      if (i > 0 && p.segment !== walk[i - 1].segment) segment++;
      samples.push({ ...p, id: String(samples.length), segment });
    }
  }
  const points = pathFrom(samples);
  return { points, bridges: points.filter((p) => p.bridge).length, overlap };
}
