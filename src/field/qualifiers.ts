import {
  allocateDivision,
  buildDivisionList,
  firstReserve,
  groupLanes,
  reindexReserves,
  type DivisionList,
  type Reserve,
  type Seat,
  type SeatQualifier,
} from "./admissions.js";
import { replay, type Register } from "./register.js";
import {
  count,
  MAX_MINUTE,
  order,
  type QualifierRule,
  type Rules,
} from "./rules.js";
import type { Evidence, InputFile, QualRecord } from "../wire/edition-file.js";

/**
 * 资格场办理。
 *
 * 时间模型：所有分钟都以同一赛务日零点为起点。预览/签发携带一个截点 minute，
 * 只有到达分钟不晚于截点的资格结果参与本次复算；因此截点之后补到的结果不会
 * 改变旧档案。每条结果先做可明确归因的业务校验，同一 (场号, 版本) 出现两个不同
 * 胜者时判定为冲突，冲突留给经办方，系统不替任何一方取舍。
 */

export type QualOutcomeStatus =
  | "received"
  | "late"
  | "wrong_group"
  | "unknown_match"
  | "winner_unknown"
  | "winner_inactive"
  | "conflict";

export interface QualOutcome {
  match: string;
  division: string | null;
  winner: string;
  version: number;
  at: number;
  status: QualOutcomeStatus;
  /** 非 received 时的原因代码，与 status 相同，便于界面/CLI 汇总。 */
  reason: string | null;
  deadline: number | null;
  evidence: Evidence;
  issuer: string;
}

export type QualPositionState = "pending" | "confirmed" | "expired" | "conflict";

export interface QualBasis {
  match: string;
  version: number;
  at: number;
  winner: string;
  evidence: Evidence;
  issuer: string;
}

export interface QualPosition {
  division: string;
  seat: number;
  match: string;
  deadline: number;
  cutoff: number;
  state: QualPositionState;
  winner: string | null;
  version: number | null;
  arrivedAt: number | null;
  basis: QualBasis | null;
  reason: string | null;
  /** 截点前已到达、与本场有关的全部记录，供经办方追查。 */
  candidates: QualOutcome[];
}

export interface QualIssueCount {
  reason: string;
  count: number;
}

export interface QualifierReport {
  cutoff: number;
  outcomes: QualOutcome[];
  positions: QualPosition[];
  issues: QualIssueCount[];
  /** 存在必须由经办方处理的同版本冲突时为 true，正式签发应被阻止。 */
  blocked: boolean;
}

export interface QualifierArchiveRow {
  division: string;
  seat: number;
  match: string;
  deadline: number;
  state: QualPositionState;
  winner: string | null;
  version: number | null;
  at: number | null;
  evidence: Evidence | null;
  reason: string | null;
  convertedBy: string | null;
}

function outcomeSort(a: QualRecord, b: QualRecord): number {
  return a.at - b.at
    || order(a.match, b.match)
    || order(a.division ?? "", b.division ?? "")
    || order(a.winner, b.winner)
    || a.version - b.version
    || order(a.evidence.name, b.evidence.name)
    || a.evidence.from - b.evidence.from;
}

