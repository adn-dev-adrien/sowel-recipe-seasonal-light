import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe, isDay, type RecipeContext } from "./index.js";

const HOUR = 3_600_000;
const PARAMS = {
  zone: "z", light: "tree", maxOn: "3h", stays: "stays", arrivalTime: "18:00",
  seasonStart: "2026-12-03", seasonEnd: "2027-01-03",
};

function house(opts: { on?: boolean; arrival?: string; occupied?: boolean } = {}) {
  const world = { on: opts.on ?? false, arrival: opts.arrival ?? "", occupied: opts.occupied ?? false, present: true as boolean | null, lag: 0, fail: false };
  const state = new Map<string, unknown>();
  const handlers = new Set<(e: Record<string, unknown>) => void>();
  const orders: unknown[] = [];
  const emit = () => handlers.forEach((h) => h({ equipmentId: "tree", alias: "state" }));
  const ctx = {
    eventBus: { onType: (_t: string, h: (e: Record<string, unknown>) => void) => { handlers.add(h); return () => handlers.delete(h); } },
    equipmentManager: {
      getByIdWithDetails: (id: string) => id === "tree"
        ? { name: "Sapin", type: "light_onoff", dataBindings: [{ alias: "state", category: "light_state", value: world.on }], orderBindings: [{ alias: "state", category: "light_toggle" }] }
        : id === "stays"
          ? { name: "Séjours", type: "sensor", dataBindings: [{ alias: "arrival", value: world.arrival }, { alias: "occupied", value: world.occupied }], orderBindings: [] }
          : id === "pir"
            ? { name: "Présence", type: "sensor", dataBindings: [{ alias: "occupancy", category: "motion", value: world.present }], orderBindings: [] }
            : null,
    },
    zoneManager: { getById: (id: string) => (id === "z" ? {} : null) },
    state: { get: (k: string) => state.get(k) ?? null, set: (k: string, v: unknown) => void state.set(k, v), delete: (k: string) => void state.delete(k) },
    log: () => {},
    helpers: { parseDuration: (v: unknown) => parseInt(String(v), 10) * (String(v).endsWith("m") ? 60_000 : HOUR), formatDuration: (ms: number) => `${ms / HOUR}h` },
    dispatchOrder: async (_id: string, _a: string, value: unknown) => {
      orders.push(value);
      if (world.fail) return { success: false, error: "offline" };
      const apply = () => { world.on = value === "ON"; emit(); };
      if (world.lag) setTimeout(apply, world.lag); else apply();
      return { success: true };
    },
  } as unknown as RecipeContext;
  const set = async (on: boolean) => { world.on = on; emit(); await vi.advanceTimersByTimeAsync(0); };
  const see = async (present: boolean | null) => { world.present = present; handlers.forEach((x) => x({ equipmentId: "pir", alias: "occupancy" })); await vi.advanceTimersByTimeAsync(0); };
  const start = (p: Record<string, unknown> = PARAMS) => createRecipe().createInstance(p, ctx);
  return { world, state, orders, ctx, set, see, start };
}

const go = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0)); });
afterEach(() => vi.useRealTimers());

describe("longest time on", () => {
  it("switches off after 3 h, whoever switched it on", async () => {
    const h = house(); h.start(); await h.set(true);
    await go(3 * HOUR - 1000); expect(h.orders).toEqual([]);
    await go(1000); expect(h.orders).toEqual(["OFF"]);
    await go(5 * HOUR); expect(h.orders).toEqual(["OFF"]);
  });
  it("a repeated ON does not push the deadline back", async () => {
    const h = house(); h.start(); await h.set(true);
    await go(2 * HOUR); await h.set(true); await go(HOUR);
    expect(h.orders).toEqual(["OFF"]);
  });
  it("off then on again starts a fresh window", async () => {
    const h = house(); h.start(); await h.set(true);
    await go(2 * HOUR); await h.set(false); await h.set(true);
    await go(2 * HOUR); expect(h.orders).toEqual([]);
    await go(HOUR); expect(h.orders).toEqual(["OFF"]);
  });
  it("counts from the start when it was already on", async () => {
    const h = house({ on: true }); h.start(); await go(3 * HOUR);
    expect(h.orders).toEqual(["OFF"]);
  });
  it("resumes the deadline across a restart, and cuts at once when it has passed", async () => {
    const h = house(); const a = h.start(); await h.set(true); await go(2 * HOUR); a.stop();
    h.start(); await go(HOUR); expect(h.orders).toEqual(["OFF"]);
    await h.set(true); const n = h.orders.length;
    const h2 = house({ on: true }); const b = h2.start(); await go(0); b.stop(); await go(4 * HOUR);
    h2.start(); await go(0); expect(h2.orders).toEqual(["OFF"]);
    expect(n).toBe(1);
  });
  it("retries every minute while the OFF fails", async () => {
    const h = house(); h.start(); await h.set(true); h.world.fail = true;
    await go(3 * HOUR + 2 * 60_000); expect(h.orders.length).toBeGreaterThanOrEqual(3);
    h.world.fail = false; await go(60_000); expect(h.world.on).toBe(false);
  });
});

