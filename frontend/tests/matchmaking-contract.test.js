const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const source = fs.readFileSync(
  path.join(__dirname, "../js/screens/challenges.js"),
  "utf8",
);
function screen() {
  const handlers = new Map(),
    matches = [];
  const context = {
    STATE: { profile: { bowType: "Recurve", preferredDist: "70m" } },
    EventBus: { on: (event, fn) => handlers.set(event, fn) },
    EVENT_TYPES: new Proxy({}, { get: (_, key) => key }),
    document: { getElementById: () => null, querySelector: () => null },
    getQuickMatchSettings: () => ({ scoring: "sets", arrowCount: 3 }),
    getBotMatchSettings: () => ({ scoring: "total", arrowCount: 15 }),
    startMatch: (data) => matches.push(data),
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  vm.runInContext("_matchmakingPending = true", context);
  return { handlers, matches };
}
test("human quick match uses authoritative server distance, scoring, and arrow count", () => {
  const { handlers, matches } = screen();
  handlers.get("WS_MM_MATCHED")({
    match_id: "persisted",
    opponent: { name: "Archer" },
    scoring: "total",
    arrow_count: 18,
    distance: "30m",
    is_bot: false,
  });
  assert.equal(matches[0].scoring, "total");
  assert.equal(matches[0].arrowCount, 18);
  assert.equal(matches[0].distance, "30m");
  assert.equal(matches[0].isBot, false);
});
test("set quick match uses three input slots while backend arrow count is null", () => {
  const { handlers, matches } = screen();
  handlers.get("WS_MM_MATCHED")({
    match_id: "sets",
    opponent: {},
    scoring: "sets",
    arrow_count: null,
    distance: "30m",
    is_bot: false,
  });
  assert.equal(matches[0].arrowCount, 3);
  assert.equal(matches[0].scoring, "sets");
});
test("bot fallback retains local settings and late duplicate matches are ignored", () => {
  const { handlers, matches } = screen();
  const event = { match_id: "bot", opponent: {}, is_bot: true };
  handlers.get("WS_MM_MATCHED")(event);
  handlers.get("WS_MM_MATCHED")(event);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].arrowCount, 15);
  assert.equal(matches[0].isBot, true);
});
