"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight,
  MessageCircle,
  MessageCirclePlus,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { stamp } from "../lib/trip";
import { currentPoint, reportEvent, forgetSharing } from "./auto-share";
import { api, type Data, useApp } from "./ui";

type Spot = { point: Data; notes: Data[] };
const cell = (p: Data) => p.lat + "," + p.lng;

export const markerMovedEvent = "kyb-map-marker-moved";

function NotePin({
  view,
  spot,
  current,
  expanded,
  open,
  close,
  children,
}: {
  view: Data;
  spot: Spot;
  current: boolean;
  expanded: boolean;
  open: () => void;
  close: () => void;
  children?: ReactNode;
}) {
  const [host, setHost] = useState<HTMLElement>();
  const panel = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<Data | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const {
    point: { lat, lng },
    notes,
  } = spot;
  useEffect(() => {
    const element = document.createElement("div");
    element.className = "note-anchor";
    const overlay = new view.m.CustomOverlay({
      map: view.map,
      position: new view.m.LatLng(lat, lng),
      content: element,
      clickable: true,
      zIndex: 3,
    });
    overlayRef.current = overlay;
    setHost(element);
    return () => {
      overlay.setMap(null);
      overlayRef.current = null;
    };
  }, [view, lat, lng]);

  useEffect(() => {
    overlayRef.current?.setZIndex(expanded ? 8 : current ? 4 : 3);
    if (expanded) dismiss.current?.focus({ preventScroll: true });
  }, [host, current, expanded]);

  useEffect(() => {
    const element = panel.current;
    const canvas = host?.closest(".map-canvas");
    if (!host || !canvas || !element) return;
    let frame = 0;
    function place() {
      frame = 0;
      const bounds = canvas!.getBoundingClientRect();
      const anchor = host!.getBoundingClientRect();
      const width = element!.offsetWidth;
      const height = element!.offsetHeight;
      const turtle = view.marker?.getBoundingClientRect();
      const x = anchor.left;
      const y = anchor.top;
      const half = width / 2;
      const shift =
        x >= bounds.left && x <= bounds.right
          ? Math.max(
              bounds.left + half + 8 - x,
              Math.min(0, bounds.right - half - 8 - x),
            )
          : 0;
      const left = x + shift - half;
      const top = y - height - 9;
      const overlap =
        turtle && left < turtle.right + 4 && left + width > turtle.left - 4;
      const collides =
        overlap && top < turtle.bottom + 4 && y - 9 > turtle.top - 4;
      const below =
        collides || (top < bounds.top + 8 && y + height + 12 < bounds.bottom);
      const gap =
        below && overlap && turtle.bottom > y
          ? Math.max(9, turtle.bottom + 8 - y)
          : 9;
      element!.dataset.below = below ? "true" : "false";
      element!.style.setProperty("--note-shift", shift + "px");
      element!.style.setProperty("--note-gap", gap + "px");
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(place);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    observer.observe(canvas);
    view.m.event.addListener(view.map, "bounds_changed", schedule);
    canvas.addEventListener(markerMovedEvent, schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      view.m.event.removeListener(view.map, "bounds_changed", schedule);
      canvas.removeEventListener(markerMovedEvent, schedule);
    };
  }, [host, view]);

  useEffect(() => {
    if (!expanded || !host) return;
    function outside(event: PointerEvent) {
      if (!host!.contains(event.target as Node)) close();
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [expanded, host, close]);

  const closeAndFocus = () => {
    close();
    requestAnimationFrame(() =>
      trigger.current?.focus({ preventScroll: true }),
    );
  };

  if (!host) return null;
  return createPortal(
    <div
      className="note-popover"
      ref={panel}
      onKeyDown={(event) => {
        if (expanded && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeAndFocus();
        }
      }}
    >
      {expanded ? (
        <section className="note-expanded" aria-label="김용범의 한마디">
          <div className="note-expanded-head">
            <b>김용범의 한마디</b>
            <button
              type="button"
              ref={dismiss}
              aria-label="한마디 닫기"
              onClick={closeAndFocus}
            >
              <X size={16} />
            </button>
          </div>
          {children}
        </section>
      ) : (
        <button
          type="button"
          ref={trigger}
          className={current ? "note-pin current-note" : "note-pin"}
          aria-label={`한마디 보기 · ${notes[0].body}`}
          aria-expanded={false}
          onClick={open}
        >
          {current ? <span>{notes[0].body}</span> : <MessageCircle size={16} />}
          {notes.length > 1 && <b>{notes.length}</b>}
        </button>
      )}
    </div>,
    host,
  );
}

export type TestNotes = {
  writeNote: (body: string) => void;
  deleteNote: (id: string) => void;
};
export function PointNotes({
  test,
  view,
  points,
  notes,
  canWrite,
  showPins = true,
}: {
  view: Data | null;
  points: Data[];
  notes: Data[];
  test?: TestNotes;
  canWrite: boolean;
  showPins?: boolean;
}) {
  const { owner, me, toast, run, go } = useApp();
  const [draft, setDraft] = useState("");
  const [composing, write] = useState(false);
  const [selected, select] = useState("");
  const [issue, fail] = useState("");
  const [sending, send] = useState(false);
  const spots = useMemo(() => {
    const positions = new Map(points.map((p) => [p.id, p]));
    const grouped = new Map<string, Spot>();
    for (const note of notes) {
      const point = positions.get(note.point);
      if (!point) continue;
      const key = cell(point);
      const spot = grouped.get(key) ?? { point, notes: [] };
      spot.notes.push(note);
      grouped.set(key, spot);
    }
    return grouped;
  }, [points, notes]);
  const latest = points.at(-1);
  const closeNote = useCallback(() => select(""), []);
  const spot = showPins ? spots.get(selected) : undefined;
  const sync = () => window.dispatchEvent(new Event(reportEvent));
  const publish = async () => {
    if (!me || !canWrite || sending || !draft.trim()) return;
    fail("");
    send(true);
    try {
      if (test) {
        test.writeNote(draft.trim());
        setDraft("");
        write(false);
        toast("테스트 지도에만 남겼어요");
        return;
      }
      const sharing = await api("sharing");
      if (!sharing.canReport || sharing.ownerId !== me.id)
        throw Error("지금은 위치를 공유할 수 없어요.");
      if (!sharing.active)
        throw Error(
          "위치 공유가 중지됐어요. 공유를 재개한 뒤 다시 보내 주세요.",
        );
      if (document.hidden) throw Error("화면으로 돌아온 뒤 다시 보내 주세요.");
      const fix = await currentPoint();
      const result = await api("pointNote", {
        ...fix,
        body: draft.trim(),
        ownerId: me.id,
        version: sharing.version,
        consent: "immediate",
      });
      if (result.arrived) forgetSharing(me.id);
      setDraft("");
      write(false);
      sync();
      toast("지도와 게시물에 한마디를 올렸어요");
    } catch (e) {
      fail(
        e instanceof Error && /[가-힣]/.test(e.message)
          ? e.message
          : "연결을 확인한 뒤 다시 보내 주세요.",
      );
    } finally {
      send(false);
    }
  };
  return (
    <>
      {showPins &&
        view &&
        latest &&
        Array.from(spots, ([key, group]) => (
          <NotePin
            key={key}
            view={view}
            spot={group}
            current={key === cell(latest)}
            expanded={selected === key && !composing}
            open={() => {
              if (!composing) select(key);
            }}
            close={closeNote}
          >
            {selected === key && !composing && (
              <div className="note-history">
                {group.notes.map((n) => (
                  <article key={n.id}>
                    <p>{n.body}</p>
                    <div className="row">
                      <small>{stamp(n.at)}</small>
                      {!test && n.post && (
                        <button
                          className="text-sm gap-1 text-emerald-700"
                          onClick={() => go("글 보기", { id: n.post })}
                        >
                          게시물 보기 <ChevronRight size={15} />
                        </button>
                      )}
                      {(owner || test) && (
                        <button
                          className="danger ml-auto"
                          aria-label="한마디 삭제"
                          onClick={() => {
                            if (
                              confirm(
                                n.post
                                  ? "한마디를 삭제하면 연결된 게시물도 숨겨져요. 위치 기록은 남습니다. 삭제할까요?"
                                  : "이 한마디만 삭제할까요? 위치 기록은 남아요.",
                              )
                            )
                              run(async () => {
                                if (test) test.deleteNote(n.id);
                                else await api("deleteNote", { id: n.id });
                                if (group.notes.length === 1) select("");
                                if (!test) sync();
                                toast("한마디를 삭제했어요");
                              });
                          }}
                        >
                          <Trash2 size={15} />
                          삭제
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </NotePin>
        ))}
      {canWrite && !composing && !spot && (
        <button
          className="note-write"
          onClick={() => {
            fail("");
            select("");
            write(true);
          }}
        >
          <MessageCirclePlus size={17} />
          한마디
        </button>
      )}
      {canWrite && composing && (
        <form
          className="note-panel"
          onSubmit={(e) => {
            e.preventDefault();
            publish();
          }}
        >
          <div className="row">
            <b>{test ? "테스트 위치에 한마디" : "현재 위치에 한마디"}</b>
            <small className="ml-auto">{draft.length}/140</small>
            <button
              aria-label="작성 닫기"
              type="button"
              disabled={sending}
              onClick={() => write(false)}
            >
              <X size={18} />
            </button>
          </div>
          <div className="row">
            <textarea
              autoFocus
              rows={2}
              maxLength={140}
              value={draft}
              disabled={sending}
              aria-label="한마디 내용"
              placeholder="지금 걷는 길은 어때요?"
              onChange={(e) => setDraft(e.target.value)}
            />
            <button
              className="primary"
              disabled={!draft.trim() || sending}
              aria-label="한마디 보내기"
            >
              <Send size={19} />
            </button>
          </div>
          <small role="status" className={issue ? "danger" : ""}>
            {issue ||
              (test
                ? "마지막 테스트 위치에만 저장돼요."
                : sending
                  ? "위치를 확인하고 있어요…"
                  : "현재 위치(약 100m 단위)와 글이 지도와 게시물에 바로 공개돼요.")}
          </small>
        </form>
      )}
    </>
  );
}