describe("arrival evening", () => {
  it("goes on at 18:00 the day of an arrival, off at 21:00, once", async () => {
    const h = house({ arrival: "2026-12-10T16:00:00+01:00" }); h.start();
    await go(6 * HOUR - 1000); expect(h.orders).toEqual([]);
    await go(1000); expect(h.orders).toEqual(["ON"]);
    await go(3 * HOUR); expect(h.orders).toEqual(["ON", "OFF"]);
    await go(12 * HOUR); expect(h.orders).toEqual(["ON", "OFF"]);
  });
  it("a hand OFF at 18:05 is respected", async () => {
    const h = house({ arrival: "2026-12-10T16:00:00+01:00" }); h.start();
    await go(6 * HOUR + 5 * 60_000); await h.set(false); await go(2 * HOUR);
    expect(h.orders).toEqual(["ON"]);
  });
  it("nothing on another day, or with no stay", async () => {
    for (const arrival of ["2026-12-11T16:00:00+01:00", "2026-12-09T16:00:00+01:00", ""]) {
      const h = house({ arrival }); const i = h.start(); await go(8 * HOUR); i.stop();
      expect(h.orders).toEqual([]); vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    }
  });
  it("caught up within 30 min of a restart, not after", async () => {
    vi.setSystemTime(new Date(2026, 11, 10, 18, 20));
    const h = house({ arrival: "2026-12-10T16:00:00+01:00" }); h.start(); await go(0); expect(h.orders).toEqual(["ON"]);
    vi.setSystemTime(new Date(2026, 11, 10, 18, 40));
    const l = house({ arrival: "2026-12-10T16:00:00+01:00" }); l.start(); await go(HOUR); expect(l.orders).toEqual([]);
  });
  it("retries a failed ON", async () => {
    const h = house({ arrival: "2026-12-10T16:00:00+01:00" }); h.start(); h.world.fail = true;
    await go(6 * HOUR); h.world.fail = false; await go(60_000); expect(h.world.on).toBe(true);
  });
});

describe("every evening of the stay", () => {
  const EVERY = { ...PARAMS, everyEvening: true };
  const DAY = 24 * HOUR;
  it("goes on each evening while occupied, off 3 h later, and stops on departure day", async () => {
    const h = house({ arrival: "2026-12-09T16:00:00+01:00", occupied: true }); h.start(EVERY);
    await go(DAY); expect(h.orders).toEqual(["ON", "OFF"]);
    await go(DAY); expect(h.orders).toEqual(["ON", "OFF", "ON", "OFF"]);
    h.world.occupied = false; h.world.arrival = "2026-12-20T16:00:00+01:00";
    await go(DAY); expect(h.orders).toHaveLength(4);
  });
  it("still goes on the arrival evening when the guests are due after the hour", async () => {
    const h = house({ arrival: "2026-12-10T20:00:00+01:00" }); h.start(EVERY);
    await go(6 * HOUR); expect(h.orders).toEqual(["ON"]);
  });
  it("once an evening: an OFF in the catch-up window is respected", async () => {
    const h = house({ arrival: "2026-12-09T16:00:00+01:00", occupied: true }); h.start(EVERY);
    await go(6 * HOUR + 60_000); await h.set(false); await go(5 * HOUR);
    expect(h.orders).toEqual(["ON"]);
  });
  it("off by default: a later evening of a stay stays dark", async () => {
    const h = house({ arrival: "2026-12-09T16:00:00+01:00", occupied: true }); h.start();
    await go(8 * HOUR); expect(h.orders).toEqual([]);
  });
  it("is inert after the season, even when occupied", async () => {
    vi.setSystemTime(new Date(2027, 0, 4, 12));
    const h = house({ arrival: "2027-01-03T16:00:00+01:00", occupied: true }); h.start(EVERY);
    await go(8 * HOUR); expect(h.orders).toEqual([]);
  });
});

