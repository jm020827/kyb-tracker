"use client";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Crown,
  Layers,
  Maximize2,
  Clock3,
  ChevronLeft,
  LocateFixed,
  Expand,
  Shrink,
  MapPin,
  MessageCircle,
  SlidersHorizontal,
  TrainFront,
  EyeOff,
  X,
  ChevronRight,
} from "lucide-react";
import {
  api,
  Avatar,
  Data,
  Top,
  Turtle,
  useApp,
  useDeviceReducedMotion,
  money,
} from "./ui";
import { markerMovedEvent, PointNotes, type TestNotes } from "./point-notes";
import {
  RoadviewDialog,
  TurtleViewMenu,
  type RoadviewTarget,
} from "./roadview";
import { headingFor } from "../lib/roadview";
import { positionAt, type PathPoint } from "../lib/path";
import { DioramaButton } from "./diorama-button";
import { PathReplay } from "./path-replay";
import { JourneyCard } from "./journey-card";
import { WeatherButton } from "./weather";
import type { Journey } from "../lib/journey";
import {
  currentPoint,
  forgetSharing,
  reportEvent,
  ShareControl,
  type AutoShare,
} from "./auto-share";
import { dayIndex, stamp, trip, type Geo } from "../lib/trip";
import { approachFor } from "../lib/approach";
import { plannedGoal, restingNearGoal } from "../lib/daily-goal";
import { TripPins } from "./goal-pin";
import { loadFont } from "./typography";
import { forecastAge, recentWalk, walkingHours } from "../lib/walk-estimate";
type Routes = typeof import("../lib/walk-routes");
let loading: Promise<any> | undefined;
export function sdk() {
  const key = process.env.NEXT_PUBLIC_KAKAO_MAP_KEY;
  if (!key) return Promise.reject();
  return (loading ??= new Promise((resolve, reject) => {
    const el = document.createElement("script");
    const abort = () => {
      clearTimeout(timer);
      el.remove();
      reject();
    };
    const timer = setTimeout(abort, 12000);
    el.src =
      "https://dapi.kakao.com/v2/maps/sdk.js?autoload=false&libraries=services&appkey=" +
      encodeURIComponent(key);
    el.onerror = abort;
    el.onload = () => {
      const maps = (window as any).kakao?.maps;
      if (!maps) return abort();
      maps.load(() => {
        clearTimeout(timer);
        resolve(maps);
      });
    };
    document.head.appendChild(el);
  }));
}
// Start downloading while the session resolves. MapView owns errors and retry.
export function prepareMap() {
  void sdk().catch(() => {});
}

// Prefer the legal district so rural locations include the village (리).
const places = new Map<string, Promise<string>>();
export function usePlace(point?: Data) {
  const lat = point?.lat,
    lng = point?.lng;
  const key = lat + "," + lng;
  const [place, setPlace] = useState<{ key: string; label: string }>();
  useEffect(() => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    let active = true;
    let lookup = places.get(key);
    if (!lookup) {
      lookup = sdk()
        .then(
          (m) =>
            new Promise<string>((resolve) => {
              const timer = setTimeout(() => resolve(""), 6000);
              new m.services.Geocoder().coord2RegionCode(
                lng,
                lat,
                (rows: Data[]) => {
                  clearTimeout(timer);
                  const area =
                    rows?.find((r) => r.region_type === "B") ?? rows?.[0];
                  const label = area?.region_4depth_name
                    ? [area.region_3depth_name, area.region_4depth_name]
                        .filter(Boolean)
                        .join(" ")
                    : area?.address_name
                        ?.trim()
                        .split(/\s+/)
                        .slice(-2)
                        .join(" ");
                  resolve(label || "");
                },
              );
            }),
        )
        .catch(() => "");
      if (places.size >= 100) places.delete(places.keys().next().value!);
      places.set(key, lookup);
    }
    lookup.then((label) => {
      if (!label) places.delete(key);
      if (active) setPlace({ key, label });
    });
    return () => {
      active = false;
    };
  }, [key, lat, lng]);
  return place?.key === key ? place.label : undefined;
}

const tileSelector = 'img[src*="/tile/"]';

// Kakao owns tile selection, cancellation and caching. Only hint at the
// order of pending images, including later batches after the first load.
function prioritizeTiles(node: HTMLElement, map: any, events: any) {
  if (!("fetchPriority" in HTMLImageElement.prototype)) return;
  let frame = 0;
  function rank() {
    const tiles = Array.from(
      node.querySelectorAll<HTMLImageElement>(tileSelector),
    ).filter((tile) => !tile.complete);
    if (!tiles.length) return;
    // The canvas can extend above the clipped map on short screens.
    const box = node.parentElement!.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = box.width * 0.05,
      y = box.height * 0.05;
    // Keep a small central band so partially visible columns do not
    // compete with tiles directly under the user's focus after zooming.
    const side = box.width * 0.3,
      edge = box.height * 0.25;
    for (const tile of tiles) {
      const r = tile.getBoundingClientRect();
      const visible =
        r.right > box.left + x &&
        r.left < box.right - x &&
        r.bottom > box.top + y &&
        r.top < box.bottom - y;
      const center =
        r.right > box.left + side &&
        r.left < box.right - side &&
        r.bottom > box.top + edge &&
        r.top < box.bottom - edge;
      const priority = !visible ? "low" : center ? "high" : "auto";
      if (tile.fetchPriority !== priority) tile.fetchPriority = priority;
    }
  }
  function schedule() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        rank();
      });
  }
  // Rank inserted/reused images before the browser dispatches their requests.
  // Coalesce movement of existing tiles to one layout read per frame.
  const observer = new MutationObserver(rank);
  observer.observe(node, {
    childList: true,
    subtree: true,
    attributeFilter: ["src"],
  });
  events.addListener(map, "bounds_changed", schedule);
  events.addListener(map, "idle", schedule);
  rank();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    events.removeListener(map, "bounds_changed", schedule);
    events.removeListener(map, "idle", schedule);
  };
}

// A loaded SDK can still leave an empty canvas when the tile CDN fails.
// Observe only the initial batch, including cached images and late responses.
function watchTiles(node: HTMLElement, failed: (value: boolean) => void) {
  const check = () => {
    const tiles = Array.from(
      node.querySelectorAll<HTMLImageElement>(tileSelector),
    );
    if (!tiles.length || tiles.some((tile) => !tile.complete)) return;
    const blank = !tiles.some((tile) => tile.naturalWidth);
    failed(blank);
    loadFont();
    if (!blank) stop();
  };
  function stop() {
    node.removeEventListener("load", check, true);
    node.removeEventListener("error", check, true);
  }
  node.addEventListener("load", check, true);
  node.addEventListener("error", check, true);
  check();
  return stop;
}

