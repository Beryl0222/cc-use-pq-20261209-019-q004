export const MAX_MINUTE = 1440;
export const LANES = ["direct", "protected", "invite"] as const;
export type Lane = typeof LANES[number];

export const order = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export function shape(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(name + " must be an object");
  }
  return value as Record<string, unknown>;
}

export function permitted(value: Record<string, unknown>, keys: readonly string[], kind: string): void {
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  if (unknown) {
    throw new Error(kind + " has unknown field " + unknown);
  }
}

export function count(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " outside supported range");
  }
  return value;
}

export function token(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(value)) {
    throw new Error(name + " must be an identifier");
  }
  return value;
}

export function label(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 96 || /\p{Cc}/u.test(value)) {
    throw new Error(name + " must be a short display value");
  }
  return value.normalize("NFC");
}

export interface Division {
  id: string;
  slots: number;
  protectedSlots: number;
  inviteSlots: number;
  opens: number;
  closes: number;
}

export interface QualifierRule {
  /** 资格场号（结果记录中的场号引用它）。 */
  id: string;
  /** 所属赛务组 id。 */
  division: string;
  /** 规则中预留的固定对阵编号位置（1..slots）。 */
  seat: number;
  /** 每场的确认截止分钟（同一赛务日零点起）。 */
  deadline: number;
}

export interface Rules {
  event: string;
  issuers: string[];
  divisions: Division[];
  qualifiers: QualifierRule[];
}

function list(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > max) {
    throw new Error(name + " requires a nonempty bounded list");
  }
  return value;
}

function unique<K>(rows: K[], keyFn: (row: K) => string, name: string): K[] {
  if (new Set(rows.map(keyFn)).size !== rows.length) {
    throw new Error("repeated " + name);
  }
  return rows.sort((a, b) => order(keyFn(a), keyFn(b)));
}

export const QUALIFIER_CONTAINER_KEYS = [
  "qualifiers", "qualifications", "qualification", "qualifierMatches",
  "qualifierSlots", "qualMatches", "qualifier", "qualifying",
  "qualifyingMatches", "qualificationMatches", "qualifierList",
] as const;

const QUALIFIER_ID_KEYS = ["id", "match", "matchId", "matchNo", "code", "qualifierId", "qid"] as const;
const QUALIFIER_DIVISION_KEYS = ["division", "group"] as const;
const QUALIFIER_SEAT_KEYS = ["seat", "position", "slot", "number", "seatNumber"] as const;
const QUALIFIER_DEADLINE_KEYS = [
  "deadline", "deadlineMinute", "confirmDeadline", "confirmMinute", "confirmBy",
  "confirmDeadlineMinute", "due",
] as const;
const QUALIFIER_FIELD_KEYS = [
  ...QUALIFIER_ID_KEYS, ...QUALIFIER_DIVISION_KEYS, ...QUALIFIER_SEAT_KEYS,
  ...QUALIFIER_DEADLINE_KEYS,
];

function pickField(row: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) {
      return row[key];
    }
  }
  return undefined;
}

export function readQualifierRow(raw: unknown, contextDivision?: string): QualifierRule {
  const row = shape(raw, "qualifier");
  permitted(row, [...QUALIFIER_FIELD_KEYS], "qualifier");
  const id = token(pickField(row, QUALIFIER_ID_KEYS), "qualifier match");
  const divisionValue = pickField(row, QUALIFIER_DIVISION_KEYS);
  const division = contextDivision ??
    (divisionValue === undefined ? undefined : token(divisionValue, "qualifier division"));
  if (!division) {
    throw new Error("qualifier " + id + " needs a division");
  }
  const seat = count(pickField(row, QUALIFIER_SEAT_KEYS), "qualifier seat", 1, 128);
  const deadline = count(pickField(row, QUALIFIER_DEADLINE_KEYS), "qualifier deadline", 0, MAX_MINUTE);
  return { id, division, seat, deadline };
}

