import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { count, label, lane, MAX_MINUTE, permitted, shape, token, type Lane } from "../field/rules.js";
import { frame, RecordReader, type RecordEvent, type Span } from "./netstring.js";

export interface Evidence extends Span {
  name: string;
}

interface EntryFields {
  id: string;
  division: string;
  at: number;
  version: number;
  evidence: Evidence;
}

export type Command = EntryFields & (
  { action: "enter"; name: string; lane: Lane; rank: number; citation: string | null }
  | { action: "withdraw" }
);

export const QUAL_RECORD_KINDS = new Set([
  "qual", "qualify", "qualification", "qualifier", "qualResult", "qual-result", "qual_match",
  "qualifying", "qualifyingMatch", "qualificationResult", "qualifierResult",
]);

export interface QualRecord {
  /** 归一化后的记录类别，便于审计。 */
  kind: "qual";
  /** 资格场号。 */
  match: string;
  /** 记录显式携带的组；缺省时由规则按场号归组。 */
  division: string | null;
  /** 胜者的已有报名编号。 */
  winner: string;
  /** 结果版本。 */
  version: number;
  /** 结果到达分钟。 */
  at: number;
  evidence: Evidence;
}

export function isQualRecordKind(kind: unknown): kind is string {
  return typeof kind === "string" && QUAL_RECORD_KINDS.has(kind);
}

function qualPick(row: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) {
      return row[key];
    }
  }
  return undefined;
}

export function qualRecord(value: Record<string, unknown>, evidence: Evidence): QualRecord {
  const fields = [
    "kind",
    "match", "matchId", "matchNo", "code", "qualifier", "qual", "q", "qualifierId", "qid",
    "division", "group",
    "winner", "winnerId", "entrant", "id", "player", "playerId",
    "version", "resultVersion", "rev",
    "at", "arrivedAt", "arrivalMinute", "minute", "receivedAt",
  ];
  permitted(value, fields, "qualification result");
  const match = token(
    qualPick(value, ["match", "matchId", "matchNo", "code", "qualifier", "qualifierId", "qid", "qual", "q"]),
    "qualifier match",
  );
  const winner = token(
    qualPick(value, ["winner", "winnerId", "playerId", "entrant", "player", "id"]),
    "qualification winner",
  );
  const divisionValue = qualPick(value, ["division", "group"]);
  const division = divisionValue === undefined ? null : token(divisionValue, "qualification division");
  const version = count(
    qualPick(value, ["version", "resultVersion", "rev"]),
    "result version", 1, 10000,
  );
  const at = count(
    qualPick(value, ["at", "arrivedAt", "arrivalMinute", "minute", "receivedAt"]),
    "result arrival minute", 0, MAX_MINUTE,
  );
  return { kind: "qual", match, division, winner, version, at, evidence };
}

export interface Header {
  event: string;
  issuer: string;
  edition: string;
}

export interface InputFile {
  name: string;
  header: Header | null;
  commands: Command[];
  quals: QualRecord[];
  faults: { code: string; message?: string; evidence?: Evidence }[];
  size: number;
  hash: string;
  complete: boolean;
}

const MAX_COMMANDS = 50_000;

function header(value: Record<string, unknown>): Header {
  permitted(value, ["kind","schema","event","issuer","edition"], "header");
  if (value.kind !== "open" || value.schema !== 1) {
    throw new Error("missing schema 1 opening");
  }
  return { event: token(value.event, "event"), issuer: token(value.issuer, "issuer"),
    edition: token(value.edition, "edition") };
}

function action(value: Record<string, unknown>, evidence: Evidence): Command {
  const fields = ["kind", "id", "division", "at", "version"];
  const id = token(value.id, "entrant");
  const division = token(value.division, "division");
  const at = count(value.at, "action time", 0, MAX_MINUTE);
  const version = count(value.version, "entry version", 1, 10000);
  const common = { id, division, at, version, evidence };
  if (value.kind === "withdraw") {
    permitted(value, fields, "withdrawal");
    return { action: "withdraw", ...common };
  }
  if (value.kind !== "enter") {
    throw new Error("unknown entry command");
  }
  permitted(value, [...fields,"name","lane","rank","citation"], "entry");
  const track = lane(value.lane);
  const citation = value.citation === null ? null : token(value.citation, "citation");
  if ((track === "direct") !== (citation === null)) {
    throw new Error("only non-direct entries require a citation");
  }
  return { action: "enter", name: label(value.name, "entrant name"), lane: track,
    rank: count(value.rank, "rank", 1, 100_000), citation, ...common };
}

