// Keep data/nhl-cap-data.json current from open sources.
//
// Spotrac has refused this project's requests since 2026-11-18, so the cap
// sheets are carried forward from the last full import (meta.baseline) with:
//   - NHL rosters (api-web.nhle.com): trades, waiver claims, call-ups, send-downs
//   - nhl-contracts (github.com/ehlersio/nhl-contracts, CC0): signings, LTIR
//   - ESPN's injury list: who is hurt rather than sent down
//
// Salary retained in a trade is applied when nhl-contracts reports it. What
// these sources can't show: unreported retention, new buyouts, and moves
// between two teams' minor-league rosters. A player whose contract value
// nobody has published is listed in meta.unpriced instead of being guessed.
// Payrolls are therefore estimates, and the site says so.
//
// Each run starts from the committed file and only applies differences, so
// running it twice changes nothing.
//
// Usage: node scripts/refresh-open.mjs   (REFRESH_DRY_RUN=true to only log)
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { rebuildPlayersAndContracts } from "./refresh-data.js";
import { currentSeason, rollSeasonWindow, seasonAt } from "./season-window.mjs";

const DATA_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "nhl-cap-data.json");
const MANUAL_PATH = path.resolve(path.dirname(DATA_PATH), "manual-signings.json");
const MOVES_PATH = path.resolve(path.dirname(DATA_PATH), "manual-moves.json");
const NHL = "https://api-web.nhle.com/v1";
const OPEN_DATA = "https://github.com/ehlersio/nhl-contracts/releases/download/contracts";
const ESPN_INJURIES = "https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries";
const DRY_RUN = process.env.REFRESH_DRY_RUN === "true";

// Cap relief for a player in the minors: the league minimum plus $375,000.
// Seasons without a known minimum use the latest one before them.
const MINIMUM_SALARY = { "2026-27": 850_000, "2027-28": 900_000, "2028-29": 950_000, "2029-30": 1_000_000 };
export function buriedCapHit(aav, season) {
  const known = Object.keys(MINIMUM_SALARY).filter((s) => s <= season).sort().pop() || "2026-27";
  return Math.max(0, aav - MINIMUM_SALARY[known] - 375_000);
}