export function useTrack(
  pin?: string,
  withBubbles = false,
  withNotes = false,
  enabled = true,
) {
  const [attempt, retry] = useState(0);
  const [journey, setJourney] = useState<Journey | null>(null);
  const [notes, setNotes] = useState<Data[]>([]);
  const [waypoints, setWaypoints] = useState<string[]>([]);
  const [bubbles, setBubbles] = useState<Data[]>([]);
  const [points, set] = useState<Data[]>(),
    [error, fail] = useState(false);
  useEffect(() => {
    let live = true,
      version = "",
      seq = 0;
    fail(false);
    set(undefined);
    setBubbles([]);
    setNotes([]);
    setWaypoints([]);
    if (!enabled) return;
    const sync = async () => {
      const i = ++seq;
      if (document.hidden) {
        set(undefined);
        version = "";
        return;
      }
      try {
        const data = await api("track", {
          // The writer only needs the latest public timestamp. Other pins are UUIDs.
          ...(pin === "latest" ? { latestOnly: true } : { pin }),
          version,
          bubbles: withBubbles,
          notes: withNotes,
        });
        if (!live || seq !== i) return;
        fail(false);
        if (withBubbles) setBubbles(data.bubbles || []);
        if (withNotes) {
          setNotes(data.notes || []);
          const next: string[] = data.waypoints || [];
          setWaypoints((prev) =>
            prev.length === next.length && prev.every((id, i) => id === next[i])
              ? prev
              : next,
          );
        }
        if (!data.unchanged) {
          version = data.version ?? "";
          set(data.points);
          setJourney(data.journey ?? null);
        }
      } catch {
        if (live && seq === i) {
          version = "";
          fail(true);
          setBubbles([]);
          setNotes([]);
          setWaypoints([]);
          set(undefined);
        }
      }
    };
    sync();
    const timer = setInterval(sync, 60000);
    document.addEventListener("visibilitychange", sync);
    if (!pin) window.addEventListener(reportEvent, sync);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener(reportEvent, sync);
    };
  }, [pin, withBubbles, withNotes, attempt, enabled]);
  return {
    journey,
    notes,
    waypoints,
    bubbles,
    pending: !points && !error,
    points: points ?? [],
    empty: points?.length === 0,
    error,
    retry: () => retry((n) => n + 1),
  };
}
function RecentDonor({ items }: { items: Data[] }) {
  const [index, setIndex] = useState(0);
  const count = Math.min(items.length, 3);
  useEffect(() => {
    if (count < 2) return;
    const timer = window.setInterval(
      () => setIndex((i) => (i + 1) % count),
      6000,
    );
    return () => window.clearInterval(timer);
  }, [count]);
  const item = items[index];
  return (
    <div className="recent-donor" role="group" aria-label="최근 후원">
      <div
        key={index}
        className="donor-row"
        data-rotating={count > 1 || undefined}
      >
        <Avatar u={item} size={32} />
        <div className="donation-bubble">
          <div className="bubble-head">
            <b className="truncate">{item.nickname}</b>
            <DonorRank rank={item.rank} />
            {item.amount != null && (
              <span className="bubble-amount">{money(item.amount)}</span>
            )}
          </div>
          {item.message && <p>{item.message}</p>}
        </div>
      </div>
    </div>
  );
}

function DonationChat({
  items,
  expanded,
  toggle,
}: {
  items: Data[];
  expanded: boolean;
  toggle: () => void;
}) {
  return (
    <>
      {expanded && <RecentDonor key={JSON.stringify(items)} items={items} />}
      <button
        className="round chat-toggle"
        onClick={toggle}
        aria-expanded={expanded}
        aria-label={expanded ? "후원 응원 접기" : "후원 응원 펼치기"}
      >
        <svg
          aria-hidden="true"
          width="26"
          height="26"
          viewBox="0 0 28 28"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M14 24.5C11 22 2.2 15.9 2.2 9.5A6.5 6.5 0 0 1 14 5.7a6.5 6.5 0 0 1 11.8 3.8C25.8 15.9 17 22 14 24.5Z" />
          <path
            strokeWidth="1.65"
            d="m8.9 9.4 2.5 8.1 2.6-8 2.6 8 2.5-8.1M7.8 12.5h12.4"
          />
        </svg>
      </button>
    </>
  );
}
function DonorRank({ rank }: { rank: number | null }) {
  if (!rank || rank < 1 || rank > 3) return null;
  return (
    <span className={"bubble-rank place" + rank}>
      <Crown size={12} fill="currentColor" />
      {rank}위
    </span>
  );
}
const injuryMarks = {
  ankle: `<g class="turtle-injury-ankle">
      <path d="m33 128 15 6-4 5-14-6z" fill="#fff2d4" stroke="#775439" stroke-width="2"/>
      <path d="m32 132 15 6" stroke="#be8d5d" stroke-width="1.6"/>
  </g>`,
  shell: `<g class="turtle-injury-shell">
    <path d="m32 80 7 5m-9 2 6 5m-3 13 7 4m-3-8 6 4" stroke="#b8ae84" stroke-width="3" fill="none"/>
    <g transform="rotate(17 59 105)" stroke="#775439" stroke-width="1.8">
      <rect x="47" y="101" width="23" height="9" rx="3" fill="#ffe4ac"/>
      <path d="M55 103v5m7-5v5" stroke="#be8d5d"/>
    </g>
  </g>`,
  arm: `<g class="turtle-injury-arm">
    <path d="m107 105 4 11 6-1-4-11z" fill="#fff2d4" stroke="#775439" stroke-width="1.8"/>
  </g>`,
  face: `<g class="turtle-injury-face">
      <g transform="rotate(-19 74 86)" stroke="#775439" stroke-width="2">
        <rect x="64" y="81" width="20" height="10" rx="3.5" fill="#ffe4ac"/>
        <path d="M71 83v6m6-6v6" stroke="#be8d5d"/>
      </g>
      <path d="m127 84 3 4m1-6 3 4" stroke="#965345" stroke-width="2.1" fill="none"/>
  </g>`,
};

const injuredTurtle = `<svg class="injured-turtle" style="--stride:1.85s" viewBox="0 0 160 160" width="58" height="58" role="img" aria-label="다친 채 걷는 거북이"
    stroke="#133d34" stroke-width="4.8" stroke-linejoin="round" stroke-linecap="round">
  <g transform="translate(-7 5) rotate(10 77 105)">
    <g class="rear-leg">
      <use href="/turtle.svg#rear-leg"/>
      ${injuryMarks.ankle}
    </g>
    <g class="front-leg" transform="rotate(-15 70 116)">
      <use href="/turtle.svg#front-leg"/>
    </g>
    <use href="/turtle.svg#body"/>
    ${injuryMarks.shell}
    <use href="/turtle.svg#pole" transform="rotate(-9 135 140)"/>
    <use href="/turtle.svg#arm" transform="translate(-1 3) rotate(-4 100 109)"/>
    ${injuryMarks.arm}
    <g transform="translate(2 3) rotate(2 99 82)">
      <use href="/turtle.svg#head"/>
      <path d="M95 83q9 1 18-1v11H95z" fill="#A9EABF" stroke="none"/>
      <path d="m79 63 10 3m26-2 10-4m-26 28q5-3 11-1" fill="none" stroke-width="3.2"/>
      ${injuryMarks.face}
    </g>
  </g>
</svg>`;

