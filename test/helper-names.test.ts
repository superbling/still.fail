// The Mac station's Helper is built once for each product, under the name the station looks for and its words say.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PRODUCTS, STILLFAIL } from "../client/i18n/brand.ts";
import { HELPER_APPS } from "../scripts/native.ts";

test("a Helper for each product, by its name", () => {
  assert.deepEqual(HELPER_APPS, [STILLFAIL, ...PRODUCTS.map((p) => p.product)].map((p) => `${p.name} Helper.app`));
});

test("the Helper's Info.plist says still.fail only as the product's name, never in its identifier", () => {
  const plist = readFileSync(join(import.meta.dirname, "../station/native/helper/Info.plist"), "utf8");
  const other = plist.replaceAll("still.fail", "monoid");
  assert.match(other, /<string>fail\.still\.helper<\/string>/);
  assert.match(other, /<key>CFBundleName<\/key>\s*<string>monoid Helper<\/string>/);
  assert.match(other, /<key>CFBundleDisplayName<\/key>\s*<string>monoid Helper<\/string>/);
});

test("the Helper's guide has the same words whoever has it put up: the station, or the app for QCC", () => {
  // Each line of a table: a key of the guide and the word of the catalog said for it.
  const said = (path: string) => {
    const source = readFileSync(join(import.meta.dirname, "..", path), "utf8");
    const pairs = [...source.matchAll(/"(permission_flow\.[\w.]+)"[^"\n]*(?:"station\.helper\.window\.|w\("|translated\("|prefix \+ ")(\w+)"/g)];
    return Object.fromEntries(pairs.map((pair) => [pair[1], pair[2]]));
  };
  const station = said("pion/station-host/host_connects/src/helper_grants.pion");
  // (what macOS 27.3 has a person do is among them)
  assert.equal(station["permission_flow.picker.accessibility.missing"], "pickControlMissing");
  assert.deepEqual(said("pion/app/packages/settings/src/skydive_guide.pion"), station);
});
