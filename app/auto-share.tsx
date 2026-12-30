"use client";
import { useEffect, useState } from "react";
import { LocateFixed, Pause, LoaderCircle } from "lucide-react";
import { api, useApp, useData } from "./ui";
import { snap } from "../lib/trip";

const interval = 60_000;
const prefix = "kyb:automatic-immediate:v1:";
const change = "kyb-sharing-change";
const shareNow = "kyb-share-now";
function requestNow() {
  window.dispatchEvent(new Event(shareNow));
}
function locationError(code: number) {
  const chromeIOS = /CriOS/i.test(navigator.userAgent);
  if (code === 1)
    return chromeIOS
      ? "위치 권한을 확인해 주세요. 아이폰 설정 → 개인정보 보호 및 보안 → 위치 서비스 → Chrome에서 ‘앱을 사용하는 동안’을 선택하고 ‘정확한 위치’를 켜 주세요."
      : "위치 권한을 확인해 주세요. 기기와 브라우저에서 이 사이트의 위치 접근을 허용해 주세요.";
  if (code === 3)
    return "위치 확인 시간이 초과됐어요. 야외에서 다시 시도해 주세요.";
  return "현재 위치를 찾을 수 없어요. 위치 서비스를 켜고 다시 시도해 주세요.";
}
export const reportEvent = "kyb-location-reported";

// Only the consented sharing version is kept on this browser, never coordinates.
export function forgetSharing(uid: string) {
  localStorage.removeItem(prefix + uid);
  sessionStorage.setItem(prefix + uid + ":asked", "1");
  window.dispatchEvent(new Event(change));
}

