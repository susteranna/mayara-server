// When a plotter shows an AIS vessel, calls her lost and takes her away.
//
// Run: node --test dev/plotter-ais.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { acquired, interval, report, silence } from "../web/gui/plotter-ais.js";

const KNOT = 1852 / 3600;
const ship = (knots, kind = "A") => ({ sog: knots * KNOT, details: kind ? { "sensors.ais.class": kind } : undefined });

test("she has a symbol from her second report on", () => {
  const boat = ship(5);
  assert.equal(Boolean(acquired(boat)), false);
  report(boat, 1000, "a");
  assert.equal(acquired(boat), false);
  report(boat, 11_000, "b");
  assert.equal(acquired(boat), true);
});

test("the same report sent again is no second one", () => {
  const boat = ship(5);
  report(boat, 1000, "a");
  report(boat, 9000, "a");
  assert.equal(acquired(boat), false);
  assert.equal(boat.seen, 1000);
});

test("two sentences of one moment are one report", () => {
  const boat = ship(5);
  report(boat, 1000, "a");
  report(boat, 1100, "b");
  assert.equal(acquired(boat), false);
});

test("reports without a time of their own count by when they come", () => {
  const boat = ship(5);
  report(boat, 1000);
  report(boat, 11_000);
  assert.equal(acquired(boat), true);
});

test("a target the radar follows needs no second report", () => {
  assert.equal(acquired({ target: true }), true);
});

test("lost after five reports that did not come", () => {
  const boat = { ...ship(8), seen: 0 };
  assert.equal(silence(boat, 50_000), 0);
  assert.ok(silence(boat, 49_000) < 0);
  assert.equal(silence(boat, 60_000), 10);
});

test("a fast ferry is not lost before half a minute", () => {
  const boat = { ...ship(25), seen: 0 };
  assert.equal(silence(boat, 30_000), 0);
});

test("a ship at anchor, or one whose class is not known, is given longer", () => {
  assert.equal(interval(ship(0)), 180);
  assert.equal(interval(ship(8, "B")), 30);
  assert.equal(interval(ship(8, null)), 30);
  assert.equal(interval({ sog: null }), 180);
});
