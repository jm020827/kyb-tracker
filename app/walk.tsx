"use client";
import { useMemo, useRef, useState } from "react";
import { FileUp, Footprints, ChevronRight, Check } from "lucide-react";
import { api, Top, useApp, useData } from "./ui";
import { stamp, trip } from "../lib/trip";
import { parseRoute, routeFiles, type RouteFile } from "./gpx";
import { joinWalks, type PathPoint } from "../lib/path";
import type { RouteTest } from "./route-tests";
import { MapView } from "./map";

type Draft = { routes: PathPoint[][]; example: boolean };
type TestMode = {
  walks: RouteTest[];
  save: (routes: PathPoint[][], example: boolean) => void;
  failed: boolean;
  list: () => void;
};
function errorText(e: unknown) {
  return e instanceof Error && /[가-힣]/.test(e.message)
    ? e.message
    : "경로를 읽지 못했어요. 압축을 풀고 GPX 파일을 선택해 주세요.";
}

export function WalkImport({ test }: { test?: TestMode }) {
  const { now, run, toast, home } = useApp();
  const sharing = useData(test ? "" : "sharing");
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [draft, stage] = useState<Draft>();
  const [files, setFiles] = useState<RouteFile[]>([]);

  const [agree, setAgree] = useState(false);
  const [error, setError] = useState("");
  const joined = useMemo(
    () => joinWalks(draft?.routes ?? test?.walks.map((r) => r.samples) ?? []),
    [draft, test?.walks],
  );
  const { points } = joined;
  const latest = points.at(-1);
  const count = draft?.routes.length ?? test?.walks.length ?? 0;

  const conflict =
    !test &&
    draft &&
    draft.routes.some((walk, i) =>
      draft.routes.some(
        (other, j) =>
          j < i &&
          other[0].at <= walk.at(-1)!.at &&
          walk[0].at <= other.at(-1)!.at,
      ),
    );
  const tooMany = !test && count > 20;
  function reset() {
    stage(undefined);
    setAgree(false);
    setError("");
    scroll.current?.scrollTo(0, 0);
  }
  async function open(picked: File[], example = false) {
    reset();
    setFiles([]);
    const choices: RouteFile[] = [],
      routes: PathPoint[][] = [],
      errors: string[] = [];
    for (const file of picked) {
      try {
        const entries = await routeFiles(file);
        if (entries.length === 1)
          routes.push(parseRoute(await entries[0].read(), now, !!test));
        else choices.push(...entries);
      } catch (e) {
        errors.push(errorText(e));
      }
    }
    setFiles(choices);
    if (routes.length) stage({ routes, example });
    if (errors.length)
      setError(
        (picked.length > 1 ? errors.length + "개 파일을 열지 못했어요. " : "") +
          errors[0],
      );
  }
  async function choose(i: string) {
    setError("");
    setAgree(false);
    try {
      const route = parseRoute(await files[Number(i)].read(), now, !!test);
      stage({
        routes: test ? [route] : [...(draft?.routes ?? []), route],
        example: false,
      });
      scroll.current?.scrollTo(0, 0);
    } catch (e) {
      setError(errorText(e));
    }
  }
  function exclude(i: number) {
    setAgree(false);
    setError("");
    stage({ routes: draft!.routes.filter((_, j) => j !== i), example: false });
  }
  async function register() {
    if (!draft) return;
    if (test) {
      test.save(draft.routes, draft.example);
      reset();
      return;
    }
    if (!agree || conflict || tooMany) return;
    const walks = draft.routes.map((route) =>
      route.map((p) => [Date.parse(p.at), p.lat, p.lng, p.segment]),
    );
    await api("importWalk", {
      version: sharing.version,
      consent: "immediate",
      ...(walks.length === 1 ? { points: walks[0] } : { walks }),
    });
    home("트래커");
    toast("경로를 등록하고 공개했습니다.");
  }

  return (
    <>
      {!test && <Top title="걷기 기록 가져오기" />}
      <div
        ref={scroll}
        className={"scroll gpx-view" + (draft ? " reviewing" : "")}
      >
        {latest && (
          <MapView
            key={draft ? "review" : "registered"}
            points={points}
            preview
            fitRoute={!!draft}
            caption={
              draft
                ? "등록 전 확인"
                : count > 1
                  ? "GPX " + count + "개 이어 보기"
                  : "등록한 경로"
            }
          />
        )}
        <div className="pad stack">
          {error && (
            <p className="danger" role="alert">
              {error}
            </p>
          )}
          {latest ? (
            <>
              <div>
                <div className="row justify-between">
                  <h3>추정 거리 {(latest.meters / 1000).toFixed(2)} km</h3>
                  <small>위치 {points.length}개</small>
                </div>
                <small>
                  {stamp(points[0].at)} ~ {stamp(latest.at)}
                </small>
              </div>
              {(joined.bridges > 0 || joined.overlap) && (
                <div>
                  {joined.bridges > 0 && (
                    <small>주황색 점선은 기록 사이의 추정 경로입니다.</small>
                  )}
                  {test && joined.overlap && (
                    <small>
                      시간이 겹친 부분은 먼저 시작한 기록만 사용했어요.
                    </small>
                  )}
                </div>
              )}
            </>
          ) : test ? (
            <div className="box green">
              <h3 className="row">
                <Footprints />
                비공개 경로 테스트
              </h3>
              <p className="text-sm">
                GPX를 고르고 지도에서 확인한 뒤 ‘경로 등록’을 누르세요. 여러
                개를 등록하면 운동 시각 순으로 이어서 보여 줍니다.
              </p>
              <small>
                이 브라우저에만 저장하며 실제 트래커에는 공개되지 않습니다.
              </small>
            </div>
          ) : (
            <div className="box">
              <h3 className="row">
                <Footprints />
                Apple Watch 걷기 기록
              </h3>
              <ol className="list-decimal pl-5 mt-3 space-y-2 text-sm">
                <li>아이폰 건강 앱에서 오른쪽 위 프로필을 누르세요.</li>
                <li>
                  ‘모든 건강 데이터 내보내기’를 누르고 ZIP을 파일 앱에
                  저장하세요.
                </li>
                <li>
                  ZIP에서 걷기 기록을 고르고 지도와 운동 시각을 확인하세요.
                </li>
              </ol>
              <small className="mt-3">
                GPX 여러 개를 함께 선택할 수도 있습니다. 파일은 이 기기에서만
                읽고, 등록할 때 선택한 경로의 시각과 약 100m 격자 위치만
                전송합니다.
              </small>
            </div>
          )}

          {files.length > 0 && (!draft || !test) && (
            <label>
              {!draft && "운동 경로 " + files.length + "개"}
              <select
                value=""
                onChange={(e) => {
                  const i = e.target.value;
                  run(() => choose(i));
                }}
              >
                <option value="" disabled>
                  {draft ? "ZIP에서 운동 추가" : "경로 선택"}
                </option>
                {files.map((file, i) => (
                  <option key={i} value={i}>
                    {file.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft && !test && count > 1 && (
            <details open={conflict || tooMany} className="walk-selection">
              <summary>선택한 걷기 기록 {count}개</summary>
              {draft.routes.map((route, i) => (
                <div className="row justify-between" key={i}>
                  <small>
                    {stamp(route[0].at)} ~ {stamp(route.at(-1)!.at)}
                  </small>
                  <button
                    className="danger min-h-11 px-2"
                    onClick={() => exclude(i)}
                  >
                    제외
                  </button>
                </div>
              ))}
            </details>
          )}
          {draft ? (
            <>
              {test ? (
                <small>
                  선택한 GPX {count}개를 이 브라우저에만 저장합니다. 실제
                  트래커에는 공개되지 않습니다.
                </small>
              ) : tooMany ? (
                <p role="alert" className="danger">
                  한 번에 운동 20개까지 등록할 수 있어요. 일부 기록을 제외해
                  주세요.
                </p>
              ) : conflict ? (
                <p role="alert" className="danger">
                  시간이 겹치는 기록을 제외한 뒤 경로를 확인해 주세요.
                </p>
              ) : !trip(now).open ? (
                <p>위치 보고 기간이 아닙니다.</p>
              ) : sharing.arrived ? (
                <p>서울역에 도착해 위치 공유를 종료했어요.</p>
              ) : !sharing.active ? (
                <p>내 위치 보고에서 공유를 재개해 주세요.</p>
              ) : (
                <label className="row">
                  <input
                    type="checkbox"
                    checked={agree}
                    onChange={(e) => setAgree(e.target.checked)}
                  />
                  선택한 경로는 등록 즉시 링크를 아는 누구나 볼 수 있고 여정
                  종료 후에도 공개됩니다. 공개에 동의합니다.
                </label>
              )}
              <div className="walk-actions">
                <button className="soft" onClick={reset}>
                  취소
                </button>
                <button
                  className="primary"
                  disabled={
                    !!conflict ||
                    tooMany ||
                    (!test && (!trip(now).open || !sharing.active || !agree))
                  }
                  onClick={() => run(register)}
                >
                  <Check />
                  경로 등록
                </button>
              </div>
            </>
          ) : (
            <>
              {test && latest && (
                <>
                  <small>
                    최신 위치를 중심으로 표시합니다. 지도를 축소하면 이전 경로가
                    보여요.
                  </small>
                  {!test.failed && (
                    <button
                      className="box green row w-full text-left"
                      onClick={test.list}
                    >
                      <span className="min-w-0 grow">
                        <b className="block truncate">
                          {count === 1
                            ? test.walks[0].name
                            : "GPX " + count + "개"}
                        </b>
                        <small>이 브라우저에 저장됨　저장한 경로 보기</small>
                      </span>
                      <ChevronRight size={18} />
                    </button>
                  )}
                </>
              )}
              <input
                hidden
                type="file"
                multiple
                ref={input}
                aria-label="건강 데이터 파일"
                accept={
                  test
                    ? undefined
                    : ".zip,.gpx,application/zip,application/gpx+xml"
                }
                onChange={(e) => {
                  const picked = Array.from(e.target.files || []);
                  e.target.value = "";
                  if (picked.length) run(() => open(picked));
                }}
              />
              <button
                className="primary"
                onClick={() => input.current?.click()}
              >
                <FileUp />
                {latest ? "GPX 또는 ZIP 추가" : "ZIP 또는 GPX 선택"}
              </button>
              {test && (
                <>
                  <button
                    className="soft"
                    onClick={() =>
                      run(async () => {
                        const result = await fetch("/test-walk.gpx");
                        if (!result.ok)
                          throw Error("예제를 불러오지 못했어요.");
                        await open(
                          [
                            new File([await result.blob()], "test-walk.gpx", {
                              type: "application/gpx+xml",
                            }),
                          ],
                          true,
                        );
                      })
                    }
                  >
                    <Footprints />
                    예제 GPX 열기
                  </button>
                  <details className="test-file-help">
                    <summary>안드로이드와 아이폰에서 파일 준비하기</summary>
                    <p>
                      삼성 헬스에서 GPS가 기록된 운동을 열고 더보기에서 ‘GPX
                      파일로 경로 공유’를 눌러 저장하세요.
                    </p>
                    <p>
                      아이폰 건강 앱의 프로필에서 ‘모든 건강 데이터 내보내기’를
                      눌러 ZIP을 파일 앱에 저장하세요.
                    </p>
                    <p>
                      다른 앱도 시각과 좌표가 담긴 GPX 트랙을 사용할 수
                      있습니다. 원본은 업로드하지 않으며, 등록하면 약 100m 격자
                      위치와 시각을 이 브라우저에 저장합니다.
                    </p>
                  </details>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
