import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronRight, CloudOff, ShieldCheck, X } from "lucide-react";
import type { Weather } from "../lib/weather";
import { planEnd } from "../lib/itinerary";
import { stamp, trip } from "../lib/trip";
import { api } from "./ui";
import { RouteOutlook } from "./route-outlook";
import { Sky, WeatherSource } from "./weather-ui";

function outlook(hours: Weather["hours"]) {
  const next = hours.find(
    (h) =>
      !["맑음", "맑은 밤", "구름 조금", "구름 낀 밤", "흐림", "안개"].includes(
        h.sky,
      ),
  );
  if (!next) return "앞으로 3시간은 눈·비 예보가 없어요";
  return stamp(next.at, true).slice(0, 2) + "시 " + next.sky + " 예보가 있어요";
}

const minute = 60_000;
const maxAge = 30 * minute;

// Reuse the request across short visits to the timeline and other tabs.
let cached:
  { point: string; until: number; data: Promise<Weather | null> } | undefined;
function load(point: string, now: number) {
  if (cached?.point === point && cached.until > Date.now()) return cached;
  const data = api("weather", { point })
    .then((r) => r.weather as Weather | null)
    .catch(() => null);
  const started = Date.now();
  const entry = { point, until: started + 10 * minute, data };
  cached = entry;
  // Measure freshness from the model timestamp, including after a tab switch.
  data.then((report) => {
    if (!report) {
      if (cached === entry) cached = undefined;
      return;
    }
    const validFor = report.at + maxAge - now;
    entry.until =
      started + Math.min(10 * minute, Math.max(10_000, validFor - 30_000));
  });
  return entry;
}

export function WeatherButton({
  point,
  place,
  now,
}: {
  point: string;
  place: string;
  now: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const entry = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const hasRoute = trip(now).open && now < planEnd;
  const showRoute = expanded && hasRoute;
  function back() {
    setExpanded(false);
    requestAnimationFrame(() => entry.current?.focus());
  }
  const [report, setWeather] = useState<Weather | null>();
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(false);
  const clock = useEffectEvent(() => now);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      setLoading(true);
      const entry = load(point, clock());
      const data = await entry.data;
      if (!live) return;
      setLoading(false);
      // WeatherButton is keyed by point. A failed refresh must not erase
      // a still valid report or extend its original timestamp.
      setWeather((previous) => data ?? previous ?? null);
      const delay = data ? Math.max(1000, entry.until - Date.now()) : minute;
      timer = setTimeout(refresh, delay);
    }
    refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [point, retry]);
  if (report === undefined) return null;
  const weather = report && now - report.at <= maxAge ? report : null;
  if (!weather && !trip(now).open) return null;
  const hours = weather?.hours.filter((h) => h.at > now).slice(0, 3) ?? [];
  return (
    <>
      <button
        type="button"
        className="weather-button"
        aria-busy={loading}
        aria-haspopup="dialog"
        aria-label={
          weather
            ? `날씨 ${weather.sky} ${weather.temperature}도, 체감 ${weather.feels}도, 3시간 예보 보기`
            : "현재 날씨 조회 불가, 여정 예보 보기"
        }
        onClick={() => dialog.current?.showModal()}
      >
        <span className="row">
          {weather ? (
            <>
              <Sky sky={weather.sky} size={17} />
              {weather.temperature}°C
            </>
          ) : (
            <>
              <CloudOff size={16} aria-hidden />
              예보
            </>
          )}
        </span>
      </button>
      <dialog
        ref={dialog}
        className={`journey-dialog weather-dialog${showRoute ? " route-outlook" : ""}`}
        aria-labelledby={showRoute ? "outlook-title" : "weather-title"}
        onClose={() => setExpanded(false)}
        onCancel={(event) => {
          if (showRoute) {
            event.preventDefault();
            back();
          }
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        {showRoute ? (
          <RouteOutlook
            now={now}
            back={back}
            close={() => dialog.current?.close()}
          />
        ) : (
          <section>
            <div className="journey-dialog-title row justify-between">
              <h3 id="weather-title">{place || "최근 공개 위치"} 날씨</h3>
              <button
                aria-label="날씨 닫기"
                onClick={() => dialog.current?.close()}
              >
                <X size={20} />
              </button>
            </div>
            <div
              className="weather-scroll"
              role="region"
              aria-label="현재 날씨와 시간별 예보"
              tabIndex={0}
            >
              {weather ? (
                <div className="row gap-4 my-4">
                  <Sky sky={weather.sky} size={48} />
                  <div>
                    <strong>
                      {weather.sky} {weather.temperature}°C
                    </strong>
                    <p>체감 {weather.feels}°C</p>
                  </div>
                </div>
              ) : (
                <div role="status" className="weather-outlook my-4">
                  {loading
                    ? "현재 날씨를 확인하고 있어요."
                    : "현재 날씨를 불러오지 못했어요."}
                  <button
                    type="button"
                    className="mx-auto underline min-h-11"
                    disabled={loading}
                    onClick={() => setRetry((x) => x + 1)}
                  >
                    다시 시도
                  </button>
                </div>
              )}
              {hours.length === 3 && (
                <>
                  <p className="weather-outlook">{outlook(hours)}</p>
                  <div className="weather-hours">
                    {hours.map((h) => (
                      <div key={h.at}>
                        {stamp(h.at, true)}
                        <Sky sky={h.sky} size={25} />
                        <b>{h.temperature}°C</b>
                        {h.sky}
                      </div>
                    ))}
                  </div>
                </>
              )}
              {hasRoute && (
                <button
                  type="button"
                  ref={entry}
                  className="outlook-entry"
                  onClick={() => setExpanded(true)}
                >
                  <ShieldCheck size={19} aria-hidden />
                  남은 여정 날씨와 안전 수칙
                  <ChevronRight size={18} aria-hidden />
                </button>
              )}
              {weather && (
                <small>
                  최근 공개 위치 · {stamp(weather.at)} 기준
                  <br />
                  <WeatherSource /> · 기온 반올림
                </small>
              )}
            </div>
          </section>
        )}
      </dialog>
    </>
  );
}
