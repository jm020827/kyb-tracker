import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
const site = "http://localhost:3000";
const page = await browser.newPage({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  reducedMotion: "no-preference",
  permissions: ["geolocation"],
  geolocation: { latitude: 37.5, longitude: 127, accuracy: 9 },
});
page.setDefaultTimeout(10000);
const errors = [];
const calls = [];
page.on("pageerror", (e) => errors.push(e.message));
let role, journey;
let now = Date.parse("2026-12-22T12:00:00+09:00");
const points = [];
const click = (name) =>
  page.getByRole("button", { name, exact: true }).first().click();
const link = page.getByText("테스트 지도", { exact: true });
try {
  await page.route(site + "/api", (route) => {
    const req = route.request();
    if (req.method() === "GET")
      return route.fulfill({
        json: {
          csrf: "fixture",
          me: role
            ? { id: "abc", nickname: "test", email: "a@example.test", role }
            : null,
          now,
        },
      });
    calls.push(req.postDataJSON().a);
    return route.fulfill({
      json: {
        points,
        // The fourth report is a routine update, not an activity waypoint.
        waypoints: points.slice(0, 3).map((p) => p.id),
        journey,
        items: [],
        count: 0,
        active: false,
      },
    });
  });
  for (role of [null, "member", "owner", "admin"]) {
    await page.goto(site, { waitUntil: "domcontentloaded" });
    await click("메뉴");
    await click("설정");
    await page.getByText("움직임 줄이기").waitFor();
    assert.equal(await link.count(), +(role === "admin"));
  }
  const motion = (name) => page.getByRole("switch", { name, exact: true });
  const reduce = motion("움직임 줄이기");
  const options = [motion("캐릭터 걷기"), motion("예상 진행 경로 표시")];
  const checkMotion = async (blocked) => {
    await page.locator("#motion-restriction").waitFor({
      state: blocked ? "visible" : "detached",
    });
    for (const option of options) {
      assert.equal(await option.isDisabled(), blocked);
      assert.equal(await option.isChecked(), !blocked);
      assert.equal(
        await option.getAttribute("aria-describedby"),
        blocked ? "motion-restriction" : null,
      );
    }
  };
  for (const option of options) {
    assert.equal(await option.isChecked(), false);
    await option.click();
  }
  await reduce.click();
  await checkMotion(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByText(/둘 다 끄면/).waitFor();
  await reduce.click();
  await checkMotion(true);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await checkMotion(false);
  calls.length = 0;
  await link.click();
  await click("경로 테스트");
  await click("테스트 위치 추가");
  await click("뒤로");
  await page.getByLabel("테스트 경로 불러오기").selectOption({ index: 1 });
  await page.locator(".marker").waitFor();
  await click("한마디");
  await page.getByLabel("한마디 내용").fill("비공개 한마디");
  await click("한마디 보내기");
  await page.locator(".current-note").waitFor();
  await page.screenshot({ path: ".local/screen-test-map.png" });
  await click("뒤로");
  await link.click();
  await page.locator(".current-note").click();
  page.once("dialog", (d) => d.accept());
  await click("한마디 삭제");
  await page.locator(".current-note").waitFor({ state: "detached" });
  // The imported manual sample is also a report. Tapping adds a second one.
  await page.locator(".report-dot").waitFor();
  await page.locator(".map-canvas").tap({ position: { x: 120, y: 240 } });
  await page.locator(".report-dot").nth(1).waitFor();
  assert.equal(await page.locator(".report-dot").count(), 2);
  await click("위치 공유 테스트");
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("kyb:test-map:v1:abc"))?.samples
        ?.length === 3,
  );
  assert(
    Math.abs(
      (await page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("kyb:test-map:v1:abc")).samples.at(
            -1,
          ).lat,
      )) - 37.5,
    ) < 0.001,
  );
  await click("공유 중지");
  await click("마지막 지점 삭제");
  page.once("dialog", (d) => d.accept());
  await click("초기화");
  await page.locator(".marker").waitFor({ state: "detached" });
  assert.deepEqual(
    calls.filter(
      (a) => !["view", "track", "pendingDonations", "inbox"].includes(a),
    ),
    [],
  );
  // Keep real SDK tiles pending while dragging the map. A tile near the
  // edge should move into the center band before the drag even finishes.
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/tile/**", async (route) => {
    await hold;
    await route.continue();
  });
  const report = (i) => ({
    id: String(i),
    segment: 0,
    report: true,
    meters: i * 100,
    lat: 37.5119,
    lng: 127.4226 + (i - 3) * 0.001134,
    at: new Date(
      Date.parse("2026-12-22T11:59:00+09:00") + (i - 3) * 90000,
    ).toISOString(),
  });
  points.push(...[0, 1, 2].map(report));
  await page.goto(site, { waitUntil: "domcontentloaded" });
  const pendingTiles = '.map-canvas img[src*="/tile/"]';
  await page.waitForFunction(
    (selector) =>
      [...document.querySelectorAll(selector)].some(
        (i) => i.fetchPriority === "high",
      ),
    pendingTiles,
  );
  const priorities = await page
    .locator(pendingTiles)
    .evaluateAll((images) =>
      Object.fromEntries(images.map((i) => [i.src, i.fetchPriority])),
    );
  // The forecast must not wait for tile completion or a fallback timeout.
  await page.locator(".walking .marker.projected").waitFor({ timeout: 2500 });
  const recorded = page.locator(".recorded-pin");
  assert.equal(await page.locator(".report-dot").count(), 3);
  assert.equal(await recorded.count(), 1);
  assert.match(await recorded.getAttribute("aria-label"), /11:57$/);
  const session = await page.context().newCDPSession(page);
  const touch = (type, y) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: y ? [{ x: 170, y }] : [],
    });
  await touch("touchStart", 220);
  for (const y of [240, 280, 340, 400, 460]) await touch("touchMove", y);
  await page.waitForFunction(
    ({ selector, priorities }) =>
      [...document.querySelectorAll(selector)].some(
        (i) =>
          ["low", "auto"].includes(priorities[i.src]) &&
          i.fetchPriority === "high",
      ),
    { selector: pendingTiles, priorities },
  );
  await touch("touchEnd");
  release();
  console.log("Pending tiles reprioritized during drag");
  const mapRoot = await page
    .locator(".map-canvas")
    .evaluateHandle((node) => node.firstElementChild);
  points.push(report(3));
  await page.evaluate(() =>
    window.dispatchEvent(new Event("kyb-location-reported")),
  );
  await page.waitForFunction(
    () => document.querySelectorAll(".report-dot").length === 4,
  );
  await page.locator(".walking .marker.projected").waitFor();
  assert(
    await mapRoot.evaluate(
      (root) =>
        root === document.querySelector(".map-canvas").firstElementChild,
    ),
  );
  assert.equal(await recorded.count(), 1);
  assert.match(await recorded.getAttribute("aria-label"), /11:59$/);
  await page.getByLabel("지도 표시 설정").click();
  const waypoints = motion("활동 지점 표시");
  await waypoints.click();
  assert.equal(await page.locator(".report-dot").count(), 1);
  assert.equal(await recorded.count(), 1);
  await waypoints.click();
  await page.getByLabel("지도 표시 설정").click();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".marker.projected").waitFor({ state: "detached" });
  assert.equal(await page.locator(".walking").count(), 0);
  assert.equal(await recorded.count(), 0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".walking .marker.projected").waitFor();
  console.log("Motion settings, early forecast and live map reuse verified");
  const badge = page.locator(".projected span");
  assert.match(await badge.innerText(), /km\/h$/);
  for (const walking of [true, false]) {
    await click("메뉴");
    await click("설정");
    if (walking) await motion("현재 예상 속도 표시").click();
    else await motion("캐릭터 걷기").click();
    await click("뒤로");
    await click("뒤로");
    await page
      .locator(walking ? ".marker.projected" : ".forecast-pin")
      .waitFor();
    assert.equal(await badge.innerText(), "예상 위치");
    assert.equal(await recorded.count(), walking ? 1 : 0);
  }
  console.log("Speed preference verified on both forecast markers");
  // Keep both dialogs open across KST midnight, without a new track.
  const midnight = Date.parse("2026-12-23T00:00:00+09:00");
  // The SDK detaches off-screen overlays. Frame the destinations before
  // opening the dialogs so the rollover can be checked without recentering.
  points[0].lng = 127.35;
  points.at(-1).lng = 129.0;
  now = midnight - 1;
  journey = {
    at: points.at(-1).at,
    total: 243.5,
    km: 48,
    daily: 20,
    goal: 25,
    leg: "하남 → 팔당 → 국수",
    forecast: null,
  };
  await page.clock.setFixedTime(now);
  await page.goto(site, { waitUntil: "domcontentloaded" });
  await page.locator(".marker").first().waitFor();
  await click("전체 경로");
  const goal = page.locator(".goal-pin");
  assert.equal(await goal.innerText(), "오늘 목표 · 국수");
  await page.locator(".journey-summary").click();
  const detail = page.locator('dialog[aria-labelledby="journey-title"]');
  await detail.getByText("80.0%").waitFor();
  await detail.locator(".journey-leg").click();
  const selected = page.locator('li[aria-current="date"]');
  await selected.getByText("12.22").waitFor();
  await page.getByText("9일 · 243.5 km", { exact: true }).waitFor();
  const reports = () => calls.filter((a) => a === "track").length;
  const beforeMidnight = reports();
  await page.clock.setFixedTime(midnight);
  await selected.getByText("12.23").waitFor({ timeout: 2500 });
  assert.equal(await goal.innerText(), "오늘 목표 · 단월");
  await click("전체 여정 닫기");
  assert.match(
    await detail.locator(".journey-leg").innerText(),
    /DAY 3\s+국수 → 용문 → 단월/,
  );
  await detail.getByText("0.0%", { exact: true }).waitFor();
  await detail.getByText(/첫 위치 기록/).waitFor();
  await detail.locator(".journey-leg").click();
  for (const [date, destination, leg, km] of [
    ["12.24", "횡성읍", "단월 → 청운 → 횡성읍", "35.8"],
    ["12.25", "둔내", "횡성읍 → 둔내", "27.3"],
    ["12.26", "장평", "둔내 → 장평", "28.6"],
    ["12.27", "진부", "장평 → 진부", "18.7"],
    ["12.28", "횡계", "진부 → 횡계", "16.9"],
    ["12.29", "안목해변", "횡계 → 대관령 정상(일출) → 안목해변", "31.2"],
  ]) {
    await page.clock.setFixedTime(
      Date.parse("2026-12-" + date.slice(3) + "T00:00:00+09:00"),
    );
    await selected.getByText(date).waitFor({ timeout: 2500 });
    assert.equal(await goal.innerText(), "오늘 목표 · " + destination);
    assert.equal(await selected.locator("span").innerText(), leg);
    assert.equal(await selected.locator("b").last().innerText(), km + " km");
  }
  assert.equal(reports(), beforeMidnight);
  console.log("KST date, itinerary and progress updated without a new report");
  const origin = page.getByRole("button", { name: "출발 서울대 정문" });
  assert.equal(await origin.count(), 0);
  // Replay the first public report and one later point on the same route.
  points.splice(
    0,
    points.length,
    {
      ...points[0],
      lat: 37.540468,
      lng: 127.254237,
      at: "2026-12-22T04:33:15.284Z",
    },
    { ...points.at(-1), at: "2026-12-22T13:30:00.000Z" },
  );
  await page.goto(site, { waitUntil: "domcontentloaded" });
  await page.locator(".marker").first().waitFor();
  await click("전체 경로");
  await origin.tap();
  const pinInfo = page.locator(".goal-detail");
  assert.match(await pinInfo.innerText(), /네이버 지도/);
  await goal.locator("span").tap();
  assert.equal(await pinInfo.count(), 1);
  assert.match(await pinInfo.innerText(), /오늘 목표/);
  await page.keyboard.press("Escape");
  await pinInfo.waitFor({ state: "hidden" });
  console.log("Departure and goal pin details verified");

  const countBefore = reports();
  await page.locator(".journey-day").click();
  await selected.locator("button").click();
  const dayMap = page.getByRole("dialog", { name: "날짜별 경로" });
  const tip = dayMap.locator(".report-time");
  await tip.waitFor();
  assert.equal(await tip.locator("small").innerText(), "12.22");
  assert.match(await tip.innerText(), /22:30$/);
  await click("이전 날짜");
  assert.ok(await dayMap.getByLabel("이전 날짜").isDisabled());
  await click("선택 구간");
  await dayMap.getByLabel("최근 공개 위치로 이동").click();
  await tip.waitFor();
  await dayMap.getByRole("button", { name: "전체 경로", exact: true }).click();
  await click("다음 날짜");
  await click("전체 여정");
  await selected.waitFor();
  await click("전체 여정 닫기");
  assert.equal(reports(), countBefore);
  console.log("Day routes, last report label and shared feed verified");
  await page.locator(".turtle-trigger").click();
  const roadviewTrigger = page.getByRole("button", {
    name: "김용범의 시선",
    exact: true,
  });
  await roadviewTrigger.waitFor();
  await roadviewTrigger.click();
  const roadviewDialog = page.locator(
    'dialog[aria-labelledby="roadview-title"]',
  );
  await roadviewDialog.waitFor();
  await click("로드뷰 닫기");
  await roadviewDialog.waitFor({ state: "detached" });
  console.log("Turtle menu and roadview dialog verified");
  // An old but still valid response must refresh before the normal ten
  // minutes. An outage must neither clear valid data nor extend its life.
  now = Date.parse("2026-12-27T01:29:00+09:00");
  await page.clock.install({ time: now });
  let weatherCalls = 0;
  await page.route(site + "/api", (route) => {
    const req = route.request();
    if (req.method() !== "POST" || req.postDataJSON().a !== "weather")
      return route.fallback();
    weatherCalls++;
    const at =
      now + (weatherCalls === 1 ? -29 : weatherCalls === 2 ? -14 : 16) * 60_000;
    const weather = {
      at,
      temperature: -20 + weatherCalls,
      feels: -24,
      sky: "맑은 밤",
      hours: [],
    };
    return route.fulfill({
      json: {
        weather: weatherCalls === 3 || weatherCalls === 4 ? null : weather,
      },
    });
  });
  await page.goto(site, { waitUntil: "domcontentloaded" });
  const temp = page.locator(".weather-button");
  await temp.getByText("-19°C").waitFor();
  await page.clock.fastForward(45_000);
  await temp.getByText("-18°C").waitFor();
  const failedRefresh = page.waitForResponse((response) => {
    const req = response.request();
    return (
      req.url() === site + "/api" &&
      req.method() === "POST" &&
      req.postDataJSON().a === "weather"
    );
  });
  await page.clock.fastForward(601_000);
  await (await failedRefresh).finished();
  await page.locator('.weather-button[aria-busy="false"]').waitFor();
  assert.equal(await temp.innerText(), "-18°C");
  assert.equal(weatherCalls, 3);
  await page.clock.fastForward(360_000);
  await temp.getByText("예보").waitFor();
  await temp.click();
  await click("다시 시도");
  await temp.getByText("-15°C").waitFor();
  assert.equal(weatherCalls, 5);
  console.log("Weather expiry, failed refresh and retry verified");
  assert.deepEqual(errors, []);
  console.log(
    "Private admin map, access, routes, notes, GPS and reset verified",
  );
} finally {
  await browser.close();
}
