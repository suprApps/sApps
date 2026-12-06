// EatOut reservations, Hub side: the owner routes and the guest door.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { createErpDb, runMigrations } from "@sapps/erp-domain/db";
import { createHub, transitionHubStatus } from "@sapps/hub-tenancy";
import type { Vertical } from "@sapps/shared-schemas";
import { reservationRoute } from "../src/uiReservationRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";
import { startHub, startPublicServer, type Hub, type PublicServer } from "../src/index.js";

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
// Friday 2026-12-11, 10:00 in Johannesburg.
const NOW = new Date("2026-12-11T08:00:00.000Z");
const SETTINGS = {
  timeZone: "Africa/Johannesburg", slotMinutes: 60, seatsPerSlot: 10, maxParty: 6, daysAhead: 30, minNoticeMinutes: 120,
  hours: [{ weekday: 6, opens: "18:00", closes: "21:00" }],
};
const guest = { date: "2026-12-12", time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "0825550101" };

const code = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof RouteError) return e.code;
    throw e;
  }
};

describe("reservationRoute (owner)", () => {
  function setup(opts: { vertical?: Vertical; writable?: boolean } = {}) {
    const db = createErpDb(":memory:");
    runMigrations(db);
    const call = (method: string, path: string, body?: unknown) =>
      reservationRoute({ erpDb: db, vertical: opts.vertical ?? "Eatery", writable: () => opts.writable ?? true, reservationHubId: HUB, now: () => NOW }, method, new URL(path, "http://x"), body);
    return { db, call };
  }

  it("settings: off until set, then saved; bad settings are 400", () => {
    const { call } = setup();
    expect(call("GET", "/api/reservations/settings")).toEqual({ settings: null });
    expect(call("PUT", "/api/reservations/settings", SETTINGS)).toEqual({ settings: SETTINGS });
    expect(call("GET", "/api/reservations/settings")).toEqual({ settings: SETTINGS });
    expect(code(() => call("PUT", "/api/reservations/settings", { ...SETTINGS, maxParty: 99 }))).toBe("BAD_REQUEST");
  });

  it("lists, accepts and declines once; a read-only Hub cannot write", async () => {
    const { db, call } = setup();
    call("PUT", "/api/reservations/settings", SETTINGS);
    const { placeReservation } = await import("@sapps/erp-domain");
    placeReservation(db, HUB, guest, { now: NOW });
    placeReservation(db, HUB, { ...guest, time: "18:00", guestName: "Sipho" }, { now: NOW });
    const list = (call("GET", "/api/reservations?date=2026-12-12") as { reservations: Array<{ reservationId: string; guestName: string; state: string }> }).reservations;
    expect(list.map((r) => r.guestName)).toEqual(["Sipho", "Ayanda"]);
    expect(call("POST", `/api/reservations/${list[0]!.reservationId}/accept`)).toMatchObject({ reservation: { state: "accepted" } });
    expect(call("POST", `/api/reservations/${list[1]!.reservationId}/decline`, { reason: "Full tonight" })).toMatchObject({ reservation: { state: "declined", declineReason: "Full tonight" } });
    expect(code(() => call("POST", `/api/reservations/${list[0]!.reservationId}/decline`, {}))).toBe("ALREADY_DECIDED");
    expect(code(() => setup({ writable: false }).call("PUT", "/api/reservations/settings", SETTINGS))).toBe("HUB_READ_ONLY");
  });

  it("refuses other verticals, bad queries and methods, and unknown ids", () => {
    const { call } = setup();
    expect(code(() => setup({ vertical: "Farm" }).call("GET", "/api/reservations"))).toBe("MODULE_NOT_ENABLED");
    expect(code(() => call("GET", "/api/reservations?evil=1"))).toBe("BAD_QUERY");
    expect(code(() => call("GET", "/api/reservations?date=tomorrow"))).toBe("BAD_REQUEST");
    expect(code(() => call("DELETE", "/api/reservations/settings"))).toBe("METHOD_NOT_ALLOWED");
    expect(code(() => call("POST", "/api/reservations/7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f/accept"))).toBe("NOT_FOUND");
    expect(code(() => call("GET", "/api/reservations/other"))).toBe("NOT_FOUND");
    expect(call("GET", "/api/menu")).toBeNull();
  });
});

