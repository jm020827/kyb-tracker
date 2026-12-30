import { sql } from "drizzle-orm";
import { z } from "zod";
import { Context, one, rows, check, audit } from "./db";
import { pathFrom, type Sample } from "./path";
import { snap, distance, trip, day, type Geo } from "./trip";
import { journeyProgress } from "./journey";
import { applyReturn, returnStart, reachedSeoul } from "./return-route";
import { roadBetween } from "./walk-routes";

// Keep the route published before this change intact, even after a recalculation.
const roadStart = Date.parse("2026-12-23T06:23:02Z");
function connectReports(a: Sample, b: Sample, anchor?: Geo) {
  if (
    Date.parse(b.at) >= returnStart ||
    Date.parse(b.at) < roadStart ||
    a.segment < 0 ||
    b.segment < 0
  )
    return;
  return roadBetween(a, b, anchor);
}

// Only suppress repeated reports within the same grid cell. This never splits a route.
const sameCellCooldown = 15 * 60_000;
export const visible = sql`not hidden and visible<=now()`;
export const latest = sql`(select id from kyb.points where ${visible} order by at desc,segment desc limit 1)`;
// Never expose the owner's ID, consent or sharing state on public tracks.
function recordedPath(all: Record<string, any>[]) {
  // A workout owns the line across its time range, including its pauses.
  // Reports stay at their measured positions and remain addressable by pinned comments.
  const ranges = new Map<number, { from: string; to: string }>();
  for (const row of all) {
    if (row.segment >= 0) continue;
    const batchId = Math.floor(-row.segment / block);
    const range = ranges.get(batchId);
    if (range) range.to = row.at;
    else ranges.set(batchId, { from: row.at, to: row.at });
  }
  const windows = [...ranges.values()];
  let windowIndex = 0;
  const records = all.filter((row) => {
    if (row.segment < 0) return true;
    while (windowIndex < windows.length && windows[windowIndex].to < row.at)
      windowIndex++;
    return windowIndex === windows.length || row.at < windows[windowIndex].from;
  });
  // A sharing version guards writes. All visible reports share one line,
  // including those recorded after a pause or browser change.
  const route = pathFrom(
    records.map(({ id, lat, lng, segment, at }) => ({
      id,
      lat,
      lng,
      at,
      segment: segment < 0 ? segment : 0,
    })),
    connectReports,
  );
  applyReturn(route);
  let next = 0;
  return all.map((row) => {
    if (route[next]?.id === row.id) {
      const point = route[next++];
      return row.segment < 0 ? point : { ...point, report: true };
    }
    const prev = route[next - 1];
    return {
      id: row.id,
      lat: row.lat,
      lng: row.lng,
      at: row.at,
      report: true,
      markerOnly: true,
      segment: prev?.segment ?? 0,
      meters: prev?.meters ?? 0,
    };
  });
}

async function recalculate({ tx }: Context) {
  const retained = await rows(
    tx,
    sql`select id,at,lat,lng,segment,meters from kyb.points where not hidden order by at,segment`,
  );
  const changes = recordedPath(retained).flatMap((p, i) =>
    p.meters === retained[i].meters ? [] : [{ id: p.id, meters: p.meters }],
  );
  if (changes.length)
    await tx.execute(sql`update kyb.points p set meters=f.meters
      from jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) as f(id uuid,meters int) where p.id=f.id`);
}

