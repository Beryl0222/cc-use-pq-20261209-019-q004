import type { Entry, Register } from "./register.js";
import { order, type Division, type Lane, type Rules } from "./rules.js";
import type { Evidence } from "../wire/edition-file.js";

export type SeatOrigin = Lane | "qualifier";

export type QualifierSeatState = "pending" | "confirmed" | "expired" | "conflict";

export interface SeatQualifier {
  /** 资格场号。 */
  match: string;
  /** 配置的确认截止分钟。 */
  deadline: number;
  /** 该位置在本次办理截点的状态。 */
  state: QualifierSeatState;
  /** 采用的结果版本（已确认时）。 */
  version: number | null;
  /** 采用结果的到达分钟（已确认时）。 */
  at: number | null;
  /** 资格结果记录的字节范围证据（已确认时）。 */
  evidence: Evidence | null;
  /** 未能确认时的可查原因代码。 */
  reason: string | null;
  /** 截止转普通候补后实际上位的候补编号。 */
  convertedBy: string | null;
}

export type Seat = {
  number: number;
  origin: SeatOrigin;
  id: string | null;
  entry: Entry | null;
  qualifier?: SeatQualifier | null;
};

export type Reserve = {
  position: number;
  entry: Entry;
  origin: Lane;
};

export interface DivisionList {
  division: string;
  seats: Seat[];
  reserves: Reserve[];
  filled: number;
  vacancies: number;
}

export function compareRank(a: Entry, b: Entry): number {
  return a.rank - b.rank || a.at - b.at || order(a.id, b.id);
}

function seat(number: number, origin: SeatOrigin, entry: Entry | undefined): Seat {
  return {
    number,
    origin,
    id: entry?.id ?? null,
    entry: entry ?? null,
  };
}

export function groupLanes(entries: Entry[], division: string): Map<Lane, Entry[]> {
  const result: Map<Lane, Entry[]> = new Map([
    ["direct", []],
    ["protected", []],
    ["invite", []],
  ]);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.division !== division) {
      continue;
    }
    if (seen.has(entry.id)) {
      throw new Error("duplicate active entry in " + division);
    }
    seen.add(entry.id);
    result.get(entry.lane)!.push(entry);
  }
  for (const lane of result.values()) {
    lane.sort(compareRank);
  }
  return result;
}

function take(
  entries: Entry[],
  places: number,
  origin: Lane,
  seats: Seat[],
): void {
  for (let index = 0; index < places; index++) {
    seats.push(seat(seats.length + 1, origin, entries[index]));
  }
}

export function allocateDivision(rule: Division, entries: Entry[]): DivisionList {
  const pools = groupLanes(entries, rule.id);
  const direct = pools.get("direct")!;
  const protectedPool = pools.get("protected")!;
  const invited = pools.get("invite")!;
  const held = Math.min(rule.protectedSlots, protectedPool.length);
  const invitedCount = Math.min(rule.inviteSlots, invited.length);
  const availableDirect = rule.slots - held - invitedCount;
  const seats: Seat[] = [];
  take(direct, availableDirect, "direct", seats);
  take(protectedPool, held, "protected", seats);
  take(invited, invitedCount, "invite", seats);

  const directRemainder = direct.slice(availableDirect);
  const protectedRemainder = protectedPool.slice(held);
  const invitedRemainder = invited.slice(invitedCount);
  const reserves = [...directRemainder, ...protectedRemainder, ...invitedRemainder]
    .map((entry, index) => ({
      position: index + 1,
      origin: entry.lane,
      entry,
    }));
  return buildDivisionList(rule.id, seats, reserves);
}

export function buildDivisionList(
  division: string,
  seats: Seat[],
  reserves: Reserve[],
): DivisionList {
  const filled = seats.filter(row => row.entry !== null).length;
  return {
    division,
    seats,
    reserves,
    filled,
    vacancies: seats.length - filled,
  };
}

export function allocate(rules: Rules, register: Register): DivisionList[] {
  return rules.divisions.map(division => allocateDivision(division, register.active));
}

export function reindexReserves(reserves: readonly Reserve[]): Reserve[] {
  return reserves.map((reserve, index) => ({
    ...reserve,
    position: index + 1,
  }));
}

export function firstReserve(
  reserves: readonly Reserve[],
  lane: Lane,
  unavailable: ReadonlySet<string>,
): Reserve | undefined {
  const eligible = (row: Reserve) => !unavailable.has(row.entry.id);
  const sameLane = reserves.find(row => row.origin === lane && eligible(row));
  return sameLane ?? reserves.find(row => row.origin === "direct" && eligible(row));
}
