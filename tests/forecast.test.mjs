import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "index.html must contain its application script");

function loadApp() {
  const context = vm.createContext({
    document: undefined,
    location: { search: "" },
    URLSearchParams,
    Intl,
    Date,
    Math,
    Map,
    Set,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async () => { throw new Error("unexpected fetch in unit test"); },
  });
  vm.runInContext(`${script}\n;globalThis.__test = {
    windowHours, resolve, modelWindowRain, fetchOmModelRain, fetchHrrrNbm, fetchRipFromSrf, ripFromSrfText, decide,
    mergeHourly, blend, BLEND_NWS_TEMP, BLEND_NWS_SKY, BLEND_NWS_SKY_LONG, BLEND_NWS_WIND,
    setGetJson(fn) { getJson = fn; },
    setWindow(start, end) { WIN_START = start; WIN_END = end; },
  };`, context);
  return context.__test;
}

test("daylight trimming keeps at least three forecast hours", () => {
  const app = loadApp();
  assert.deepEqual(Array.from(app.windowHours(6.5)), [6, 7, 8, 9, 10]);
  assert.deepEqual(Array.from(app.windowHours(9.5)), [8, 9, 10]);
});

test("rain estimate averages available sources and ignores missing ones", () => {
  const app = loadApp();
  const result = app.resolve({ rain: 20 }, { rain: 40 }, 0, {
    hrrr: 60, nbm: null, hourlyRain: 80,
  });
  assert.equal(result.rain, 50);
});

test("HRRR/NBM fetch preserves hourly PoP so each window aggregates independently", async () => {
  const app = loadApp();
  app.setGetJson(async () => ({ hourly: {
    time: ["2026-11-04T06:00", "2026-11-04T07:00", "2026-11-04T08:00", "2026-11-04T09:00", "2026-11-04T10:00",
           "2026-11-04T11:00", "2026-11-04T12:00"],
    precipitation_probability: [0, 0, 30, 60, 0, 90, 80],
  } }));
  const raw = await app.fetchOmModelRain({ lat: 27, lon: -82 }, "gfs_hrrr", 2);
  // Hourly map, not a daily scalar
  assert.equal(typeof raw["2026-11-04"], "object");
  assert.equal(raw["2026-11-04"][8], 30);
  assert.equal(raw["2026-11-04"][11], 90);
  // Different windows see different rain
  assert.equal(app.modelWindowRain(raw, "2026-11-04", [6, 10]), 30);   // smoothed peak of [0,0,30,60,0] → 30
  assert.equal(app.modelWindowRain(raw, "2026-11-04", [10, 12]), 85);  // afternoon rain [0,90,80] → 85
});

test("surf-zone parser accepts multiple punctuation marks before risk", async () => {
  const app = loadApp();
  app.setGetJson(async url => {
    if (url.includes("products/types/SRF")) {
      return { "@graph": [{ "@id": "https://example.test/product" }] };
    }
    return { productText: "FLZ050\nRip Current Risk.... Moderate\n$$" };
  });
  assert.equal(await app.fetchRipFromSrf(), "Moderate");
});

test("missing coldest-hour is treated as UNKNOWN", () => {
  const app = loadApp();
  const d = app.decide({ avgFeels: 78, wind: 5, rain: 5, sun: 90, feelsLow: null });
  assert.equal(d.label, "UNKNOWN");
  assert.match(d.why, /coldest hour/);
});

test("no hourMatcher is applied at fetch time (hourly data is kept)", () => {
  // HRRR/NBM are stored as hourly maps and aggregated per window; they share one OM request.
  assert.doesNotMatch(script, /const hourMatcher = \(date, h\) => windowHours/);
  assert.match(script, /fetchHrrrNbm\(b\)/);
  assert.match(script, /modelWindowRain\(hrrr, date, hours\)/);
});

test("Open-Meteo family adds HRRR and NBM through day 2 only", () => {
  const app = loadApp();
  assert.equal(app.resolve({ rain: 20 }, { rain: 40 }, 2, { hrrr: 60, nbm: 80 }).rain, 40);   // (20 + (40+60+80)/3) / 2
  assert.equal(app.resolve({ rain: 20 }, { rain: 40 }, 3, { hrrr: 60, nbm: 80 }).rain, 30);   // (20 + 40) / 2
});

test("rip current: only the first (current-period) risk in each zone block counts", () => {
  const app = loadApp();
  const today = "FLZ050-051\nToday...\nRip Current Risk*...Low.\nTomorrow...\nRip Current Risk*...High.\n$$";
  assert.equal(app.ripFromSrfText(today), "Low");
  const two = today + "\nFLZ155\nRip Current Risk*...Moderate.\nRip Current Risk*...High.\n$$";
  assert.equal(app.ripFromSrfText(two), "Moderate");                    // highest across zones, current period only
  assert.equal(app.ripFromSrfText("FLZ162\nRip Current Risk*...Extreme.\n$$"), "High");
  assert.equal(app.ripFromSrfText("FLZ999\nRip Current Risk*...High.\n$$"), null);   // not a beach zone
  assert.equal(app.ripFromSrfText(""), null);
});


test("mergeHourly requires an explicit weight (no silent temp-weight default)", () => {
  const app = loadApp();
  assert.throws(() => app.mergeHourly({ 7: 40 }, { 7: 60 }), /weight required/);
  assert.throws(() => app.blend(40, 60), /weight required/);
});

test("sky hourly merge uses BLEND_NWS_SKY, not the temp weight", () => {
  const app = loadApp();
  // NWS sky 20% cloud, OM 80% cloud at hour 7
  const n = { 7: 20, 10: 30 };
  const o = { 7: 80, 10: 70 };
  const sky = app.mergeHourly(n, o, app.BLEND_NWS_SKY);
  const tempW = app.mergeHourly(n, o, app.BLEND_NWS_TEMP);
  // 0.85*20 + 0.15*80 = 17+12 = 29; temp weight 0.70 → 0.70*20+0.30*80 = 14+24 = 38
  assert.equal(sky[7], 29);
  assert.equal(tempW[7], 38);
  assert.notEqual(sky[7], tempW[7]);
  // long-lead sky weight is even heavier on NWS
  const skyLong = app.mergeHourly(n, o, app.BLEND_NWS_SKY_LONG);
  assert.equal(skyLong[7], Math.round(0.95 * 20 + 0.05 * 80)); // 19
});

test("mergeHourly normalizes string/number hour keys", () => {
  const app = loadApp();
  const n = { "7": 10, 8: 20 };   // mixed key types
  const o = { 7: 90, "8": 80 };
  const m = app.mergeHourly(n, o, 0.5);
  assert.equal(m[7], 50);
  assert.equal(m[8], 50);
});