describe("the guest door: reservations", () => {
  const cleanup: string[] = [];
  const hubs: Hub[] = [];
  const servers: PublicServer[] = [];
  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
    while (hubs.length) await hubs.pop()!.stop();
    while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
  });

  async function door(vertical: Vertical = "Eatery") {
    const d = mkdtempSync(join(tmpdir(), "sapps-res-"));
    cleanup.push(d);
    const hub = await startHub({ hubId: "cafe", vertical, dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, transport: async () => {} });
    hubs.push(hub);
    createHub(hub.tenancyDb, { name: "Cafe Rosa", vertical }, { issueDid: () => ({ did: hub.did }), newId: () => HUB });
    transitionHubStatus(hub.tenancyDb, HUB, "active");
    const { saveReservationSettings } = await import("@sapps/erp-domain");
    saveReservationSettings(hub.erpDb, HUB, SETTINGS, NOW);
    const pub = await startPublicServer(hub, { hubId: HUB, host: "127.0.0.1", port: 0, now: () => NOW.getTime() });
    servers.push(pub);
    return pub;
  }
  const ask = (pub: PublicServer, method: string, path: string, body?: unknown) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((ok, fail) => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest({ host: "127.0.0.1", port: pub.port, path, method, headers: text ? { "content-type": "application/json" } : {} }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => ok({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : {} }));
      });
      req.on("error", fail);
      req.end(text);
    });
  const base = `/public/v1/hubs/${HUB}/reservations`;

  it("availability, a request, the full slot refused, and the guest's status", async () => {
    const pub = await door();
    const a = await ask(pub, "GET", `${base}/availability?date=2026-12-12&partySize=4`);
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ availability: { open: true, slots: [{ time: "18:00", seatsLeft: 10 }, { time: "19:00" }, { time: "20:00" }] } });

    const r = await ask(pub, "POST", base, { ...guest, partySize: 6 });
    expect(r.status).toBe(201);
    const receipt = r.json.reservation as { reference: string; statusToken: string };
    expect(receipt.reference).toMatch(/^RS-/);
    await ask(pub, "POST", base, guest);
    const full = await ask(pub, "POST", base, { ...guest, partySize: 1 });
    expect(full).toEqual({ status: 422, json: { code: "RESERVATION_REFUSED", reason: "that time is full" } });

    const s = await ask(pub, "GET", `${base}/status/${receipt.statusToken}`);
    expect(s.json).toMatchObject({ status: { reference: receipt.reference, state: "waiting", date: "2026-12-12", time: "19:00", partySize: 6 } });
    expect(JSON.stringify(s.json)).not.toMatch(/Ayanda|0825550101/); // the guest's own status shows no contact details
  });

  it("bad queries are 400; an unknown token, another Hub id and a non-Eatery are 404", async () => {
    const pub = await door();
    for (const q of ["", "?date=2026-12-12", "?date=2026-12-12&partySize=x", "?date=x&partySize=2", "?date=2026-12-12&partySize=2&evil=1"]) {
      expect((await ask(pub, "GET", `${base}/availability${q}`)).status).toBe(400);
    }
    expect((await ask(pub, "GET", `${base}/status/${"x".repeat(32)}`)).status).toBe(404);
    expect((await ask(pub, "POST", "/public/v1/hubs/00000000-0000-4000-8000-000000000000/reservations", guest)).status).toBe(404);
    const farm = await door("Farm");
    expect((await ask(farm, "GET", `${base}/availability?date=2026-12-12&partySize=2`)).status).toBe(404);
    expect((await ask(farm, "POST", base, guest)).status).toBe(404);
  });
});