export class FileAdmission {
  private readonly reader: RecordReader;
  private readonly body = createHash("sha256");
  private readonly source = createHash("sha256");
  private readonly commands: Command[] = [];
  private readonly quals: QualRecord[] = [];
  private readonly faults: InputFile["faults"] = [];
  private first = true;
  private head: Header | null = null;
  private closed = false;
  private size = 0;
  private records = 0;
  private final: InputFile | undefined;

  constructor(private readonly fileName: string) {
    this.reader = new RecordReader(event => this.accept(event));
  }

  private fault(code: string, evidence?: Evidence, error?: unknown): void {
    if (this.faults.length === 4096) throw new Error("too many errors in source");
    this.faults.push(error instanceof Error ? { code, evidence, message: error.message } : { code, evidence });
  }

  private accept(event: RecordEvent): void {
    const first = this.first;
    this.first = false;
    const proof = { name: this.fileName, ...event.span };
    if (event.kind === "invalid") {
      this.fault(event.code, proof);
      return;
    }
    if (this.closed) {
      this.fault("after_end", proof);
      return;
    }
    try {
      const value = shape(event.json, "record");
      if (first) {
        this.head = header(value);
      } else if (value.kind === "close") {
        this.finishBody(value, proof);
      } else {
        this.records++;
        if (this.records > MAX_COMMANDS) {
          throw new Error("too many commands");
        }
        this.body.update(event.payload);
        if (isQualRecordKind(value.kind)) {
          this.quals.push(qualRecord(value, proof));
        } else {
          this.commands.push(action(value, proof));
        }
      }
    } catch (error) {
      this.fault("schema", proof, error);
    }
  }

  private finishBody(value: Record<string, unknown>, proof: Evidence): void {
    this.closed = true;
    permitted(value, ["kind","count","body"], "close");
    if (value.count !== this.records) {
      this.fault("count", proof);
    }
    if (value.body !== this.body.digest("hex")) {
      this.fault("body", proof);
    }
  }

  push(bytes: Buffer): void {
    if (this.final) throw new Error("input file closed");
    this.reader.push(bytes);
    this.source.update(bytes);
    this.size += bytes.length;
  }

  finish(): InputFile {
    if (this.final) return this.final;
    this.reader.finish();
    if (!this.closed) this.fault("missing_close");
    if (!this.head) this.fault("missing_header");
    return this.final = {
      name: this.fileName, header: this.head, commands: this.commands, quals: this.quals,
      faults: this.faults,
      size: this.size, hash: this.source.digest("hex"), complete: this.faults.length === 0,
    };
  }
}

export function makeFile(id: Header, lines: unknown[]): Buffer {
  if (lines.length > MAX_COMMANDS) throw new Error("too many commands");
  const head = frame({ kind: "open", schema: 1, ...id });
  const body = createHash("sha256");
  let size = head.length;
  const entries = lines.map(line => {
    const wrapped = frame(line);
    size += wrapped.length;
    if (size > 47 * 1024 * 1024) throw new Error("file is too large");
    body.update(wrapped.subarray(wrapped.indexOf(58) + 1, -1));
    return wrapped;
  });
  const tail = frame({ kind: "close", count: entries.length, body: body.digest("hex") });
  const bytes = Buffer.concat([head, ...entries, tail]);
  const admissions = new FileAdmission("new");
  admissions.push(bytes);
  const result = admissions.finish();
  if (!result.complete) {
    throw new Error("fixture is invalid: " + result.faults.map(f => f.message ?? f.code).join("; "));
  }
  return bytes;
}

export async function readFileAtWidth(name: string, path: string, width: number): Promise<InputFile> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(48 * 1024 * 1024)) {
      throw new Error("expected a regular file within the input limit");
    }
    const admission = new FileAdmission(name);
    for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: width })) {
      admission.push(bytes as Buffer);
    }
    const report = admission.finish();
    const after = await handle.stat({ bigint: true });
    if (BigInt(report.size) !== before.size || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("source changed while reading: " + name);
    }
    return report;
  } finally {
    await handle.close();
  }
}