function turtleMarker(sleeping: boolean, injured: boolean) {
  if (sleeping) {
    return `<svg class="injured-turtle" viewBox="0 0 160 160" width="58" height="58" role="img" aria-label="잠든 거북이"
        stroke="#133d34" stroke-width="4.8" stroke-linejoin="round" stroke-linecap="round">
      <g transform="translate(-6 17) rotate(19 79 90)">
        <g transform="translate(4 68) scale(1 .44)">
          <use href="/turtle.svg#rear-leg"/>
          ${injuryMarks.ankle}
          <use href="/turtle.svg#front-leg"/>
        </g>
        <use href="/turtle.svg#body"/>
        ${injuryMarks.shell}
        <g transform="translate(-8 -1) rotate(18 100 113)">
          <use href="/turtle.svg#arm"/>
          ${injuryMarks.arm}
        </g>
        <g transform="translate(3 6) rotate(7 97 82)">
          <use href="/turtle.svg#head"/>
          <g fill="#A9EABF" stroke="none">
            <circle cx="85" cy="70" r="4.5"/>
            <circle cx="120" cy="68" r="4.5"/>
          </g>
          <path d="M79 69q6 6 12 0m23-2q6 6 12 0" fill="none" stroke-width="3.6"/>
          ${injuryMarks.face}
        </g>
      </g>
    </svg><span class="sleep-sign" aria-hidden="true">zZZ</span>`;
  }
  if (injured) return injuredTurtle;
  return '<img src="/turtle.svg" width="58" alt="김용범"/>';
}

// Let Kakao move its own overlays during a gesture. Resume from wall time
// after the last zoom step or the end of the drag, without replaying ticks.
function watchGestures(view: Data) {
  const { map, m } = view;
  let timer: ReturnType<typeof setTimeout>;
  const start = () => {
    clearTimeout(timer);
    view.manual = true;
    view.interacting = true;
  };
  const end = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      view.interacting = false;
    }, 150);
  };
  const listeners = [
    ["dragstart", start],
    ["dragend", end],
    ["zoom_start", start],
    ["zoom_changed", end],
  ] as const;
  for (const [name, handler] of listeners)
    m.event.addListener(map, name, handler);
  return () => {
    clearTimeout(timer);
    for (const [name, handler] of listeners)
      m.event.removeListener(map, name, handler);
  };
}

type TrainLayer = { visible: boolean; toggle: () => void };
function MapDisplayMenu({
  train,
  showWaypoints,
  showNotes,
  setShowWaypoints,
  setShowNotes,
}: {
  train?: TrainLayer;
  showWaypoints: boolean;
  showNotes: boolean;
  setShowWaypoints: (show: boolean) => void;
  setShowNotes: (show: boolean) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      const menu = details.current;
      if (menu?.open && !menu.contains(event.target as Node)) menu.open = false;
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);

  return (
    <details
      className="map-display-menu"
      ref={details}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.preventDefault();
        event.currentTarget.open = false;
        summary.current?.focus();
      }}
    >
      <summary ref={summary} aria-label="지도 표시 설정" title="지도 표시 설정">
        <SlidersHorizontal size={19} aria-hidden="true" />
      </summary>
      <div className="map-display-controls" role="group" aria-label="지도 표시">
        <button
          type="button"
          role="switch"
          aria-label="활동 지점 표시"
          aria-checked={showWaypoints}
          onClick={() => {
            localStorage.kybWaypointVisibility = showWaypoints ? "off" : "on";
            setShowWaypoints(!showWaypoints);
          }}
        >
          <MapPin size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          role="switch"
          aria-label="한마디 표시"
          aria-checked={showNotes}
          onClick={() => {
            localStorage.kybNoteVisibility = showNotes ? "off" : "on";
            setShowNotes(!showNotes);
          }}
        >
          <MessageCircle size={15} aria-hidden="true" />
        </button>
        {train && (
          <button
            type="button"
            className="train-layer"
            role="switch"
            aria-label="강릉역에서 서울역까지 귀경 열차 경로 표시"
            aria-checked={train.visible}
            onClick={train.toggle}
          >
            <TrainFront size={15} aria-hidden="true" />
            귀경
          </button>
        )}
      </div>
    </details>
  );
}