export const nameKey = (name) =>
  String(name || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
export const posGroup = (pos) => (pos === "D" || pos === "G" ? pos : "F");
const POSITIONS = { L: "LW", R: "RW", C: "C", D: "D", G: "G" };
const fullHit = (item) => item.aav ?? item.capHit;

const surnames = (name) => String(name || "").trim().split(/\s+/).slice(1).join(" ").split(/[\s-]+/).map(nameKey).filter((part) => part.length > 2);
const sharesSurname = (a, b) => surnames(a).some((part) => surnames(b).includes(part));

// Pairs NHL roster entries with the site's players: the NHL id once known,
// then the same name and position group, then name variants (Yegor/Egor,
// Anthony/Tony, Viel/Truchon-Viel): the only two people left on one team with
// a surname and position group in common. Returns Map nhlId -> playerId.
export function matchRosters(rosters, players, teamOf) {
  const pairs = new Map();
  const used = new Set();
  const pair = (entry, player) => {
    pairs.set(entry.nhlId, player.id);
    used.add(player.id);
  };
  const entries = Object.entries(rosters).flatMap(([team, roster]) => roster.map((entry) => ({ ...entry, team })));
  const byNhlId = new Map(players.filter((p) => p.nhlId).map((p) => [p.nhlId, p]));
  entries.forEach((e) => byNhlId.has(e.nhlId) && pair(e, byNhlId.get(e.nhlId)));

  const left = () => entries.filter((e) => !pairs.has(e.nhlId));
  const free = (e) => players.filter((p) => !used.has(p.id) && !p.nhlId && posGroup(p.pos) === posGroup(e.pos));
  left().forEach((e) => {
    const same = free(e).filter((p) => nameKey(p.name) === nameKey(e.name));
    const match = same.length === 1 ? same[0] : same.find((p) => teamOf.get(p.id) === e.team);
    if (match) pair(e, match);
  });
  left().forEach((e, _, rest) => {
    const near = free(e).filter((p) => teamOf.get(p.id) === e.team && sharesSurname(p.name, e.name));
    const rivals = rest.filter((o) => o.team === e.team && posGroup(o.pos) === posGroup(e.pos) && sharesSurname(o.name, e.name));
    if (near.length === 1 && rivals.length === 1) pair(e, near[0]);
  });
  return pairs;
}

// Rows with a published value; the cap hit wins over the average annual value.
export const signingValue = (row) => row.cap_hit_usd || row.aav_usd || null;
const expiryOf = (row) => (String(row.expiry_status || "").match(/^(UFA|RFA)/) || [])[1] || null;

// rosters: { TEAM: [{ nhlId, name, pos, age }] }
// signings: nhl-contracts "contracts" rows; ltir: its "ltir" rows
// retained: its "dead_cap" rows
// lastPlayed: Map playerId -> date of his last NHL game (players on LTIR)
// injured: Map nameKey -> ESPN status; whereabouts: Map playerId -> team (players on no roster)
export function applyMoves(data, { rosters, signings, ltir = [], retained = [], injured = null, whereabouts = new Map(), lastPlayed = new Map(), manualMoves = [] }) {
  const log = [];
  const changed = new Set(); // "season|team" sheets that no longer equal Spotrac's
  const [season, ...future] = data.meta.seasons;
  const sheets = (s) => data.capSheets[s];
  const touch = (s, team) => changed.add(`${s}|${team}`);
  const teams = new Set(data.teams.map((t) => t.abbr));

  const players = new Map(data.players.map((p) => [p.id, p]));
  const info = new Map();
  const teamOf = new Map();
  [...data.meta.seasons].reverse().forEach((s) =>
    Object.entries(sheets(s) || {}).forEach(([team, sheet]) => sheet.items.forEach((i) => teamOf.set(i.playerId, team)))
  );
  const expiries = new Map();
  const addExpiry = (team, id, end, status) => {
    const key = `${team}|${id}`;
    expiries.set(key, [...(expiries.get(key) || []).filter((e) => e.season !== end), { season: end, status }]);
  };
  data.contracts.forEach((c) => {
    if (c.expiryStatus) addExpiry(c.team, c.playerId, seasonAt(c.startSeason, c.years), c.expiryStatus);
  });

  const find = (s, team, id) => sheets(s)?.[team]?.items.find((i) => i.playerId === id);
  // Salary other teams retain, from their cap sheets' charges.
  const retainedElsewhere = (s, team, id) =>
    Object.entries(sheets(s)).reduce((sum, [other, sheet]) => {
      if (other === team) return sum;
      const own = sheet.adjustments.filter((a) => a.category === "retainedSalary" && nameKey(a.label) === nameKey(players.get(id)?.name));
      return sum + own.reduce((total, a) => total + a.amount, 0);
    }, 0);
  const setCategory = (s, team, item, category) => {
    const aav = fullHit(item);
    const net = Math.max(0, aav - retainedElsewhere(s, team, item.playerId));
    const wasMinors = item.category === "minors";
    item.category = category;
    touch(s, team);
    // Active, IR and LTIR count the same; keep the hit (it may be part-season).
    if (!wasMinors && category !== "minors") return;
    item.capHit = category === "minors" ? (s === season ? buriedCapHit(net, s) : 0) : net;
    if (item.capHit === aav) delete item.aav;
    else item.aav = aav;
    if (category === "minors") item.notes = item.capHit > 0 ? ["Buried"] : [];
    else delete item.notes;
  };
  const place = (team, id, category) =>
    data.meta.seasons.forEach((s) => {
      const item = find(s, team, id);
      if (item) setCategory(s, team, item, s === season || category === "minors" ? category : "active");
    });
  const move = (id, from, to) => {
    data.meta.seasons.forEach((s) => {
      const item = find(s, from, id);
      if (!item || !sheets(s)[to]) return;
      sheets(s)[from].items = sheets(s)[from].items.filter((i) => i !== item);
      sheets(s)[to].items.push(item);
      touch(s, from);
      touch(s, to);
    });
    (expiries.get(`${from}|${id}`) || []).forEach((e) => addExpiry(to, id, e.season, e.status));
    teamOf.set(id, to);
    log.push(`TEAM ${players.get(id)?.name || id}: ${from} -> ${to}`);
  };

  // 0. Moves entered by hand: terminated contracts and minor-league trades,
  // which no NHL roster shows. Each applies once, while he's still on "from".
  manualMoves
    .filter((m) => m.date > data.meta.baseline.date)
    .forEach((m) => {
      const player = [...players.values()].find((p) => nameKey(p.name) === nameKey(m.player_name) && m.from.includes(teamOf.get(p.id)));
      if (!player) return;
      const from = teamOf.get(player.id);
      if (m.to) return move(player.id, from, m.to);
      data.meta.seasons.forEach((s) => {
        if (!find(s, from, player.id)) return;
        sheets(s)[from].items = sheets(s)[from].items.filter((i) => i.playerId !== player.id);
        touch(s, from);
      });
      teamOf.delete(player.id);
      log.push(`REMOVED ${player.name} (${from}): ${m.reason}`);
    });

  // 1. Match every NHL roster entry to a player on the site.
  const idByNhl = new Map();
  const onRoster = new Map(); // playerId -> team
  const unmatched = [];
  const pairs = matchRosters(rosters, [...players.values()], teamOf);
  Object.entries(rosters).forEach(([team, roster]) =>
    roster.forEach((entry) => {
      const id = pairs.get(entry.nhlId);
      if (!id) return unmatched.push({ ...entry, team });
      idByNhl.set(entry.nhlId, id);
      onRoster.set(id, team);
      if (players.get(id)) players.get(id).nhlId = entry.nhlId;
    })
  );

  // 2. New contracts. A player already under contract this season has signed an
  // extension, which starts when his current deal ends.
  const since = data.meta.baseline.date;
  const rows = signings.filter((r) => teams.has(r.team) && r.contract_type !== "PTO" && r.term_years >= 1);
  const addContract = (row, id, team, start, category) => {
    const value = signingValue(row);
    let added = 0;
    for (let n = 0; n < row.term_years; n++) {
      const s = seasonAt(start, n);
      if (!data.meta.seasons.includes(s) || !sheets(s)?.[team] || find(s, team, id)) continue;
      const item = { kind: "player", playerId: id, category, capHit: value };
      sheets(s)[team].items.push(item);
      if (category === "minors") setCategory(s, team, item, "minors");
      touch(s, team);
      added++;
    }
    const status = expiryOf(row);
    if (status) addExpiry(team, id, seasonAt(start, row.term_years), status);
    if (added) log.push(`SIGNED ${row.player_name} (${team}): ${row.term_years} yr x $${value.toLocaleString("en-US")} from ${start}`);
    return added;
  };
  const addPlayer = (nhlId, name, pos, age) => {
    const id = `NHL_${nhlId || nameKey(name)}`;
    const player = { id, name, pos, ...(nhlId ? { nhlId } : {}), ...(age ? { age } : {}) };
    players.set(id, player);
    info.set(id, player);
    return id;
  };
  const rosterEntry = new Map(Object.values(rosters).flat().map((e) => [e.nhlId, e]));
  const findSigned = (row) => {
    if (idByNhl.has(row.player_id)) return idByNhl.get(row.player_id);
    const same = [...players.values()].filter(
      (p) => (row.player_id && p.nhlId === row.player_id) || p.id === `NHL_${row.player_id || nameKey(row.player_name)}` || nameKey(p.name) === nameKey(row.player_name)
    );
    return (same.length === 1 ? same[0] : same.find((p) => teamOf.get(p.id) === row.team))?.id || null;
  };
  rows
    .filter((r) => r.signed_at > since && signingValue(r))
    .sort((a, b) => a.signed_at.localeCompare(b.signed_at))
    .forEach((row) => {
      let id = findSigned(row);
      const team = (id && teamOf.get(id)) || row.team;
      const last = id ? data.meta.seasons.filter((s) => find(s, team, id)).pop() : null;
      if (id && last) {
        // Already recorded by an earlier run (or by the baseline).
        if (data.meta.signings?.includes(row.contract_key)) return;
        // Late write-ups of a deal the site already has, and figures a language
        // model filled in, are not evidence of an extension.
        const same = data.contracts.some((c) => c.playerId === id && Math.abs(c.aav - signingValue(row)) < 2000 && c.years >= row.term_years);
        if (same || /llm_filled/.test(row.flags || "")) return log.push(`SKIPPED ${row.player_name} (${row.team}): ${row.signed_at} row repeats an existing deal or is unconfirmed`);
        const start = row.start_season > last ? row.start_season : seasonAt(last, 1);
        addContract(row, id, team, start, "active");
      } else {
        const entry = rosterEntry.get(row.player_id);
        if (!id) id = addPlayer(row.player_id, row.player_name, entry?.pos || "F", entry?.age);
        const start = row.start_season || season;
        addContract(row, id, row.team, start, entry ? "active" : "minors");
        teamOf.set(id, row.team);
        if (entry) onRoster.set(id, Object.keys(rosters).find((t) => rosters[t].includes(entry)));
      }
      data.meta.signings = [...new Set([...(data.meta.signings || []), row.contract_key])];
    });

  // 3. Rostered players the site has no contract for this season.
  const unpriced = [];
  const covers = (r) => r.start_season && r.start_season <= season && seasonAt(r.start_season, r.term_years - 1) >= season;
  const settle = (entry, team, id) => {
    const row = rows.filter((r) => r.player_id === entry.nhlId && covers(r)).sort((a, b) => b.signed_at.localeCompare(a.signed_at))[0];
    if (!row || !signingValue(row)) return unpriced.push({ name: entry.name, team });
    const pid = id || addPlayer(entry.nhlId, entry.name, entry.pos, entry.age);
    addContract(row, pid, team, row.start_season, "active");
    teamOf.set(pid, team);
    onRoster.set(pid, team);
  };
  unmatched.filter((e) => !players.has(`NHL_${e.nhlId}`)).forEach((entry) => settle(entry, entry.team, null));
  [...onRoster].forEach(([id, team]) => {
    if ([...teams].some((t) => find(season, t, id))) return;
    const entry = rosterEntry.get(players.get(id)?.nhlId);
    if (entry) settle(entry, team, id);
  });
  data.meta.unpriced = unpriced.sort((a, b) => a.name.localeCompare(b.name));
  if (!unpriced.length) delete data.meta.unpriced;

  // 4. Team changes, then roster status.
  const activeLtir = new Set(ltir.filter((r) => r.active && r.season === season).map((r) => nameKey(r.player_name)));
  // Off LTIR only on a recorded activation or a game played since: season-ending
  // injuries (Shesterkin, 2026-27) also drop off the injury lists.
  const endedLtir = new Set(
    ltir
      .filter((r) => !r.active && r.season === season && r.until > since && /transactions|bluesky/.test(r.until_basis || ""))
      .map((r) => nameKey(r.player_name))
  );
  const startOf = [...teams].flatMap((t) => (sheets(season)[t]?.items || []).map((i) => [i.playerId, t]));
  startOf.forEach(([id, from]) => {
    const name = players.get(id)?.name || id;
    const key = nameKey(name);
    const to = onRoster.get(id) || whereabouts.get(id);
    let team = from;
    if (to && to !== from && teams.has(to)) {
      move(id, from, to);
      team = to;
    }
    const item = find(season, team, id);
    const was = item.category;
    let now = was;
    if (activeLtir.has(key)) now = "ltir";
    else if (onRoster.has(id)) {
      const hurt = injured?.has(key);
      const onIr = /reserve/i.test(injured?.get(key) || "");
      if (was === "minors") now = "active";
      else if (was === "ltir") now = endedLtir.has(key) || (lastPlayed.get(id) || "") > since ? "active" : was;
      else if (was === "ir" && injured && !hurt) now = "active";
      else if (was === "active" && onIr) now = "ir";
    } else if (was === "active" && !injured?.has(key)) now = "minors";
    // Off the roster but on IR or LTIR: he stays there. Career-ending injuries
    // drop off every list, so absence alone doesn't mean he was sent down.
    if (now !== was) {
      place(team, id, now);
      log.push(`STATUS ${name} (${team}): ${was} -> ${now}`);
    }
  });

  // 5. Salary retained in trades since the baseline.
  retained
    .filter((r) => r.kind === "retained" && r.event_date > since && teams.has(r.team) && teams.has(r.counterparty) && r.cap_hit_usd > 0)
    .forEach((r) => {
      const id = idByNhl.get(r.player_id) || [...players.values()].find((p) => nameKey(p.name) === nameKey(r.player_name))?.id;
      const team = teamOf.get(id);
      const item = team && team !== r.team ? find(r.season, team, id) : null;
      const adjustments = sheets(r.season)?.[r.team]?.adjustments;
      const adjId = `${r.team}-retained-${r.player_id || nameKey(r.player_name)}`;
      if (!item || !adjustments || adjustments.some((a) => a.id === adjId)) return;
      adjustments.push({ id: adjId, label: players.get(id).name, category: "retainedSalary", amount: r.cap_hit_usd, notes: `Retained in the ${r.event_date} trade (nhl-contracts)` });
      touch(r.season, r.team);
      if (item.category !== "minors") {
        item.aav = fullHit(item);
        item.capHit = Math.max(0, item.capHit - r.cap_hit_usd);
      }
      touch(r.season, team);
      log.push(`RETAINED ${r.player_name}: ${r.team} keeps $${r.cap_hit_usd.toLocaleString("en-US")} (${r.season})`);
    });

  // 6. Sheets that changed no longer add up to Spotrac's totals, so the notes
  // the validator reconciles with are replaced.
  changed.forEach((key) => {
    const [s, team] = key.split("|");
    sheets(s)[team].notes = [`Spotrac import of ${since}, carried forward from NHL rosters and the nhl-contracts dataset.`];
  });

  if (changed.size || info.size) {
    data.players = [...players.values()];
    rebuildPlayersAndContracts(data, info, expiries);
    data.contracts.forEach((c) => {
      if (changed.has(`${c.startSeason}|${c.team}`) && c.playerId.startsWith("NHL_")) c.source = "nhl-contracts";
    });
  }
  return { log, changed: changed.size, unpriced };
}

// The NHL API asks clients to slow down with HTTP 429, so its requests are
// spaced out and a 429 waits as long as Retry-After says (or 30 s, 60 s...).
const NHL_DELAY_MS = 2500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url) {
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (url.startsWith(NHL)) await sleep(NHL_DELAY_MS);
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
      if (res.ok) return await res.json();
      last = new Error(`HTTP ${res.status}`);
      const wait = res.status === 429 ? Number(res.headers.get("retry-after")) * 1000 || 30_000 * attempt : 1500 * attempt;
      if (attempt < 4) await sleep(Math.min(wait, 180_000));
    } catch (error) {
      last = error;
      if (attempt < 4) await sleep(1500 * attempt);
    }
  }
  throw new Error(`${url}: ${last.message}`);
}