/** 解析、校验并做同版本冲突判定（材料层，不做截点过滤）。 */
export function analyzeQualRecords(rules: Rules, register: Register): QualOutcome[] {
  const configByMatch = new Map<string, QualifierRule>(rules.qualifiers.map(q => [q.id, q]));
  const activeByDivision = new Map<string, Map<string, Register["active"][number]>>();
  const activeIdsAnywhere = new Set<string>();
  for (const entry of register.active) {
    let pool = activeByDivision.get(entry.division);
    if (!pool) {
      pool = new Map();
      activeByDivision.set(entry.division, pool);
    }
    pool.set(entry.id, entry);
    activeIdsAnywhere.add(entry.id);
  }
  const knownByDivision = new Map<string, Set<string>>();
  const knownIdsAnywhere = new Set<string>();
  for (const outcome of register.outcomes) {
    let set = knownByDivision.get(outcome.division);
    if (!set) {
      set = new Set();
      knownByDivision.set(outcome.division, set);
    }
    set.add(outcome.id);
    knownIdsAnywhere.add(outcome.id);
  }

  const ordered = register.qualWork
    .map(item => ({ item, record: item.record }))
    .sort((a, b) => outcomeSort(a.record, b.record));

  const outcomes: QualOutcome[] = ordered.map(({ item, record }) => {
    const config = configByMatch.get(record.match) ?? null;
    let status: QualOutcomeStatus = "received";
    if (!config) {
      status = "unknown_match";
    } else if (record.division !== null && record.division !== config.division) {
      status = "wrong_group";
    } else {
      const active = activeByDivision.get(config.division)?.get(record.winner);
      if (active) {
        if (record.at > config.deadline) {
          status = "late";
        }
      } else if (activeIdsAnywhere.has(record.winner) || knownIdsAnywhere.has(record.winner)) {
        // 胜者编号存在于其他组（或本组但已撤回/被更正取代）：都属于不合组/不可用。
        status = knownByDivision.get(config.division)?.has(record.winner)
          ? "winner_inactive"
          : "wrong_group";
      } else {
        status = "winner_unknown";
      }
    }
    return {
      match: record.match,
      division: record.division,
      winner: record.winner,
      version: record.version,
      at: record.at,
      status,
      reason: status === "received" ? null : status,
      deadline: config?.deadline ?? null,
      evidence: record.evidence,
      issuer: item.source.issuer,
    };
  });

  // 同一 (场号, 版本) 出现两个不同结果即冲突：整组留给经办方。
  const groups = new Map<string, QualOutcome[]>();
  for (const outcome of outcomes) {
    const key = outcome.match + "\u0000" + outcome.version;
    const group = groups.get(key) ?? [];
    group.push(outcome);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const distinct = new Set(group.map(row => row.winner + "\u0000" + (row.division ?? "")));
    if (distinct.size > 1) {
      for (const row of group) {
        row.status = "conflict";
        row.reason = "conflict";
      }
    }
  }
  return outcomes;
}

function conflictAmongArrived(outcomes: QualOutcome[]): boolean {
  const byVersion = new Map<number, Set<string>>();
  for (const row of outcomes) {
    let signatures = byVersion.get(row.version);
    if (!signatures) {
      signatures = new Set();
      byVersion.set(row.version, signatures);
    }
    signatures.add(row.winner + "\u0000" + (row.division ?? ""));
  }
  return [...byVersion.values()].some(signatures => signatures.size > 1);
}

function canonicalBasis(rows: QualOutcome[]): QualBasis {
  // 同版本内容已由冲突检查保证一致；取最高版本中证据范围排序最前的记录作为档案依据。
  const topVersion = Math.max(...rows.map(row => row.version));
  const canonical = rows
    .filter(row => row.version === topVersion)
    .sort((a, b) => order(a.evidence.name, b.evidence.name) || a.evidence.from - b.evidence.from)[0]!;
  return {
    match: canonical.match,
    version: canonical.version,
    at: canonical.at,
    winner: canonical.winner,
    evidence: canonical.evidence,
    issuer: canonical.issuer,
  };
}

/** 按截点把每场配置结算为 pending/confirmed/expired/conflict。 */
export function resolveQualPositions(
  rules: Rules,
  outcomes: readonly QualOutcome[],
  cutoff: number,
): QualPosition[] {
  return rules.qualifiers.map(config => {
    const related = outcomes.filter(row => row.match === config.id);
    const arrived = related.filter(row => row.at <= cutoff);
    const base = {
      division: config.division,
      seat: config.seat,
      match: config.id,
      deadline: config.deadline,
      cutoff,
      candidates: arrived.slice().sort((a, b) =>
        a.version - b.version || a.at - b.at ||
        order(a.evidence.name, b.evidence.name) || a.evidence.from - b.evidence.from),
    };
    if (conflictAmongArrived(arrived)) {
      return { ...base, state: "conflict", winner: null, version: null, arrivedAt: null,
        basis: null, reason: "conflict" };
    }
    if (cutoff < config.deadline) {
      return { ...base, state: "pending", winner: null, version: null, arrivedAt: null,
        basis: null, reason: null };
    }
    const timely = arrived.filter(row => row.status === "received");
    if (!timely.length) {
      const reasonOrder: QualOutcomeStatus[] = [
        "conflict", "late", "wrong_group", "unknown_match", "winner_inactive", "winner_unknown",
      ];
      const reason = arrived
        .map(row => row.status)
        .sort((a, b) => reasonOrder.indexOf(a) - reasonOrder.indexOf(b))[0] ?? "no_result";
      return { ...base, state: "expired", winner: null, version: null, arrivedAt: null,
        basis: null, reason: reason === "received" ? "no_result" : reason };
    }
    const basis = canonicalBasis(timely);
    return {
      ...base,
      state: "confirmed",
      winner: basis.winner,
      version: basis.version,
      arrivedAt: basis.at,
      basis,
      reason: null,
    };
  });
}