describe("presence", () => {
  const MIN = 60_000;
  const P = { ...PARAMS, presence: "pir", absence: "20m" };
  for (const lag of [0, 3000]) {
    it(`off after 20 min alone, on again with them, off at the first window's end (lag ${lag})`, async () => {
      const h = house(); h.world.lag = lag; h.start(P); await h.set(true);
      await go(30 * MIN); await h.see(false);
      await go(19 * MIN); expect(h.orders).toEqual([]);
      await go(MIN + lag); expect(h.orders).toEqual(["OFF"]);
      await go(40 * MIN); expect(h.orders).toEqual(["OFF"]);
      await h.see(true); await go(lag); expect(h.orders).toEqual(["OFF", "ON"]);
      await go(89 * MIN); expect(h.world.on).toBe(true);
      await go(2 * MIN); expect(h.world.on).toBe(false);
      await h.see(false); await h.see(true); await go(5 * HOUR);
      expect(h.world.on).toBe(false);
      expect(h.orders.filter((o) => o === "ON")).toHaveLength(1);
    });
  }
  it("pauses and comes back several times in one window", async () => {
    const h = house(); h.start(P); await h.set(true);
    for (let i = 0; i < 2; i++) { await h.see(false); await go(20 * MIN + 11_000); await h.see(true); await go(11_000); }
    expect(h.orders).toEqual(["OFF", "ON", "OFF", "ON"]);
  });
  it("a short absence changes nothing", async () => {
    const h = house(); h.start(P); await h.set(true);
    await h.see(false); await go(15 * MIN); await h.see(true); await h.see(false); await go(15 * MIN);
    expect(h.orders).toEqual([]);
  });
  it("switched off by hand, it is not relit by presence", async () => {
    const h = house(); h.start(P); await h.set(true); await h.set(false);
    await h.see(false); await h.see(true); await go(HOUR); expect(h.orders).toEqual([]);
    await h.set(true); await h.see(false); await go(21 * MIN); await h.see(true); await go(11_000); // paused, then back
    await h.set(false); await h.see(false); await h.see(true); await go(HOUR);
    expect(h.orders).toEqual(["OFF", "ON"]);
  });
  it("a return after the window does not relight", async () => {
    const h = house(); h.start(P); await h.set(true); await h.see(false);
    await go(3 * HOUR + MIN); await h.see(true); await go(HOUR); expect(h.orders).toEqual(["OFF"]);
  });
  it("survives a restart while paused", async () => {
    const h = house(); const a = h.start(P); await h.set(true); await h.see(false); await go(21 * MIN); a.stop();
    h.start(P); await go(10 * MIN); await h.see(true); expect(h.orders).toEqual(["OFF", "ON"]);
    await go(149 * MIN); expect(h.world.on).toBe(false);
  });
  it("evening with nobody home: on, paused, relit at the return", async () => {
    const h = house({ occupied: true }); h.world.present = false; h.start({ ...P, everyEvening: true });
    await go(6 * HOUR + 20 * MIN + 10_000); expect(h.orders).toEqual(["ON", "OFF"]);
    await go(HOUR); await h.see(true); expect(h.orders).toEqual(["ON", "OFF", "ON"]);
    await go(100 * MIN); expect(h.orders).toEqual(["ON", "OFF", "ON", "OFF"]);
  });
  it("retries a failed relight", async () => {
    const h = house(); h.start(P); await h.set(true); await h.see(false); await go(20 * MIN);
    await go(MIN); h.world.fail = true; await h.see(true); h.world.fail = false; await go(MIN); expect(h.world.on).toBe(true);
  });
  it("an OFF by hand seconds after a relight is kept", async () => {
    const h = house(); h.start(P); await h.set(true); await h.see(false); await go(21 * MIN); await h.see(true);
    await go(4000); await h.set(false); await go(HOUR); expect(h.orders).toEqual(["OFF", "ON"]);
  });
  it("a relight in flight at the deadline does not open a new window", async () => {
    const h = house(); h.world.lag = 3000; h.start(P); await h.set(true); await h.see(false);
    await go(3 * HOUR - 1000); await h.see(true); await go(MIN); expect(h.world.on).toBe(false);
    await go(4 * HOUR); expect(h.orders).toEqual(["OFF", "ON", "OFF"]);
  });
  it("a relight in flight at season end is still switched off", async () => {
    vi.setSystemTime(new Date(2027, 0, 3, 23, 0));
    const h = house(); h.world.lag = 3000; h.start(P); await h.set(true); await h.see(false);
    await go(HOUR - 1000); await h.see(true); await go(5 * MIN); expect(h.world.on).toBe(false);
  });
  it("stale reports after a relight do not extend the window", async () => {
    const h = house(); h.start(P); await h.set(true); await h.see(false); await go(21 * MIN); await h.see(true);
    await go(2000); await h.set(false); await h.set(true);
    await go(160 * MIN); expect(h.world.on).toBe(false);
  });
  it("18:00 during an unreported pause OFF still lights the evening", async () => {
    const h = house({ occupied: true }); h.world.lag = 3000; h.start({ ...P, everyEvening: true });
    await go(6 * HOUR - 20 * MIN - 1000); await h.set(true); await h.see(false);
    await go(22 * MIN); expect(h.world.on).toBe(true);
  });
  it("an OFF reported failed but executed still counts as a pause", async () => {
    const h = house(); h.start(P); await h.set(true); await h.see(false); h.world.fail = true;
    await go(20 * MIN); h.world.fail = false; await h.set(false); await go(MIN);
    await h.see(true); expect(h.world.on).toBe(true);
  });
  it("a plug that never answers gets one order a minute at most", async () => {
    const h = house(); h.start(P); await h.set(true); h.world.lag = 99 * HOUR;
    await go(3 * HOUR + 10 * MIN); expect(h.orders.length).toBeGreaterThan(4); expect(h.orders.length).toBeLessThan(12);
  });
  it("a sensor that never reported switches nothing off", async () => {
    const h = house(); h.world.present = null; h.start(P); await h.set(true); await go(2 * HOUR); expect(h.orders).toEqual([]);
  });
});