const ageOn = (birthDate, today) => (birthDate ? Math.floor((today - new Date(birthDate)) / 31_556_952_000) : null);

export function parseRoster(json, today = new Date()) {
  return ["forwards", "defensemen", "goalies"].flatMap((group) => json[group] || []).map((p) => ({
    nhlId: p.id,
    name: `${p.firstName.default} ${p.lastName.default}`,
    pos: POSITIONS[p.positionCode] || "F",
    age: ageOn(p.birthDate, today),
  }));
}

async function main() {
  const raw = fs.readFileSync(DATA_PATH, "utf8");
  const data = JSON.parse(raw);
  data.meta.baseline = data.meta.baseline || { source: "Spotrac", date: data.meta.updated };
  if (data.meta.seasons[0] < currentSeason()) {
    rollSeasonWindow(data, currentSeason());
    data.meta.seasons.forEach((s) => {
      data.capSheets[s] = data.capSheets[s] || {};
      data.teams.forEach((t) => (data.capSheets[s][t.abbr] = data.capSheets[s][t.abbr] || { status: "complete", items: [], adjustments: [], notes: [] }));
    });
  }

  // Every roster is needed: a missing one would look like 23 players sent down.
  const rosters = {};
  for (const { abbr } of data.teams) {
    rosters[abbr] = parseRoster(await getJson(`${NHL}/roster/${abbr}/current`));
    if (rosters[abbr].length < 18) throw new Error(`${abbr}: NHL roster lists only ${rosters[abbr].length} players`);
  }
  const signings = await getJson(`${OPEN_DATA}/contracts.json`);
  if (!Array.isArray(signings) || signings.length < 5000) throw new Error("nhl-contracts returned too few contracts");
  // Deals the dataset lists without a value, entered by hand with a source.
  if (fs.existsSync(MANUAL_PATH)) {
    const manual = JSON.parse(fs.readFileSync(MANUAL_PATH, "utf8"));
    const byHand = new Set(manual.map((row) => `${row.player_id}|${row.start_season}`));
    for (let i = signings.length - 1; i >= 0; i--) {
      if (byHand.has(`${signings[i].player_id}|${signings[i].start_season}`) && signings[i].signed_at > data.meta.baseline.date) signings.splice(i, 1);
    }
    signings.push(...manual);
  }
  const ltir = await getJson(`${OPEN_DATA}/ltir.json`);
  const retained = await getJson(`${OPEN_DATA}/dead_cap.json`);
  const stamp = await getJson(`${OPEN_DATA}/timestamp.json`);

  const injuries = await getJson(ESPN_INJURIES);
  const injured = new Map(
    (injuries.injuries || [])
      .flatMap((t) => t.injuries || [])
      .filter((i) => i.athlete?.displayName && !/day-to-day/i.test(i.status || ""))
      .map((i) => [nameKey(i.athlete.displayName), i.status || "Out"])
  );
  if (!injured.size) throw new Error("ESPN injury list is empty");

  // Players who left every NHL roster: ask the NHL which club holds them.
  // Players on LTIR: ask when they last played.
  const rostered = new Set(Object.values(rosters).flat().map((e) => nameKey(e.name)));
  const nhlIds = new Map(signings.filter((r) => r.player_id).map((r) => [nameKey(r.player_name), r.player_id]));
  const playersById = new Map(data.players.map((p) => [p.id, p]));
  const whereabouts = new Map();
  const lastPlayed = new Map();
  for (const sheet of Object.values(data.capSheets[data.meta.seasons[0]])) {
    for (const item of sheet.items) {
      const player = playersById.get(item.playerId);
      const onRoster = rostered.has(nameKey(player.name));
      if (item.category !== "ltir" && (item.category === "minors" || onRoster)) continue;
      const nhlId = player.nhlId || nhlIds.get(nameKey(player.name));
      if (!nhlId) continue;
      try {
        const landing = await getJson(`${NHL}/player/${nhlId}/landing`);
        const games = (landing.last5Games || []).map((game) => game.gameDate).filter(Boolean).sort();
        if (item.category === "ltir" && games.length) lastPlayed.set(player.id, games.pop());
        if (!onRoster && landing.currentTeamAbbrev) whereabouts.set(player.id, landing.currentTeamAbbrev);
      } catch (error) {
        console.warn(`  ${player.name}: ${error.message}`);
      }
    }
  }

  const manualMoves = fs.existsSync(MOVES_PATH) ? JSON.parse(fs.readFileSync(MOVES_PATH, "utf8")) : [];
  const { log, changed, unpriced } = applyMoves(data, { rosters, signings, ltir, retained, injured, whereabouts, lastPlayed, manualMoves });
  log.forEach((line) => console.log(line));
  unpriced.forEach((p) => console.log(`UNPRICED ${p.name} (${p.team})`));

  data.meta.updated = new Date().toISOString().slice(0, 10);
  data.meta.contractsAsOf = String(stamp.updated_at || "").slice(0, 10);
  data.meta.notes = `Payrolls are estimates of what today's roster costs over a full season, so a team that added players midseason can show as over the cap when it isn't. Based on a full Spotrac import from ${data.meta.baseline.date}, updated daily with trades, roster moves and signings from public NHL data. Salary retained in trades since then is included only when it was reported.`;
  console.log(`\n${log.length} changes across ${changed} cap sheets. Players: ${data.players.length} | Contracts: ${data.contracts.length} | nhl-contracts as of ${stamp.updated_at}`);

  if (DRY_RUN) return console.log("Dry run, not writing.");
  fs.writeFileSync(`${DATA_PATH}.tmp`, JSON.stringify(data, null, 2) + (raw.endsWith("\n") ? "\n" : ""), "utf8");
  fs.renameSync(`${DATA_PATH}.tmp`, DATA_PATH);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