export function MapView({
  train,
  points,
  journey,
  bubbles,
  notes,
  waypoints,
  displayHost,
  liveTracker = false,
  past = false,
  replayPoints,
  empty = false,
  pending = false,
  preview = false,
  fitRoute = false,
  caption = "공유 전 미리보기",
  pick,
  test,
  auto,
}: {
  train?: TrainLayer;
  test?: TestNotes & {
    controls: React.ReactNode;
    sleeping?: boolean;
    injured?: boolean;
  };
  auto?: AutoShare;
  bubbles?: Data[];
  notes?: Data[];
  waypoints?: string[];
  displayHost?: HTMLElement | null;
  points: Data[];
  journey?: Journey | null;
  liveTracker?: boolean;
  past?: boolean;
  replayPoints?: PathPoint[];
  empty?: boolean;
  pending?: boolean;
  preview?: boolean;
  fitRoute?: boolean;
  caption?: string;
  pick?: (p: Geo) => void;
}) {
  const [activeMap, setActiveMap] = useState<Data | null>(null);
  const [turtleMenu, setTurtleMenu] = useState(false);
  const [roadview, setRoadview] = useState<RoadviewTarget | null>(null);
  const el = useRef<HTMLDivElement>(null),
    view = useRef<any>(null);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const [time, seek] = useState<number | null>(null);
  const cursor = useRef<number | null>(null);
  const timeline = !preview && !past && points.length > 1;
  const browsing = timeline && time !== null;
  const selected = browsing ? positionAt(points as PathPoint[], time) : null;
  const [wide, expand] = useState(false);
  const [showChat, setShowChat] = useState(true);
  const [retry, reload] = useState(0);
  const [failed, fail] = useState<"sdk" | "tiles" | null>(null),
    [playing, play] = useState<PathPoint[] | null>(null),
    [sky, toggle] = useState(false);
  const { home, now } = useApp();
  const p = points.at(-1),
    { ended } = trip(now);
  const place = usePlace(!preview && activeMap ? p : undefined) ?? "";
  const tracking = past || liveTracker;
  const replaying =
    playing && past && !failed && activeMap && playing[0].id === p?.id;
  useEffect(() => {
    if (!past || pending || failed || !p) play(null);
  }, [past, pending, failed, p]);
  const [showWaypoints, setShowWaypoints] = useState(
    () =>
      typeof window === "undefined" ||
      localStorage.kybWaypointVisibility !== "off",
  );
  const [showNotes, setShowNotes] = useState(
    () =>
      typeof window === "undefined" || localStorage.kybNoteVisibility !== "off",
  );
  const [preferences] = useState(() => {
    const live =
      tracking && typeof window !== "undefined" && localStorage.reduce !== "1";
    return {
      animate: live && localStorage.kybWalk === "1",
      forecast: live && localStorage.kybForecast === "1",
      showSpeed: typeof window !== "undefined" && localStorage.kybSpeed !== "0",
    };
  });
  const animate = liveTracker && !train && preferences.animate;
  const forecast = liveTracker && !train && preferences.forecast;
  const showSpeed = preferences.showSpeed;
  const enabled = animate || forecast;
  const reduced = useDeviceReducedMotion();
  const walk = useMemo(
    () => (forecast ? recentWalk(points as PathPoint[]) : null),
    [forecast, points],
  );
  const previewInjured = !browsing && test?.injured === true;
  const injured = liveTracker || previewInjured;
  const sleeping =
    !browsing &&
    (test?.sleeping === true ||
      (liveTracker && restingNearGoal(points as PathPoint[], now)));
  const active =
    enabled && !reduced && !browsing && !sleeping && walkingHours(now);
  const [routes, setRoutes] = useState<Routes | null>(null);
  const eligible = active && forecastAge(walk, now) !== null;
  useEffect(() => {
    if (!eligible || routes) return;
    // Load alongside the SDK and tiles, only for an eligible forecast.
    let live = true;
    import("../lib/walk-routes")
      .then((mod) => {
        if (live) setRoutes(mod);
      })
      .catch(() => {
        // Keep the recorded position on chunk failure. Retry on the next report.
      });
    return () => {
      live = false;
    };
  }, [eligible, routes, walk]);
  const plan = useMemo(
    () =>
      eligible && routes ? routes.planWalk(points as PathPoint[], walk) : null,
    [eligible, routes, points, walk],
  );
  const recordedArrival =
    forecast && journey?.daily != null && journey.daily >= journey.goal;
  const estimate = useMemo(
    () => (plan && routes ? routes.project(plan, now) : null),
    [routes, plan, now],
  );

  useEffect(() => {
    if (!wide) return;
    const escape = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        event.key === "Escape" &&
        !document.querySelector("dialog[open]")
      )
        expand(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [wide]);
  const today = dayIndex(now);
  const goal = liveTracker && p ? plannedGoal(today) : null;
  const approach = liveTracker ? approachFor(points[0]) : null;
  function fitAll() {
    const v = view.current;
    if (!v || points.length < 2) return;
    const bounds = new v.m.LatLngBounds();
    for (const point of approach ?? [])
      bounds.extend(new v.m.LatLng(point.lat, point.lng));
    for (const point of points) {
      bounds.extend(new v.m.LatLng(point.lat, point.lng));
      for (const bend of point.via ?? [])
        bounds.extend(new v.m.LatLng(bend.lat, bend.lng));
    }
    if (v.projection) {
      for (const vertex of v.projection.getPath()) bounds.extend(vertex);
    }
    if (goal) bounds.extend(new v.m.LatLng(goal.lat, goal.lng));
    const panel = el.current?.parentElement;
    const chat = panel?.querySelector(".recent-donor");
    const bottom =
      chat && panel
        ? panel.getBoundingClientRect().bottom -
          chat.getBoundingClientRect().top
        : panel?.querySelector(".mapcard")?.clientHeight || 0;
    const offset =
      panel && el.current
        ? panel.getBoundingClientRect().top -
          el.current.getBoundingClientRect().top
        : 0;
    const top = panel?.querySelector(".journey-card")?.clientHeight;
    v.map.setBounds(
      bounds,
      (top ? top + 24 : 75) + offset,
      goal ? 48 : 65,
      28 + bottom,
      34,
    );
  }
  // Keep the live SDK instance, camera and map type across report updates.
  // Previews and test maps still start at the selected point.
  const mapSource = tracking ? !!p : p;
  const latestPoint = useEffectEvent(() => p);
  const toggleTurtleMenu = useEffectEvent(() => setTurtleMenu((v) => !v));
  useEffect(() => {
    let live = true;
    fail(null);
    setTurtleMenu(false);
    setRoadview(null);
    cursor.current = null;
    seek(null);
    toggle(false);
    const node = el.current!;
    node.replaceChildren();
    view.current = null;
    setActiveMap(null);
    // Wait for the initial center, even if the SDK is already cached.
    if (pending) return;
    let stopGestures: (() => void) | undefined;
    let stopWatching: (() => void) | undefined;
    let stopPriorities: (() => void) | undefined;
    // Kakao can already report a different center by the time a resize is
    // observed. Remember the last pan/zoom at the previous viewport size.
    let width = node.clientWidth,
      height = node.clientHeight;
    const observer = new ResizeObserver(() => {
      const v = view.current;
      if (!v) return;
      const position = v.viewportCenter;
      v.map.relayout();
      v.map.setCenter(position);
      width = node.clientWidth;
      height = node.clientHeight;
    });
    observer.observe(node);
    sdk()
      .then((m) => {
        if (!live) return;
        const point = latestPoint();
        const center = point
          ? new m.LatLng(point.lat, point.lng)
          : new m.LatLng(37.46, 126.952);
        // Choose the initial viewport once. Subsequent ticks must not undo a pan.
        const map = new m.Map(node, {
          center,
          level: point ? (preview ? 4 : 5) : 9,
        });
        const viewportCenter = map.getCenter();
        view.current = {
          map,
          center,
          m,
          canvas: node,
          initialCenter: viewportCenter,
          viewportCenter,
        };
        m.event.addListener(map, "center_changed", () => {
          if (
            live &&
            node.clientWidth === width &&
            node.clientHeight === height
          )
            view.current.viewportCenter = map.getCenter();
        });
        stopPriorities = prioritizeTiles(node, map, m.event);
        stopWatching = watchTiles(node, (blank) =>
          fail(blank ? "tiles" : null),
        );
        if (tracking) stopGestures = watchGestures(view.current);
        setActiveMap(view.current);
        if (fitRoute) fitAll();
        if (pickRef.current)
          m.event.addListener(map, "click", (e: any) =>
            pickRef.current?.({
              lat: e.latLng.getLat(),
              lng: e.latLng.getLng(),
            }),
          );
      })
      .catch(() => {
        if (!live) return;
        fail("sdk");
        loadFont();
      });
    return () => {
      live = false;
      stopGestures?.();
      stopPriorities?.();
      stopWatching?.();
      observer.disconnect();
      node.replaceChildren();
    };
  }, [mapSource, tracking, fitRoute, retry, pending, preview]);

  useEffect(() => {
    const v = activeMap;
    if (!v || v !== view.current || !p) return;
    const { m, map } = v;
    const layers: { setMap(map: null): void }[] = [];
    function add<T extends { setMap(map: null): void }>(layer: T) {
      layers.push(layer);
      return layer;
    }
    const pos = (point: Data) => new m.LatLng(point.lat, point.lng);
    const center = pos(p);
    v.center = center;
    // The historical and live views share the same Kakao canvas during playback.
    const pin = past ? p.id : null;
    if (v.pin !== undefined && v.pin !== pin) {
      v.manual = false;
      map.setCenter(center);
      if (map.getLevel() !== 5) map.setLevel(5);
      v.initialCenter = map.getCenter();
      setTurtleMenu(false);
      setRoadview(null);
      cursor.current = null;
      seek(null);
    }
    v.pin = pin;
    if (
      liveTracker &&
      !v.manual &&
      cursor.current === null &&
      !map.getBounds().contain(center)
    ) {
      map.setCenter(center);
      v.initialCenter = map.getCenter();
    }
    function draw(path: any[], bridge = false, stroke = "#117a51") {
      if (path.length === 1 && points.length > 1 && !liveTracker && !past)
        add(
          new m.CustomOverlay({
            map,
            position: path[0],
            content: '<span class="isolated"></span>',
          }),
        );
      if (path.length < 2) return;
      const paints = bridge
        ? ([[5, "#c2621c"]] as const)
        : ([
            [11, "#fff"],
            [7, stroke],
          ] as const);
      for (const [weight, color] of paints)
        add(
          new m.Polyline({
            map,
            path,
            strokeWeight: weight,
            strokeColor: color,
            strokeOpacity: 1,
            strokeStyle: bridge ? "shortdash" : "solid",
          }),
        );
    }
    if (approach) draw([...approach.map(pos), pos(points[0])]);
    let line: any[] = [];
    let onTrain = false;
    const route = points.filter((point) => !point.markerOnly);
    for (let i = 0; i < route.length; i++) {
      const point = route[i],
        position = pos(point);
      const bends = point.via?.map((v: Geo) => pos(v)) ?? [];
      if (point.trainMeters != null) {
        if (!onTrain) {
          if (i && bends.length) line.push(bends.shift());
          draw(line);
          line = line.slice(-1);
          onTrain = true;
        }
        line.push(...bends);
      } else if (
        i &&
        (point.bridge || point.segment !== route[i - 1].segment)
      ) {
        draw(line);
        if (point.bridge) draw([line.at(-1), ...bends, position], true);
        line = [];
      } else line.push(...bends);
      line.push(position);
    }
    draw(line, false, onTrain ? "#2563eb" : undefined);

    const interactive = !past && !preview;
    const marker = document.createElement("div");
    marker.className = past
      ? "marker past"
      : sleeping
        ? "marker sleeping"
        : "marker";
    if (interactive) {
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "turtle-trigger";
      trigger.setAttribute("aria-label", "김용범의 시선 메뉴");
      trigger.setAttribute("aria-expanded", "false");
      if (sleeping)
        trigger.setAttribute("aria-description", "기록상 휴식 중으로 추정");
      trigger.innerHTML = turtleMarker(sleeping, injured);
      trigger.addEventListener("pointerdown", (event) =>
        event.stopPropagation(),
      );
      trigger.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleTurtleMenu();
      });
      marker.append(trigger, document.createElement("i"));
    } else {
      marker.innerHTML = past
        ? "<strong>댓글 당시</strong><i></i>"
        : turtleMarker(sleeping, injured) + "<i></i>";
    }
    v.marker = marker;
    v.overlay = add(
      new m.CustomOverlay({
        map,
        position: center,
        content: marker,
        clickable: interactive,
        zIndex: 10,
        yAnchor: 0.86,
      }),
    );
    if (cursor.current !== null) move(cursor.current);
    v.canvas.dispatchEvent(new Event(markerMovedEvent));
    return () => {
      for (const layer of layers) layer.setMap(null);
      v.projection?.setMap(null);
      if (!animate) v.forecastPin?.setMap(null);
      v.projection = v.forecastPin = v.overlay = v.forecastCenter = null;
      v.vertices = v.plan = null;
    };
  }, [
    activeMap,
    p,
    liveTracker,
    preview,
    past,
    sleeping,
    injured,
    animate,
    forecast,
    approach,
  ]);

  // When the turtle moves to the forecast, keep a timestamped pin at
  // the last report even if routine waypoints are hidden. Its identity
  // stays stable as the forecast advances each second.
  const recordedPin = animate && estimate ? p : null;
  useEffect(() => {
    const v = activeMap;
    if (!v || v !== view.current || !p) return;
    const { m, map } = v;
    const pos = (point: Data) => new m.LatLng(point.lat, point.lng);
    const overlays: { setMap(map: null): void }[] = [];
    const dots = new Map<string, Data>();
    const visible = new Set(waypoints);
    for (const point of points) {
      const show =
        liveTracker || past
          ? showWaypoints && visible.has(point.id)
          : point.report;
      if (show || point === recordedPin)
        dots.set(point.lat + "," + point.lng, point);
    }
    if (!dots.size) return;
    const bubble = document.createElement("div");
    bubble.className = "report-time";
    const tooltip = new m.CustomOverlay({
      content: bubble,
      zIndex: 11,
      yAnchor: 1,
      position: pos(p),
    });
    let selected: HTMLElement | null = null;
    let pinned = false;
    let frame = 0;
    function place() {
      frame = 0;
      if (!selected || !bubble.isConnected) return;
      const bounds = v!.canvas.getBoundingClientRect();
      const rect = selected.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const width = bubble.offsetWidth;
      const height = bubble.offsetHeight;
      const marker = v!.marker;
      const obstacles = [
        marker,
        marker?.querySelector("span"),
        ...v!.canvas.querySelectorAll(".note-popover"),
      ]
        .filter((node) => node?.isConnected)
        .map((node) => node.getBoundingClientRect());
      const left = Math.max(
        bounds.left + 6,
        Math.min(x - width / 2, bounds.right - width - 6),
      );
      const above = { side: "above", left, top: y - 18 - height };
      const candidates = [
        above,
        { side: "right", left: x + 36, top: y - height / 2 },
        { side: "left", left: x - 36 - width, top: y - height / 2 },
        { side: "below", left, top: y + 18 },
      ];
      const fits = (c: typeof above) =>
        c.left >= bounds.left + 5 &&
        c.left + width <= bounds.right - 5 &&
        c.top >= bounds.top + 5 &&
        c.top + height <= bounds.bottom - 5;
      const choice =
        candidates.find(
          (c) =>
            fits(c) &&
            !obstacles.some(
              (r) =>
                c.left < r.right + 4 &&
                c.left + width > r.left - 4 &&
                c.top < r.bottom + 4 &&
                c.top + height > r.top - 4,
            ),
        ) ??
        candidates.find(fits) ??
        above;
      bubble.dataset.side = choice.side;
      bubble.style.setProperty("--shift", choice.left + width / 2 - x + "px");
      bubble.style.setProperty("--lift", y - height - choice.top + "px");
    }
    function schedule() {
      if (selected && !frame) frame = requestAnimationFrame(place);
    }
    m.event.addListener(map, "bounds_changed", schedule);
    v.canvas.addEventListener(markerMovedEvent, schedule);
    function dismiss() {
      selected?.classList.remove("selected");
      selected = null;
      pinned = false;
      tooltip.setMap(null);
    }
    function outside(event: PointerEvent) {
      if (selected && !selected.contains(event.target as Node)) dismiss();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    for (const point of dots.values()) {
      const dot = document.createElement("span");
      const recorded = point === recordedPin;
      dot.className = recorded ? "report-dot recorded-pin" : "report-dot";
      const [date, time] = stamp(point.at).split(/\s+/);
      dot.setAttribute(
        "aria-label",
        (recorded ? "마지막 실측 위치 " : "") + date + " " + time,
      );
      dot.setAttribute("role", "button");
      dot.tabIndex = 0;
      const show = () => {
        if (pinned) return;
        selected?.classList.remove("selected");
        selected = dot;
        dot.classList.add("selected");
        const day = document.createElement("small");
        day.textContent = date;
        bubble.replaceChildren(day, time);
        tooltip.setPosition(pos(point));
        tooltip.setMap(map);
        place();
      };
      dot.onpointerenter = (e) => {
        if (e.pointerType === "mouse") show();
      };
      dot.onpointerleave = () => {
        if (selected === dot && !pinned) dismiss();
      };
      dot.onfocus = () => {
        if (dot.matches(":focus-visible")) {
          dismiss();
          show();
        }
      };
      dot.onblur = () => {
        if (selected === dot) dismiss();
      };
      dot.onclick = () => {
        if (pinned && selected === dot) return dismiss();
        dismiss();
        show();
        pinned = true;
      };
      dot.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          dot.click();
        }
      };
      overlays.push(
        new m.CustomOverlay({
          map,
          position: pos(point),
          content: dot,
          zIndex: recorded ? 2 : 1,
        }),
      );
    }

    return () => {
      cancelAnimationFrame(frame);
      m.event.removeListener(map, "bounds_changed", schedule);
      v.canvas.removeEventListener(markerMovedEvent, schedule);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
      dismiss();
      for (const overlay of overlays) overlay.setMap(null);
    };
  }, [
    activeMap,
    p,
    points,
    liveTracker,
    past,
    showWaypoints,
    waypoints,
    recordedPin,
  ]);

  // Only move the display overlay. Never feed a prediction back into the
  // route, notes, geocoder, distance counter or time slider.
  useEffect(() => {
    const v = activeMap;
    if (!v?.overlay || v !== view.current || !forecast) return;
    if (v.projection && (!estimate || v.plan !== plan)) {
      v.projection.setMap(null);
      v.projection = null;
      v.badge.remove();
      v.marker.classList.remove("projected", "west");
      if (!animate) v.forecastPin.setMap(null);
      else if (!browsing) {
        v.overlay.setPosition(v.center);
        v.canvas.dispatchEvent(new Event(markerMovedEvent));
      }
      if (
        !v.manual &&
        v.forecastCenter &&
        !browsing &&
        v.map.getCenter().equals(v.forecastCenter) &&
        !v.map.getBounds().contain(v.center)
      ) {
        v.map.setCenter(v.center);
        v.initialCenter = v.map.getCenter();
      }
      v.forecastCenter = null;
      v.forecastPin = null;
      v.plan = null;
      v.vertices = null;
    }
    if (!estimate || !plan || v.interacting) return;
    if (v.projection && estimate.stopped && v.atLimit) return;
    v.atLimit = estimate.stopped;
    const position = new v.m.LatLng(estimate.lat, estimate.lng);
    if (!v.projection) {
      // A delayed forecast can be kilometres from the last report. Only
      // bring it into view if the visitor hasn't panned or zoomed meanwhile.
      if (
        !v.manual &&
        v.map.getLevel() === 5 &&
        v.map.getCenter().equals(v.initialCenter) &&
        !v.map.getBounds().contain(position)
      ) {
        v.map.setCenter(position);
        v.forecastCenter = v.map.getCenter();
      }
      v.plan = plan;
      v.vertices = plan.line.map((q) => new v.m.LatLng(q.lat, q.lng));
    }
    const path = [v.center, ...v.vertices.slice(1, estimate.index), position];
    if (!v.projection) {
      // Dot-dash distinguishes the forecast from short dashes across GPS gaps.
      v.projection = new v.m.Polyline({
        map: v.map,
        path,
        strokeWeight: 5,
        strokeColor: "#ed680d",
        strokeOpacity: estimate.kind === "waypoint" ? 0.55 : 0.82,
        strokeStyle: "dashdot",
      });
      const pin = animate ? v.marker : document.createElement("div");
      if (animate) {
        v.forecastPin = v.overlay;
      } else {
        pin.className = "forecast-pin";
        pin.append(document.createElement("i"));
        v.forecastPin = new v.m.CustomOverlay({
          map: v.map,
          position,
          content: pin,
          yAnchor: 0.5,
          zIndex: 3,
        });
      }
      pin.classList.add("projected");
      v.badge = document.createElement("span");
      pin.append(v.badge);
    } else {
      v.projection.setPath(path);
    }
    if (animate) v.marker.classList.toggle("west", estimate.west);
    const label =
      estimate.kind === "waypoint"
        ? "거점 방향 예상"
        : estimate.kind === "alternative"
          ? "대체 경로 예상"
          : "예상";
    const text = !showSpeed
      ? "예상 위치"
      : estimate.atGoal
        ? "목표 도착 예상"
        : label +
          " · " +
          (estimate.stopped
            ? "예측 한도"
            : estimate.speed.toFixed(1) + " km/h");
    if (v.badge.textContent !== text) v.badge.textContent = text;
    v.forecastPin.setPosition(position);
    if (animate) v.canvas.dispatchEvent(new Event(markerMovedEvent));
  }, [activeMap, animate, forecast, showSpeed, browsing, plan, estimate]);
  useEffect(() => {
    view.current?.marker
      ?.querySelector(".turtle-trigger")
      ?.setAttribute("aria-expanded", String(turtleMenu));
  }, [turtleMenu, activeMap, p]);

  function openRoadview() {
    const spot = browsing
      ? selected
        ? { lat: selected.lat, lng: selected.lng }
        : null
      : animate && estimate
        ? { lat: estimate.lat, lng: estimate.lng }
        : p
          ? { lat: p.lat, lng: p.lng }
          : null;
    if (!spot) return;
    const forecastSegment: [Geo, Geo] | null =
      !browsing && animate && estimate && plan && estimate.index > 0
        ? [plan.line[estimate.index - 1], plan.line[estimate.index]]
        : null;
    setRoadview({
      ...spot,
      heading: headingFor(points as PathPoint[], {
        time: browsing ? time : null,
        forecastSegment,
      }),
      place: !browsing ? place || undefined : undefined,
      subtitle: browsing
        ? stamp(time!)
        : animate && estimate
          ? "예상 위치"
          : p
            ? stamp(p.at)
            : undefined,
    });
  }

  const turtleSpot =
    !past && !preview
      ? browsing
        ? selected
          ? { lat: selected.lat, lng: selected.lng }
          : null
        : animate && estimate
          ? { lat: estimate.lat, lng: estimate.lng }
          : p
            ? { lat: p.lat, lng: p.lng }
            : null
      : null;

  function move(t: number | null) {
    cursor.current = t;
    seek(t);
    const v = view.current;
    if (!v?.overlay) return;
    const sample = t === null ? p : positionAt(points as PathPoint[], t);
    if (!sample) {
      setTurtleMenu(false);
      v.overlay.setMap(null);
      return;
    }
    const position = new v.m.LatLng(sample.lat, sample.lng);
    v.marker.classList.toggle("estimated", !!sample.estimated);
    v.overlay.setPosition(position);
    v.overlay.setMap(v.map);
    v.map.setCenter(position);
    v.canvas.dispatchEvent(new Event(markerMovedEvent));
  }
  function step(direction: number) {
    const times = points.map((v) => Date.parse(v.at));
    const t =
      direction < 0
        ? times.reverse().find((x) => x < time!)
        : times.find((x) => x > time!);
    if (t !== undefined) move(t);
  }
  const location = p && !preview && !browsing && (
    <>
      <b>
        <span className={past ? "past-dot" : ""} />
        {p.arrived
          ? "서울역 도착"
          : place || (past ? "당시 위치" : ended ? "마지막 위치" : "최근 위치")}
      </b>
      <small>
        {past && "댓글 당시 "}
        {stamp(p.at)} ·{" "}
        {p.trainMeters != null ? (
          "귀경 "
        ) : train ? (
          "귀경 전 "
        ) : journey ? (
          <span className="record-label">기록 </span>
        ) : (
          "약 "
        )}
        {((p.trainMeters ?? p.meters) / 1000).toFixed(1)} km
      </small>
    </>
  );
  const locationButton = location && (
    <button
      type="button"
      className={
        past ? "journey-location" : "route journey-location journey-summary"
      }
      aria-label="위치 확대"
      onClick={() => {
        const v = view.current;
        if (!v) return;
        v.map.setLevel(3);
        v.map.setCenter(v.center);
      }}
    >
      {location}
    </button>
  );
  const displayMenu = (
    <MapDisplayMenu
      train={
        train && {
          visible: train.visible,
          toggle: () => {
            if (view.current) view.current.manual = false;
            train.toggle();
          },
        }
      }
      {...{ showWaypoints, showNotes, setShowWaypoints, setShowNotes }}
    />
  );
  return (
    <div
      className={[
        "map",
        preview ? "preview" : "public-map",
        wide ? "map-wide" : "",
        replaying ? "replaying walking" : "",
        previewInjured ||
        (active && animate && !recordedArrival && !estimate?.stopped)
          ? "walking"
          : "",
      ].join(" ")}
    >
      <div ref={el} className="map-canvas absolute inset-0" hidden={!!failed} />
      {!failed && p?.trainMeters != null && (
        <a
          className="rail-credit"
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noopener noreferrer"
        >
          © OpenStreetMap
        </a>
      )}
      {failed && (
        <div className="fallback">
          <Turtle size={55} />
          지도를 불러오지 못했어요.
          <button
            className="chip pointer-events-auto"
            onClick={() => {
              if (failed === "sdk") loading = undefined;
              reload((n) => n + 1);
            }}
          >
            지도 다시 불러오기
          </button>
          {!past && (browsing ? selected : p) && (
            <small>
              {(browsing ? selected! : p!).lat.toFixed(4)},{" "}
              {(browsing ? selected! : p!).lng.toFixed(4)}
            </small>
          )}
        </div>
      )}
      <button
        className="round map-size"
        aria-label={wide ? "전체 화면 닫기" : "지도 전체 화면"}
        aria-pressed={wide}
        onClick={() => expand(!wide)}
      >
        {wide ? <Shrink size={19} /> : <Expand size={19} />}
      </button>
      {liveTracker &&
        !browsing &&
        (wide
          ? displayMenu
          : displayHost && createPortal(displayMenu, displayHost))}
      {!!bubbles?.length && !browsing && !past && !preview && (
        <DonationChat
          items={bubbles}
          expanded={showChat}
          toggle={() => setShowChat((v) => !v)}
        />
      )}
      {notes && !past && !preview && !browsing && (
        <PointNotes
          view={activeMap}
          points={points}
          notes={notes}
          showPins={!liveTracker || showNotes}
          canWrite={!!auto || !!test}
          test={test}
        />
      )}
      {activeMap && !browsing && !failed && (goal || approach) && (
        <TripPins
          key={today}
          view={activeMap}
          origin={approach?.[0]}
          goal={goal}
          remaining={
            journey &&
            dayIndex(Date.parse(journey.at)) === today &&
            journey.daily !== null
              ? journey.goal - journey.daily
              : null
          }
        />
      )}
      {!past && !preview && (
        <TurtleViewMenu
          view={activeMap}
          position={turtleSpot}
          open={turtleMenu && !!turtleSpot}
          onOpenRoadview={openRoadview}
          onClose={() => setTurtleMenu(false)}
        />
      )}
      {roadview && activeMap?.m && (
        <RoadviewDialog
          maps={activeMap.m}
          target={roadview}
          onClose={() => setRoadview(null)}
        />
      )}
      {test?.controls}
      {auto && <ShareControl auto={auto} />}
      {!past &&
        location &&
        (journey ? (
          <JourneyCard
            journey={journey}
            now={now}
            showSpeed={showSpeed}
            location={location}
            weather={
              liveTracker && p.id ? (
                <WeatherButton
                  key={p.id}
                  point={p.id}
                  place={place}
                  now={now}
                />
              ) : undefined
            }
          />
        ) : (
          locationButton
        ))}
      {!wide && preview && <b className="route">{caption}</b>}
      {!wide && past && !p && (
        <button className="route" onClick={() => home("트래커")}>
          <ChevronLeft size={16} /> 현재 위치로
        </button>
      )}
      {!wide && !preview && !past && !auto && empty && (
        <b className="route">
          <MapPin size={14} /> 공개 위치 없음
        </b>
      )}
      {!preview && points.some((p) => p.bridge) && (
        <small className="bridge-note">추정 구간</small>
      )}
      {!failed && (
        <>
          <button
            className="round layers"
            aria-label="지도 종류"
            onClick={() => {
              const v = view.current;
              if (v) {
                v.map.setMapTypeId(
                  sky ? v.m.MapTypeId.ROADMAP : v.m.MapTypeId.HYBRID,
                );
                toggle(!sky);
              }
            }}
          >
            <Layers />
          </button>
          {points.length > 1 && !browsing && (
            <button
              className={preview ? "round preview-all" : "round tracker-all"}
              aria-label="전체 경로"
              onClick={fitAll}
            >
              <Maximize2 size={19} />
            </button>
          )}
          {p && !browsing && (!preview || points.length > 1) && (
            <button
              className={preview ? "round preview-latest" : "round locate"}
              aria-label={preview ? "최신 위치" : "김용범 위치"}
              onClick={() => {
                const v = view.current;
                if (!v) return;
                v.map.setLevel(preview ? 4 : 5);
                v.map.setCenter(
                  v.projection ? v.forecastPin.getPosition() : v.center,
                );
              }}
            >
              <LocateFixed size={20} />
            </button>
          )}
        </>
      )}
      {liveTracker && !browsing && (
        <DioramaButton points={points} notes={notes ?? []} empty={empty} />
      )}
      {timeline && !browsing && (
        <button
          className="round time-button"
          aria-label="시간별 보기"
          onClick={() => move(Date.parse(p!.at))}
        >
          <Clock3 />
        </button>
      )}
      {browsing && (
        <section className="mapcard">
          <div className="row justify-between">
            <h3>{stamp(time)}</h3>
            <button onClick={() => move(null)}>
              최근 위치로 <X size={16} />
            </button>
          </div>
          <div className="row">
            <button
              aria-label="이전 보고"
              disabled={time <= Date.parse(points[0].at)}
              onClick={() => step(-1)}
            >
              <ChevronLeft />
            </button>
            <input
              className="timeline-range"
              aria-label="보고 사이 시각"
              type="range"
              min={Date.parse(points[0].at)}
              max={Date.parse(p!.at)}
              step="any"
              value={time}
              onChange={(e) => move(Math.round(+e.target.value))}
            />
            <button
              aria-label="다음 보고"
              disabled={time >= Date.parse(p!.at)}
              onClick={() => step(1)}
            >
              <ChevronRight />
            </button>
          </div>
          {selected ? (
            <>
              <strong>
                {selected.estimated ? "추정 위치" : "보고 위치"}　
                {selected.trainMeters != null && selected.trainMeters >= 0
                  ? "귀경 " + (selected.trainMeters / 1000).toFixed(2)
                  : (selected.meters / 1000).toFixed(2)}{" "}
                km
              </strong>
              <small>
                {selected.trainMeters != null && selected.trainMeters >= 0
                  ? "열차 위치는 보고 지점 사이의 선로를 따라 추정해요."
                  : "지점 사이는 도보 경로나 직선을 따라 일정한 속도로 이동했다고 추정해요."}
              </small>
            </>
          ) : (
            <small>이 시각의 위치를 확인할 수 없어요.</small>
          )}
        </section>
      )}
      {replaying && (
        <PathReplay
          view={activeMap!}
          points={playing!}
          turtle={turtleMarker(false, true)}
          finish={() => {
            play(null);
            home("트래커");
          }}
        />
      )}
      {past && p && !wide && !replaying && (
        <section className="mapcard past-summary">
          {locationButton}
          <button
            className="primary"
            onClick={() => {
              if (
                !activeMap?.overlay ||
                failed ||
                !replayPoints ||
                replayPoints.length < 2 ||
                reduced ||
                document.documentElement.classList.contains("reduce")
              )
                home("트래커");
              else play(replayPoints);
            }}
          >
            <LocateFixed size={17} />
            {ended ? "마지막" : "현재"} 위치로
          </button>
        </section>
      )}
    </div>
  );
}
export function Tracker({
  auto,
  displayHost,
}: {
  auto?: AutoShare;
  displayHost: HTMLElement | null;
}) {
  const { arg, liveTrack } = useApp();
  const {
    points: all,
    pending,
    empty,
    error,
    retry,
    bubbles,
    notes,
    waypoints,
    journey,
  } = liveTrack!;
  const [showTrain, setShowTrain] = useState(
    () =>
      typeof window === "undefined" ||
      localStorage.kybTrainVisibility !== "off",
  );
  const train: TrainLayer | undefined =
    !arg.pin && all.at(-1)?.trainMeters != null
      ? {
          visible: showTrain,
          toggle: () => {
            localStorage.kybTrainVisibility = showTrain ? "off" : "on";
            setShowTrain(!showTrain);
          },
        }
      : undefined;
  const { points, replayPoints } = useMemo(() => {
    if (!arg.pin)
      return {
        points: showTrain
          ? all
          : all.filter((point) => point.trainMeters == null),
      };
    const index = all.findIndex((point) => point.id === arg.pin);
    if (index < 0) return { points: [] };
    return {
      points: all.slice(0, index + 1),
      replayPoints: all.slice(index) as PathPoint[],
    };
  }, [all, arg.pin, showTrain]);
  return (
    <>
      <MapView
        points={points}
        train={train}
        journey={arg.pin ? null : journey}
        replayPoints={replayPoints}
        bubbles={bubbles}
        notes={notes}
        waypoints={waypoints}
        displayHost={displayHost}
        liveTracker={!arg.pin}
        past={!!arg.pin}
        empty={empty}
        pending={pending}
        auto={arg.pin || all.at(-1)?.arrived ? undefined : auto}
      />
      {error && (
        <small className="notice">
          위치를 불러오지 못했습니다{" "}
          <button className="underline" onClick={retry}>
            다시 시도
          </button>
        </small>
      )}
    </>
  );
}
export function Report({ automatic }: { automatic: boolean }) {
  const { now, run, toast, home, me } = useApp();
  const [state, set] = useState<Data>({}),
    [point, preview] = useState<Data>(),
    [locating, busy] = useState(false),
    [issue, problem] = useState(""),
    [yes, consent] = useState(false);
  const refresh = async () => {
    set(await api("sharing"));
    preview(undefined);
    consent(false);
  };
  useEffect(() => {
    run(refresh);
  }, []);
  function locate() {
    preview(undefined);
    consent(false);
    busy(true);
    problem("");
    api("sharing")
      .then((fresh) => {
        set(fresh);
        if (fresh.active && fresh.canReport) return currentPoint();
      })
      .then(preview)
      .catch((e) => problem(e.message))
      .finally(() => busy(false));
  }
  const action = (a: string, label: string) =>
    run(async () => {
      if (confirm(label + "하시겠어요?")) {
        if (me) forgetSharing(me.id);
        await api(a);
        await refresh();
        toast("처리했습니다");
      }
    });
  return (
    <>
      <Top title="내 위치 보고" />
      <div className="scroll">
        {point ? (
          <MapView points={[point]} preview />
        ) : (
          <div className="empty">
            <Turtle size={70} />
            {state.arrived
              ? "서울역에 도착해 위치 공유를 종료했어요"
              : "공유 전 내 위치를 확인하세요"}
          </div>
        )}
        <div className="stack pad">
          {point && (
            <div>
              <h3 className="row">
                <MapPin />
                {point.lat.toFixed(4)}, {point.lng.toFixed(4)}
              </h3>
              <small>
                {stamp(point.observed)} 확인　정확도 약{" "}
                {Math.round(point.accuracy)} m
              </small>
            </div>
          )}
          {state.arrived ? null : trip(now).open ? (
            state.active ? (
              <>
                <button className="soft" onClick={locate} disabled={locating}>
                  <LocateFixed />
                  {locating
                    ? "위치 확인 중…"
                    : point
                      ? "다시 확인"
                      : "내 위치 확인"}
                </button>
                {issue && (
                  <div role="alert" className="box peach text-sm">
                    {issue}
                  </div>
                )}
                <b>공유 방식</b>
                <div className="box green">
                  {automatic ? "자동 공유가 켜져 있어요" : "이번 위치만 공유"}
                  <small>
                    {automatic
                      ? "여기서 한 번 더 보고할 수 있어요. 자동 공유는 지도에서 끌 수 있어요."
                      : "1회 전송　약 100m 격자"}
                  </small>
                </div>
                <label className="row">
                  <input
                    type="checkbox"
                    checked={yes}
                    onChange={(e) => consent(e.target.checked)}
                  />
                  이 위치는 보고 즉시 링크를 아는 누구나 볼 수 있고 여정이 끝난
                  뒤에도 공개됩니다. 이에 동의합니다.
                </label>
                <button
                  disabled={!point || !yes}
                  className="primary"
                  onClick={() =>
                    run(async () => {
                      const result = await api("report", {
                        ...point,
                        consent: yes ? "immediate" : false,
                        version: state.version,
                      });
                      if (result.arrived && me) forgetSharing(me.id);
                      home("트래커");
                      toast(
                        result.arrived
                          ? "서울역에 도착해 위치 공유를 종료했어요"
                          : "위치를 공개했습니다",
                      );
                    })
                  }
                >
                  <MapPin />
                  위치 보고
                </button>
                <button onClick={() => action("stop", "새 위치 공유를 중단")}>
                  <EyeOff /> 위치 공유 중단
                </button>
              </>
            ) : (
              state.active === false && (
                <button
                  className="primary"
                  onClick={() => action("resume", "새 위치 공유를 재개")}
                >
                  공유 재개
                </button>
              )
            )
          ) : (
            <b>위치 보고 기간이 아닙니다</b>
          )}
          <button
            className="danger"
            onClick={() =>
              action("hide", "기존 경로와 핀을 모두 숨기고 공유를 중단")
            }
          >
            긴급 숨김
          </button>
          <small>
            공유를 중단해도 공개된 위치는 남습니다. 긴급 숨김은 이전 위치도 모두
            숨깁니다. 이미 저장된 정보는 회수할 수 없습니다.
          </small>
        </div>
      </div>
    </>
  );
}