export function buildQualifierReport(rules: Rules, register: Register, cutoff: number): QualifierReport {
  const outcomes = analyzeQualRecords(rules, register);
  const positions = resolveQualPositions(rules, outcomes, cutoff);
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    if (outcome.status !== "received") {
      counts.set(outcome.status, (counts.get(outcome.status) ?? 0) + 1);
    }
  }
  const issues: QualIssueCount[] = [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => order(a.reason, b.reason));
  const blocked = positions.some(position => position.state === "conflict");
  return { cutoff, outcomes, positions, issues, blocked };
}

/** 便捷入口：直接从原件复算资格报告（供库调用与测试）。 */
export function replayQualifiers(
  rules: Rules,
  files: readonly InputFile[],
  cutoff: number = MAX_MINUTE,
): QualifierReport {
  return buildQualifierReport(rules, replay(rules, [...files]), cutoff);
}

/** 与 replayQualifiers 同义的短名，便于按“资格报告”语义调用。 */
export const qualifierReport = replayQualifiers;

/** 结算资格位并返回分组名单（截点默认赛务日结束）。 */
export function settleQualifiers(
  rules: Rules,
  register: Register,
  cutoff: number = MAX_MINUTE,
): DivisionList[] {
  return planQualifiers(rules, register, cutoff).lists;
}

function markerFromPosition(position: QualPosition, convertedBy: string | null): SeatQualifier {
  return {
    match: position.match,
    deadline: position.deadline,
    state: position.state,
    version: position.version,
    at: position.arrivedAt,
    evidence: position.basis?.evidence ?? null,
    reason: position.reason,
    convertedBy,
  };
}

/**
 * 把资格位叠加到分组名单上。
 *
 * 预留编号不参与普通通道的顺序编号：普通报名按既有通道配额排入其余编号；
 * 已确认胜者若原占普通席位，释放该席位并按原通道优先、普通（direct）候补兜底
 * 的规则递补；胜者本身是候补时直接离池。同一批资格胜者不得在递补途中被选上。
 * 截止仍无有效胜者时，资格位才交给第一位普通（direct）候补；没有候补则留下
 * 真正的空位，交给首轮对阵做轮空判断。
 */
