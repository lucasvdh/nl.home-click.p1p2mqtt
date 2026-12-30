import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

// Static checks for Homey wiring that can't run without the SDK. Generic: copy unchanged.

const ROOT = join(__dirname, "..", "..");
const DRIVERS = join(ROOT, "drivers");

function drivers(): string[] {
  if (!existsSync(DRIVERS)) return [];
  return readdirSync(DRIVERS).filter((d) => existsSync(join(DRIVERS, d, "driver.compose.json")));
}

function methodBody(source: string, name: string): string | undefined {
  const start = source.search(new RegExp(`async ${name}\\(`));
  if (start === -1) return undefined;
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  return undefined;
}

interface PairView {
  id: string;
  navigation?: { next?: string };
}

function pairViewIds(driver: string): Set<string> {
  const compose = JSON.parse(readFileSync(join(DRIVERS, driver, "driver.compose.json"), "utf8")) as {
    pair?: PairView[];
    repair?: PairView[];
  };
  return new Set([...(compose.pair ?? []), ...(compose.repair ?? [])].map((v) => v.id));
}

function shownViews(driver: string): string[] {
  const dir = join(DRIVERS, driver);
  const files = ["driver.ts", ...["pair", "repair"].flatMap((sub) =>
    existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).map((f) => join(sub, f)) : [])];
  return files.filter((file) => existsSync(join(dir, file))).flatMap((file) =>
    [...readFileSync(join(dir, file), "utf8").matchAll(/showView\(\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]));
}

describe("Homey wiring", () => {
  for (const driver of drivers()) {
    it(`${driver}: every view passed to showView exists in driver.compose.json`, () => {
      const ids = pairViewIds(driver);
      for (const view of shownViews(driver)) assert.ok(ids.has(view), `showView("${view}") has no pair view`);
    });

    it(`${driver}: a view with Homey's next button has no next button of its own`, () => {
      const compose = JSON.parse(readFileSync(join(DRIVERS, driver, "driver.compose.json"), "utf8")) as { pair?: PairView[] };
      for (const { id, navigation } of compose.pair ?? []) {
        const file = join(DRIVERS, driver, "pair", `${id}.html`);
        if (!navigation?.next || !existsSync(file)) continue;
        assert.ok(!readFileSync(file, "utf8").includes(`showView("${navigation.next}")`), `${id} shows two next buttons`);
      }
    });

    it(`${driver}: onUninit and onDeleted share one teardown`, () => {
      const file = join(DRIVERS, driver, "device.ts");
      if (!existsSync(file)) return;
      const source = readFileSync(file, "utf8");
      const onUninit = methodBody(source, "onUninit");
      if (onUninit === undefined) return;

      const onDeleted = methodBody(source, "onDeleted");
      assert.ok(onDeleted !== undefined, "a device that cleans up in onUninit must clean up in onDeleted too");
      assert.match(onUninit, /this\.teardown\(\)/);
      assert.match(onDeleted, /this\.teardown\(\)/);
    });
  }
});