// Regular reports use nonnegative sharing versions. Each Apple workout
// reserves one block of negative segment IDs to distinguish recorded stretches
// and the owner can remove the workout as one unit.
const block = 2048;
const batch = sql`((-segment) / ${block}::int)`;
async function insertWalk(
  c: Context,
  version: number,
  data: unknown,
  now: number,
) {
  const { tx } = c;
  const coords = z
    .array(
      z.tuple([
        z.int(),
        z.number().min(33).max(39),
        z.number().min(124).max(132),
        z.int().min(0).max(1599),
      ]),
    )
    .min(2)
    .max(1600)
    .parse(data);
  const start = coords[0][0],
    end = coords.at(-1)![0];
  check(
    trip(start).open && end <= now && end - start <= day,
    "여정 중에 끝난 하루 이내의 운동을 선택하세요",
    400,
  );
  check(
    end < returnStart,
    "강릉역 열차 출발 전의 걷기 기록만 등록할 수 있습니다",
    400,
  );
  const samples = coords.map(([t, lat, lng, segment], i) => {
    check(
      !i ||
        (t > coords[i - 1][0] &&
          segment >= coords[i - 1][3] &&
          segment <= coords[i - 1][3] + 1),
      "경로 순서를 확인해 주세요",
      400,
    );
    return {
      id: crypto.randomUUID(),
      at: new Date(t).toISOString(),
      ...snap({ lat, lng }),
      segment,
    };
  });
  const points = pathFrom(samples);
  check(points.at(-1)!.meters > 0, "연결할 수 있는 걷기 구간이 없습니다", 400);
  const from = points[0].at,
    to = points.at(-1)!.at;
  const overlap = await one(
    tx,
    sql`select 1 from kyb.points where segment<0 and not hidden
    group by ${batch} having max(at)>=${from} and min(at)<=${to} limit 1`,
  );
  check(
    !overlap,
    "같은 시간대의 운동이 이미 있습니다. 위치 기록 관리에서 확인해 주세요.",
    409,
  );
  const { n } = await one(
    tx,
    sql`select coalesce(max(${batch}),0)+1 as n from kyb.points where segment<0`,
  );
  const offset = n * block;
  check(offset < 2147481600);
  await tx.execute(sql`insert into kyb.points(id,uid,consent,sharing_version,segment,observed,at,visible,lat,lng,meters)
    select f.id,${c.me!.id},2,${version},-(${offset}::int)-f.segment,f.at,f.at,${new Date(now).toISOString()}::timestamptz,f.lat,f.lng,0
    from jsonb_to_recordset(${JSON.stringify(points)}::jsonb) as f(id uuid,at timestamptz,lat float8,lng float8,segment int)`);
  const inserted = await one(
    tx,
    sql`select count(*) n from kyb.points where ${batch}=${n} and segment<0`,
  );
  check(+inserted.n >= 2, "기존 보고와 중복되는 경로입니다", 409);
  await audit(c, "importWalk", points[0].id);
  return +inserted.n;
}
export async function pointNotes({ tx }: Context) {
  return rows(
    tx,
    sql`select n.id,n.point,n.body,n.at,e.id as post
    from kyb.point_notes n join kyb.points p on p.id=n.point
    left join kyb.entries e on e.id=n.id and e.kind='post' and e.uid=p.uid and e.point=p.id
    where not p.hidden and p.visible<=now()
    and (e.id is null or (e.published and not e.hidden))
    order by n.at desc,n.id desc`,
  );
}
export async function location(c: Context, a: string, b: any) {
  const { tx, owner } = c;
  if (a === "track") {
    // The post editor only shows the timestamp of the last public report.
    if (b.latestOnly === true && !b.pin) {
      const points = await rows(
        tx,
        sql`select at from kyb.points where ${visible} order by at desc,segment desc limit 1`,
      );
      return { points };
    }
    const target = b.pin ? z.uuid().parse(b.pin) : null;
    // A removal can change a path even when the last point is unchanged.
    const p = await one(
      tx,
      sql`select t.id,t.at,
      (select count(*) from kyb.points where ${visible} and at<=t.at) as n
      from kyb.points t where ${visible} and (${target}::uuid is null or t.id=${target}) order by at desc,segment desc limit 1`,
    );
    if (!p) return { points: [], version: "" };
    const version = "rail-v1:" + p.id + ":" + p.n;
    if (version === b.version) return { unchanged: true };
    const samples = await rows(
      tx,
      sql`select id,lat,lng,segment,at from kyb.points where ${visible} and at<=${p.at} order by at,(id=${p.id}),segment`,
    );
    if (samples.at(-1)?.id !== p.id || samples.length !== Number(p.n))
      return { points: [], version: "" };
    const points = recordedPath(samples);
    return {
      version,
      points,
      journey: target ? undefined : journeyProgress(points),
    };
  }
  check(owner);
  if (a === "locationHistory") {
    const before = b.before ? z.uuid().parse(b.before) : null;
    const items = await rows(
      tx,
      sql`select id,at,lat,lng,visible,hidden from kyb.points
      where segment>=0 and uid=${c.me!.id} and (${before}::uuid is null or at<(select at from kyb.points where id=${before} and uid=${c.me!.id}))
      order by at desc limit 51`,
    );
    const walks = before
      ? []
      : await rows(
          tx,
          sql`select (array_agg(id order by at))[1] id, min(at) at,max(at) as finish, max(visible) visible, bool_or(hidden) hidden,count(*) as n
      from kyb.points where segment<0 and uid=${c.me!.id} group by ${batch} order by min(at) desc`,
        );
    return { items: items.slice(0, 50), more: items.length > 50, walks };
  }
  const state = await one(tx, sql`select * from kyb.sharing for update`);
  // The lock serializes the last fix with other devices and late requests.
  // Keep the end of sharing independent of whether the final pin is deleted.
  const arrived =
    !state.active &&
    !!(await one(
      tx,
      sql`select 1 from kyb.audit where action='seoulArrival' limit 1`,
    ));
  if (a === "sharing")
    return {
      ...state,
      ownerId: c.me!.id,
      arrived,
      canReport:
        !arrived && trip(Date.now()).open && process.env.STOP_REPORTS !== "1",
    };
  if (a === "deleteNote") {
    const id = z.uuid().parse(b.id);
    check(
      await one(
        tx,
        sql`delete from kyb.point_notes n using kyb.points p
      where n.id=${id} and p.id=n.point and p.uid=${c.me!.id} returning n.id`,
      ),
      "이미 삭제했거나 찾을 수 없는 한마디입니다",
      404,
    );
    await tx.execute(
      sql`update kyb.entries set hidden=true where id=${id} and kind='post' and uid=${c.me!.id}`,
    );
    return audit(c, a, id);
  }
  if (a === "deleteWalk") {
    const id = z.uuid().parse(b.id);
    const walk = await one(
      tx,
      sql`select ${batch} as n from kyb.points where id=${id} and segment<0 and uid=${c.me!.id}`,
    );
    check(walk, "이미 삭제했거나 찾을 수 없는 기록입니다", 404);
    const match = sql`segment<0 and ${batch}=${walk.n} and uid=${c.me!.id}`;
    await tx.execute(
      sql`update kyb.entries set point=null where point in (select id from kyb.points where ${match})`,
    );
    await tx.execute(sql`delete from kyb.points where ${match}`);
    await recalculate(c);
    await audit(c, a, id);
    return;
  }
  if (a === "deletePoint") {
    const id = z.uuid().parse(b.id);
    const point = await one(
      tx,
      sql`select id from kyb.points where id=${id} and segment>=0 and uid=${c.me!.id} for update`,
    );
    check(point, "이미 삭제했거나 찾을 수 없는 기록입니다", 404);
    await tx.execute(sql`update kyb.entries set point=null where point=${id}`);
    await tx.execute(sql`delete from kyb.points where id=${id}`);
    await recalculate(c);
    await audit(c, a, id);
    return;
  }
  check(
    !arrived || a === "hide" || a === "stop",
    "서울역에 도착해 위치 공유가 종료됐습니다",
    409,
  );
  if (a === "stop" || a === "hide" || a === "resume") {
    if (b.version !== undefined)
      check(
        state.version === b.version,
        "공유 상태가 변경됐습니다. 다시 확인하세요",
        409,
      );
    // Revoke pending automatic reports without disabling manual reporting or GPX.
    if (a === "stop" && b.automaticOnly === true) {
      check(state.active && b.version === state.version);
      await tx.execute(sql`update kyb.sharing set version=version+1`);
      return audit(c, "stop");
    }
    if (a !== "resume")
      await tx.execute(
        sql`update kyb.points set hidden=true where ${a === "hide"} or visible>now()`,
      );
    await tx.execute(
      sql`update kyb.sharing set active=${a === "resume"},version=version+1`,
    );
    await audit(c, a);
    return { version: state.version + 1 };
  }
  const writing = a === "pointNote";
  if (writing) check(b.ownerId === c.me!.id);
  const automatic =
    a === "report" &&
    b.consent === "automatic-immediate" &&
    b.ownerId === c.me!.id;
  if (b.consent === true)
    check(
      false,
      "공개 방식이 변경됐습니다. 새로고침 후 즉시 공개에 동의해 주세요.",
      403,
    );
  check(
    (a === "report" || a === "importWalk" || writing) &&
      state.active &&
      state.version === b.version &&
      (b.consent === "immediate" || automatic) &&
      process.env.STOP_REPORTS !== "1",
    "공유 상태와 동의를 확인하세요",
  );
  const now = +new Date(
    (
      await one(
        tx,
        sql`select date_trunc('milliseconds',clock_timestamp()) as t`,
      )
    ).t,
  );
  check(trip(now).open, "위치 보고 기간이 아닙니다");
  if (a === "importWalk") {
    // One request transaction holds the sharing lock and rolls back every
    // workout if even the last selection is invalid or already registered.
    const walks = z
      .array(z.unknown())
      .min(1)
      .max(20)
      .parse(b.walks === undefined ? [b.points] : b.walks);
    let count = 0;
    for (const walk of walks)
      count += await insertWalk(c, state.version, walk, now);
    await recalculate(c);
    return { count };
  }
  const {
    id: requestId,
    lat,
    lng,
    observed,
  } = z
    .object({
      id: z.uuid(),
      lat: z.number().min(33).max(39),
      lng: z.number().min(124).max(132),
      accuracy: z.number().positive().max(100),
      observed: z.int(),
    })
    .parse(b);
  const text = writing ? z.string().trim().min(1).max(140).parse(b.body) : null;
  const id = writing ? crypto.randomUUID() : requestId;
  if (writing) {
    if (
      await one(
        tx,
        sql`select 1 from kyb.audit where action='pointNote' and target=${requestId}`,
      )
    )
      return;
  } else if (await one(tx, sql`select id from kyb.points where id=${id}`))
    return;
  const addNote = async (point: string) => {
    // Use one ID and timestamp for the bubble and the corresponding feed post.
    await tx.execute(
      sql`with note as (
        insert into kyb.point_notes(id,point,body) values(${requestId},${point},${text})
        returning id,point,body,at
      )
      insert into kyb.entries(id,kind,uid,point,body,at)
      select id,'post',${c.me!.id},point,body,at from note`,
    );
    await audit(c, "pointNote", requestId);
  };
  check(
    !(await one(
      tx,
      sql`select 1 from kyb.audit where action='deletePoint' and target=${id}`,
    )),
    "삭제한 기록입니다. 위치를 다시 확인해 주세요.",
    409,
  );
  check(
    observed >= now - 120000 && observed <= now + 10000,
    "위치를 다시 확인하세요",
    400,
  );
  const g = snap({ lat, lng }),
    last = await one(
      tx,
      sql`select * from kyb.points where not hidden order by at desc,segment desc limit 1`,
    );
  const gap = last ? now - +new Date(last.at) : Infinity,
    d = last ? distance(g, { lat: last.lat, lng: last.lng }) : 0;
  // A note and the automatic report may arrive together. Reuse the matching
  // published position without creating a new segment or changing distance.
  if (
    writing &&
    last &&
    d === 0 &&
    gap <= sameCellCooldown &&
    last.uid === c.me!.id &&
    last.segment === state.version &&
    +new Date(last.visible) <= now
  ) {
    await addNote(last.id);
    return { point: last.id };
  }
  // A refresh or a second visible tab may report the same location.
  if (
    automatic &&
    last &&
    d === 0 &&
    gap <= sameCellCooldown &&
    state.version === last.segment
  )
    return { skipped: true };
  if (last)
    check(
      observed > +new Date(last.observed) &&
        (d > 0 || gap > sameCellCooldown || state.version !== last.segment),
      "최근 보고와 중복되거나 이전에 측정된 위치입니다",
      400,
    );

  const at = new Date(now).toISOString();
  await tx.execute(
    sql`insert into kyb.points(id,uid,consent,sharing_version,segment,observed,at,visible,lat,lng,meters) values(${id},${c.me!.id},2,${state.version},${state.version},${new Date(observed).toISOString()},${at},${at}::timestamptz,${g.lat},${g.lng},0)`,
  );
  const finished = reachedSeoul(now, g);
  if (finished) {
    await tx.execute(
      sql`update kyb.sharing set active=false, version=version+1`,
    );
    await audit(c, "seoulArrival", id);
  }
  await recalculate(c);
  await audit(c, automatic ? "autoReport" : "report", id);
  if (writing) {
    await addNote(id);
    return { at, point: id, arrived: finished };
  }
  return { at, arrived: finished };
}