export function settleDivisionWithQualifiers(
  rule: Rules["divisions"][number],
  entries: Register["active"],
  configs: readonly QualifierRule[],
  positions: readonly QualPosition[],
): DivisionList {
  const pools = groupLanes(entries, rule.id);
  const directPool = pools.get("direct")!;
  const protectedPool = pools.get("protected")!;
  const invitedPool = pools.get("invite")!;

  const reservedNumbers = new Set(configs.map(config => config.seat));
  const ordinaryNumbers: number[] = [];
  for (let number = 1; number <= rule.slots; number++) {
    if (!reservedNumbers.has(number)) {
      ordinaryNumbers.push(number);
    }
  }
  const ordinaryCount = ordinaryNumbers.length;
  const held = Math.min(rule.protectedSlots, protectedPool.length, ordinaryCount);
  const invitedCount = Math.min(rule.inviteSlots, invitedPool.length, Math.max(0, ordinaryCount - held));
  const directPlaces = Math.max(0, ordinaryCount - held - invitedCount);

  const seats: Seat[] = [];
  let cursor = 0;
  const placeBatch = (pool: Register["active"], places: number, origin: Reserve["origin"]): void => {
    for (let index = 0; index < places; index++) {
      const number = ordinaryNumbers[cursor++]!;
      const entry = pool[index];
      seats.push({ number, origin, id: entry?.id ?? null, entry: entry ?? null });
    }
  };
  placeBatch(directPool, directPlaces, "direct");
  placeBatch(protectedPool, held, "protected");
  placeBatch(invitedPool, invitedCount, "invite");

  let reserves: Reserve[] = [
    ...directPool.slice(directPlaces),
    ...protectedPool.slice(held),
    ...invitedPool.slice(invitedCount),
  ].map((entry, index) => ({ position: index + 1, entry, origin: entry.lane }));

  const confirmed = positions
    .filter(position => position.state === "confirmed")
    .sort((a, b) => a.seat - b.seat);
  const qualWinnerIds = new Set(confirmed.map(position => position.winner as string));
  // 资格胜者即使仍在候补池，也先移出，避免同一批里中途上位。
  reserves = reserves.filter(reserve => !qualWinnerIds.has(reserve.entry.id));

  const refillSeat = (number: number, origin: Seat["origin"], candidate: Reserve | undefined): void => {
    const index = seats.findIndex(seat => seat.number === number);
    if (index < 0) {
      throw new Error("internal error: ordinary seat " + number + " disappeared");
    }
    seats[index] = {
      ...seats[index],
      origin,
      id: candidate?.entry.id ?? null,
      entry: candidate?.entry ?? null,
    };
  };

  for (const position of confirmed) {
    const winner = entries.find(entry => entry.division === rule.id && entry.id === position.winner);
    if (!winner) {
      throw new Error("confirmed qualifier winner is not an active entrant in " + rule.id + ": " + position.winner);
    }
    const current = seats.find(seat => seat.id === position.winner);
    if (current) {
      // 释放胜者原占的普通席位，按该席位原通道递补。
      const lane = current.origin === "qualifier" ? "direct" : current.origin;
      const candidate = firstReserve(reserves, lane, new Set<string>());
      refillSeat(current.number, current.origin, candidate);
      if (candidate) {
        reserves = reserves.filter(reserve => reserve.entry.id !== candidate.entry.id);
      }
    }
    seats.push({
      number: position.seat,
      origin: "qualifier",
      id: winner.id,
      entry: winner,
      qualifier: markerFromPosition(position, null),
    });
  }

  for (const position of positions
    .filter(position => position.state === "expired")
    .sort((a, b) => a.seat - b.seat)) {
    // 资格位逾期未确认：转用普通（direct）候补；无候补则留空。
    const candidate = reserves.find(reserve => reserve.origin === "direct");
    if (candidate) {
      reserves = reserves.filter(reserve => reserve.entry.id !== candidate.entry.id);
    }
    seats.push({
      number: position.seat,
      origin: "qualifier",
      id: candidate?.entry.id ?? null,
      entry: candidate?.entry ?? null,
      qualifier: markerFromPosition(position, candidate?.entry.id ?? null),
    });
  }

  for (const position of positions.filter(p => p.state === "pending" || p.state === "conflict")) {
    seats.push({
      number: position.seat,
      origin: "qualifier",
      id: null,
      entry: null,
      qualifier: markerFromPosition(position, null),
    });
  }

  seats.sort((a, b) => a.number - b.number);
  return buildDivisionList(rule.id, seats, reindexReserves(reserves));
}

export interface PlannedLists {
  report: QualifierReport;
  lists: DivisionList[];
  cutoff: number;
}

/** 完整办理：资格复算 + 分组名单（无资格配置的组走原有分配，行为不变）。 */
export function planQualifiers(rules: Rules, register: Register, cutoff: number = MAX_MINUTE): PlannedLists {
  const report = buildQualifierReport(rules, register, cutoff);
  const positionsByDivision = new Map<string, QualPosition[]>();
  for (const position of report.positions) {
    const list = positionsByDivision.get(position.division) ?? [];
    list.push(position);
    positionsByDivision.set(position.division, list);
  }
  const lists = rules.divisions.map(rule => {
    const configs = rules.qualifiers.filter(config => config.division === rule.id);
    if (!configs.length) {
      return allocateDivision(rule, register.active);
    }
    return settleDivisionWithQualifiers(rule, register.active, configs, positionsByDivision.get(rule.id) ?? []);
  });
  return { report, lists, cutoff };
}

/** 从已生成名单提取档案所需的资格位最终依据。 */
export function archiveQualifiers(lists: readonly DivisionList[]): QualifierArchiveRow[] {
  const rows: QualifierArchiveRow[] = [];
  for (const list of lists) {
    for (const seat of list.seats) {
      const qualifier = seat.qualifier;
      if (!qualifier) {
        continue;
      }
      rows.push({
        division: list.division,
        seat: seat.number,
        match: qualifier.match,
        deadline: qualifier.deadline,
        state: qualifier.state,
        winner: qualifier.state === "confirmed" ? seat.id : null,
        version: qualifier.version,
        at: qualifier.at,
        evidence: qualifier.evidence,
        reason: qualifier.reason,
        convertedBy: qualifier.convertedBy,
      });
    }
  }
  return rows.sort((a, b) => order(a.division, b.division) || a.seat - b.seat);
}

export function assertCutoffMinute(value: unknown): number {
  return count(value, "qualifier cutoff minute", 0, 100_000);
}