function qualifierRowsFromContainer(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  const listValue = Array.isArray(value) ? value : [value];
  if (listValue.length > 64) {
    throw new Error("qualifiers require at most 64 items");
  }
  return listValue;
}

export function readQualifiers(rawRules: Record<string, unknown>, divisions: Division[]): QualifierRule[] {
  const byDivision = new Map(divisions.map(division => [division.id, division]));
  const rows: QualifierRule[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, contextDivision?: string) => {
    const rule = readQualifierRow(raw, contextDivision);
    const division = byDivision.get(rule.division);
    if (!division) {
      throw new Error("qualifier " + rule.id + " references unknown division " + rule.division);
    }
    if (rule.seat > division.slots) {
      throw new Error("qualifier " + rule.id + " seat " + rule.seat + " exceeds " + division.id + " slots");
    }
    const seatKey = rule.division + "/" + rule.seat;
    if (seen.has(rule.id) || seen.has(seatKey)) {
      throw new Error("repeated qualifier position or match");
    }
    seen.add(rule.id);
    seen.add(seatKey);
    rows.push(rule);
  };
  for (const key of QUALIFIER_CONTAINER_KEYS) {
    if (rawRules[key] !== undefined) {
      for (const raw of qualifierRowsFromContainer(rawRules[key])) {
        add(raw);
      }
    }
  }
  // 允许把资格场配置直接嵌在每组规则里（组 id 即上下文）。
  const rawByDivision = rawRules.__divisions as Map<string, Record<string, unknown>> | undefined;
  for (const division of divisions) {
    const rawDivision = rawByDivision?.get(division.id);
    if (!rawDivision) {
      continue;
    }
    for (const key of QUALIFIER_CONTAINER_KEYS) {
      if (rawDivision[key] !== undefined) {
        for (const raw of qualifierRowsFromContainer(rawDivision[key])) {
          add(raw, division.id);
        }
      }
    }
  }
  return rows.sort((a, b) => order(a.division, b.division) || a.seat - b.seat || order(a.id, b.id));
}

export function readRules(value: unknown): Rules {
  const rules = shape(value, "rules");
  permitted(rules, ["event", "issuers", "divisions", ...QUALIFIER_CONTAINER_KEYS], "rules");
  const divisionRaw = list(rules.divisions, "divisions", 12).map(raw => {
    const row = shape(raw, "division");
    permitted(row, ["id","slots","protectedSlots","inviteSlots","opens","closes", ...QUALIFIER_CONTAINER_KEYS], "division");
    const slots = count(row.slots, "slots", 2, 128);
    if ((slots & (slots - 1)) !== 0) {
      throw new Error("draw size must be a power of two");
    }
    const opens = count(row.opens, "opens", 0, MAX_MINUTE - 1);
    const protectedSlots = count(row.protectedSlots, "protected slots", 0, slots - 1);
    return {
      id: token(row.id, "division"), slots, protectedSlots,
      inviteSlots: count(row.inviteSlots, "invite slots", 0, slots - protectedSlots - 1),
      opens, closes: count(row.closes, "closes", opens + 1, MAX_MINUTE),
      __raw: row,
    };
  });
  const divisions: Division[] = divisionRaw.map(({ __raw: _raw, ...division }) => division);
  const rawByDivision = new Map(divisionRaw.map(row => [row.id, row.__raw]));
  const qualifiers = readQualifiers({ ...rules, __divisions: rawByDivision } as Record<string, unknown>, divisions);
  return {
    event: token(rules.event, "event"),
    issuers: unique(list(rules.issuers, "issuers", 50).map(x => token(x, "issuer")), x => x, "issuer"),
    divisions: unique(divisions, x => x.id, "division"),
    qualifiers,
  };
}

export function lane(value: unknown): Lane {
  const option = LANES.find(name => name === value);
  if (!option) {
    throw new Error("invalid entry lane");
  }
  return option;
}
