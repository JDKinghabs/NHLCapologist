import test from "node:test";
import assert from "node:assert/strict";
import { applyMoves, buriedCapHit, matchPlayer, nameKey } from "../scripts/refresh-open.mjs";
import { rebuildPlayersAndContracts } from "../scripts/refresh-data.js";

const S = ["2026-27", "2027-28", "2028-29"];
const PEOPLE = {
  SR_1: ["Star Center", "C"], SR_2: ["Call Up", "LW"], SR_3: ["Sent Down", "D"],
  SR_4: ["Traded Winger", "RW"], SR_5: ["Hurt Goalie", "G"],
};
function fixture() {
  const sheet = (items) => ({ status: "complete", items, adjustments: [], notes: ["Spotrac total allocations=$1; cap space=$1."] });
  const item = (playerId, category, capHit, aav) => ({ kind: "player", playerId, category, capHit, ...(aav ? { aav } : {}) });
  const data = {
    meta: { seasons: S, defaultSeason: S[0], baseline: { source: "Spotrac", date: "2026-11-05" } },
    teams: [{ abbr: "AAA" }, { abbr: "BBB" }],
    players: Object.entries(PEOPLE).map(([id, [name, pos]]) => ({ id, name, pos })),
    contracts: [],
    capSheets: {
      [S[0]]: {
        AAA: sheet([item("SR_1", "active", 9e6), item("SR_2", "minors", 0, 9e5), item("SR_3", "active", 3e6), item("SR_4", "active", 4e6), item("SR_5", "active", 2e6)]),
        BBB: sheet([]),
      },
      [S[1]]: { AAA: sheet([item("SR_4", "active", 4e6)]), BBB: sheet([]) },
      [S[2]]: { AAA: sheet([]), BBB: sheet([]) },
    },
  };
  rebuildPlayersAndContracts(data, new Map(), new Map([["AAA|SR_4", [{ season: S[2], status: "UFA" }]]]));
  return data;
}
const entry = (nhlId, name, pos) => ({ nhlId, name, pos, age: 25 });
const rosters = () => ({
  AAA: [entry(1, "Star Center", "C"), entry(2, "Call Up", "LW")],
  BBB: [entry(4, "Traded Winger", "RW")],
});
const find = (data, season, team, id) => data.capSheets[season][team].items.find((i) => i.playerId === id);
const run = (data, extra = {}) => applyMoves(data, { rosters: rosters(), signings: [], injured: new Map([["hurtgoalie", "Injured Reserve"]]), ...extra });

test("rosters drive call-ups, send-downs, injuries and trades", () => {
  const data = fixture();
  run(data);
  assert.deepEqual([find(data, S[0], "AAA", "SR_2").category, find(data, S[0], "AAA", "SR_2").capHit], ["active", 9e5]);
  assert.deepEqual([find(data, S[0], "AAA", "SR_3").category, find(data, S[0], "AAA", "SR_3").capHit], ["minors", 3e6 - 1_225_000]);
  assert.equal(find(data, S[0], "AAA", "SR_5").category, "active"); // hurt, not sent down
  assert.equal(find(data, S[0], "AAA", "SR_4"), undefined);
  assert.equal(find(data, S[1], "BBB", "SR_4").capHit, 4e6);
  const contract = data.contracts.find((c) => c.playerId === "SR_4");
  assert.deepEqual([contract.team, contract.years, contract.expiryStatus], ["BBB", 2, "UFA"]);
  assert.doesNotMatch(data.capSheets[S[0]].AAA.notes.join(), /total allocations/);
});

test("running twice changes nothing", () => {
  const data = fixture();
  const signings = [{ contract_key: "x", player_id: 1, player_name: "Star Center", team: "AAA", signed_at: "2026-12-20", contract_type: "extension", term_years: 2, cap_hit_usd: 1e7, start_season: "2027-28" }];
  run(data, { signings });
  assert.equal(find(data, S[1], "AAA", "SR_1").capHit, 1e7);
  const before = JSON.stringify(data);
  assert.equal(run(data, { signings }).changed, 0);
  assert.equal(JSON.stringify(data), before);
});

test("a repeat report of an existing deal or a model-filled row is not an extension", () => {
  const data = fixture();
  const row = { player_id: 1, player_name: "Star Center", team: "AAA", signed_at: "2026-12-18", contract_type: "standard", start_season: "2026-27" };
  run(data, { signings: [
    { ...row, contract_key: "a", term_years: 1, aav_usd: 9e6 },
    { ...row, contract_key: "b", term_years: 2, aav_usd: 12e6, flags: "llm_filled" },
  ] });
  assert.equal(find(data, S[1], "AAA", "SR_1"), undefined);
});

test("new players are added; one with no published value is listed, not guessed", () => {
  const data = fixture();
  const all = rosters();
  all.BBB.push(entry(6, "New Signing", "D"), entry(7, "Mystery Deal", "C"));
  const base = { team: "BBB", signed_at: "2026-12-01", contract_type: "standard", term_years: 1, start_season: "2026-27" };
  run(data, { rosters: all, signings: [
    { ...base, contract_key: "n", player_id: 6, player_name: "New Signing", aav_usd: 1e6 },
    { ...base, contract_key: "m", player_id: 7, player_name: "Mystery Deal" },
  ] });
  assert.equal(find(data, S[0], "BBB", "NHL_6").capHit, 1e6);
  assert.deepEqual(data.meta.unpriced, [{ name: "Mystery Deal", team: "BBB" }]);
});

test("reported retained salary is charged to the old team once", () => {
  const data = fixture();
  const retained = [{ kind: "retained", team: "AAA", counterparty: "BBB", player_id: 4, player_name: "Traded Winger", season: S[0], cap_hit_usd: 1e6, event_date: "2026-12-05" }];
  run(data, { retained });
  run(data, { retained });
  assert.equal(find(data, S[0], "BBB", "SR_4").capHit, 3e6);
  assert.equal(data.capSheets[S[0]].AAA.adjustments.length, 1);
});

test("names match across accents and short forms, but not across positions", () => {
  const players = [{ id: "a", name: "Mitch Marner", pos: "RW" }, { id: "b", name: "Elias Pettersson", pos: "C" }, { id: "c", name: "Elias Pettersson", pos: "D" }];
  const teamOf = new Map([["a", "VGK"], ["b", "VAN"], ["c", "VAN"]]);
  assert.equal(matchPlayer({ name: "Mitchell Marner", pos: "RW" }, "VGK", players, teamOf), "a");
  assert.equal(matchPlayer({ name: "Elias Pettersson", pos: "D" }, "VAN", players, teamOf), "c");
  assert.equal(nameKey("Rémi Poirier"), "remipoirier");
  assert.equal(buriedCapHit(1e6, "2026-27"), 0);
});

test("a $0 Spotrac row is dropped instead of failing validation", () => {
  const data = fixture();
  data.capSheets[S[0]].BBB.items.push({ kind: "player", playerId: "SR_9", category: "minors", capHit: 0 });
  rebuildPlayersAndContracts(data, new Map([["SR_9", { name: "Zero Row", pos: "C" }]]), new Map());
  assert.equal(find(data, S[0], "BBB", "SR_9"), undefined);
  assert.ok(data.contracts.every((c) => c.aav > 0));
});