describe("season", () => {
  it("still acts on the last evening, then switches off once and is inert", async () => {
    vi.setSystemTime(new Date(2027, 0, 3, 17, 59));
    const h = house({ arrival: "2027-01-03T16:00:00+01:00" }); h.start();
    await go(60_000); expect(h.orders).toEqual(["ON"]);
    await go(3 * HOUR); await go(2 * HOUR); await h.set(true); // 23:00, on again
    await go(2 * HOUR); expect(h.orders).toEqual(["ON", "OFF", "OFF"]);
    await h.set(true); await go(10 * HOUR); expect(h.orders).toHaveLength(3);
  });
  it("does nothing before the first day", async () => {
    vi.setSystemTime(new Date(2026, 11, 2, 12)); const h = house({ on: true }); h.start(); await go(5 * HOUR);
    expect(h.orders).toEqual([]);
  });
});

describe("validate", () => {
  const bad = (p: Record<string, unknown>) => () => createRecipe().validate({ ...PARAMS, ...p }, house().ctx);
  it("accepts the house's settings", () => expect(bad({})).not.toThrow());
  it("refuses a bad date, a reversed season, an unknown light, a bad hour", () => {
    expect(isDay("2026-02-30")).toBe(false);
    expect(bad({ seasonEnd: "03/01/2027" })).toThrow();
    expect(bad({ seasonEnd: "2026-01-03" })).toThrow();
    expect(bad({ light: "x" })).toThrow();
    expect(bad({ arrivalTime: "25:00" })).toThrow();
    expect(bad({ stays: "tree" })).toThrow();
    expect(bad({ presence: "stays" })).toThrow();
    expect(bad({ presence: "pir", absence: "0m" })).toThrow();
  });
});