export function currentPoint() {
  return new Promise<{
    id: string;
    lat: number;
    lng: number;
    accuracy: number;
    observed: number;
  }>((resolve, reject) => {
    if (!navigator.geolocation)
      return reject(new Error("위치 기능을 사용할 수 없습니다"));
    navigator.geolocation.getCurrentPosition(
      ({ coords: c, timestamp }) => {
        if (!(c.accuracy > 0 && c.accuracy <= 100))
          return reject(
            new Error(
              "정확도가 낮습니다. ‘정확한 위치’를 켜고 야외에서 다시 시도해 주세요",
            ),
          );
        resolve({
          ...snap({ lat: c.latitude, lng: c.longitude }),
          accuracy: c.accuracy,
          observed: Math.floor(timestamp),
          id: crypto.randomUUID(),
        });
      },
      ({ code }) => reject(new Error(locationError(code))),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  });
}

export function useAutoShare(uid?: string) {
  const [status, setStatus] = useState<
    "off" | "locating" | "active" | "failed"
  >("off");
  const [error, setError] = useState("");
  useEffect(() => {
    setError("");
    setStatus("off");
    if (!uid) return;
    const ownerId = uid;
    const key = prefix + ownerId;
    let generation = 0;
    let timer: number | undefined;
    function pause() {
      generation++;
      window.clearTimeout(timer);
    }
    async function update(event?: Event) {
      pause();
      const token = generation;
      const stored = localStorage.getItem(key);
      if (stored === null) {
        setStatus("off");
        setError("");
        return;
      }
      if (document.hidden) return;
      const live = () =>
        generation === token &&
        !document.hidden &&
        localStorage.getItem(key) === stored;
      setStatus((current) =>
        current === "active" && event?.type !== shareNow
          ? "active"
          : "locating",
      );
      setError("");
      try {
        // Check even explicit taps: another device may have reached Seoul.
        const state = await api("sharing");
        if (!live()) return;
        if (
          !state.active ||
          !state.canReport ||
          state.ownerId !== ownerId ||
          String(state.version) !== stored
        ) {
          forgetSharing(ownerId);
          return;
        }
        const point = await currentPoint();
        if (!live()) return;
        const result = await api("report", {
          ...point,
          version: state.version,
          ownerId,
          consent: "automatic-immediate",
        });
        if (!live()) return;
        if (result.at) window.dispatchEvent(new Event(reportEvent));
        if (result.arrived) {
          forgetSharing(ownerId);
          return;
        }
        setStatus("active");
      } catch (e) {
        if (!live()) return;
        setStatus("failed");
        setError(
          e instanceof Error && e.message === "권한이 없습니다"
            ? "다시 로그인해 주세요"
            : e instanceof Error && /[가-힣]/.test(e.message)
              ? e.message
              : "연결을 확인하고 다시 시도해 주세요",
        );
      }
      if (live()) timer = window.setTimeout(update, interval);
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) update();
    };
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) update();
    };
    update();
    window.addEventListener("storage", sync);
    window.addEventListener(change, update);
    window.addEventListener(shareNow, update);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", restore);
    window.addEventListener("online", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      pause();
      window.removeEventListener("storage", sync);
      window.removeEventListener(change, update);
      window.removeEventListener(shareNow, update);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("online", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [uid]);
  return { status, error };
}
export type AutoShare = ReturnType<typeof useAutoShare>;

export function ShareControl({ auto }: { auto: AutoShare }) {
  const { me, owner, run, toast } = useApp();
  const on = auto.status !== "off";
  const [stopping, setStopping] = useState(false);
  const sharing = useData(!on && owner && !stopping ? "sharing" : "");
  const ownerId = me?.id;
  const key = prefix + ownerId;
  const [permissionError, setPermissionError] = useState("");
  const eligible =
    owner &&
    ownerId &&
    sharing.ownerId === ownerId &&
    sharing.canReport &&
    sharing.active &&
    !on &&
    !stopping;
  useEffect(() => {
    if (!eligible) return;
    const ask = () => {
      if (
        document.hidden ||
        localStorage.getItem(key) !== null ||
        sessionStorage.getItem(key + ":asked")
      )
        return;
      sessionStorage.setItem(key + ":asked", "1");
      // Ask the browser itself. This first permission check never posts a point.
      currentPoint().catch((e) => setPermissionError(e.message));
    };
    ask();
    document.addEventListener("visibilitychange", ask);
    return () => document.removeEventListener("visibilitychange", ask);
  }, [eligible, key]);
  if (!owner || !ownerId || sharing.arrived) return null;
  const start = () =>
    run(async () => {
      const state = sharing.ownerId ? sharing : await api("sharing");
      if (!state.canReport || state.ownerId !== ownerId)
        return toast("지금은 위치를 공유할 수 없습니다");
      if (
        !state.active &&
        !confirm(
          "위치 공유가 중단되어 있습니다. 공유를 재개하고 자동으로 공개할까요?",
        )
      )
        return;
      const version = state.active
        ? state.version
        : (await api("resume", { version: state.version })).version;
      setPermissionError("");
      sessionStorage.setItem(key + ":asked", "1");
      localStorage.setItem(key, String(version));
      requestNow();
    });
  function stop() {
    const version = localStorage.getItem(key);
    forgetSharing(ownerId);
    if (version !== null)
      run(async () => {
        setStopping(true);
        try {
          await api("stop", { version: Number(version), automaticOnly: true });
          toast("자동 공유를 중지했습니다");
        } catch {
          toast(
            "이 브라우저에서 중지했습니다. 메뉴에서 공유 상태를 확인해 주세요",
          );
        } finally {
          setStopping(false);
        }
      });
  }
  const locating = auto.status === "locating";
  const active = auto.status === "active";
  const message = on ? auto.error : permissionError;
  return (
    <div className="auto-share">
      {message && <small role="status">{message}</small>}
      <div className="row">
        <button
          aria-label={active ? "지금 위치 공유" : "위치 공유"}
          disabled={stopping || locating}
          onClick={on ? requestNow : start}
        >
          {locating ? (
            <LoaderCircle className="animate-spin" size={17} />
          ) : (
            <LocateFixed size={17} />
          )}
          <span>
            {locating ? "확인 중" : active ? "지금 공유" : "위치 공유"}
            {!on ? (
              <small>접속 시 자동 공개</small>
            ) : (
              active && <small>자동 공유 중</small>
            )}
          </span>
        </button>
        {on && (
          <button aria-label="자동 위치 공유 중지" onClick={stop}>
            <Pause size={15} fill="currentColor" />
          </button>
        )}
      </div>
    </div>
  );
}
