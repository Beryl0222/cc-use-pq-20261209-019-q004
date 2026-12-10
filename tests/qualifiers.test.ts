import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checksum } from "../src/wire/netstring.js";
import { FileAdmission, makeFile } from "../src/wire/edition-file.js";
import { readRules } from "../src/field/rules.js";
import { inspect, issue } from "../src/editions/snapshot.js";
import { verify } from "../src/editions/audit.js";
import { drawNotice } from "../src/editions/draw.js";

const EVENT = "SongbaiCup";

type Raw = Record<string, unknown>;

function entry(id: string, rank: number, extra: Raw = {}): Raw {
  return {
    kind: "enter", id, division: "main", name: id, lane: "direct",
    rank, version: 1, at: 45, citation: null, ...extra,
  };
}

function special(id: string, rank: number, lane: "protected" | "invite", extra: Raw = {}): Raw {
  return entry(id, rank, { lane, citation: "Proof_" + id, ...extra });
}

function qual(extra: Raw = {}): Raw {
  return { kind: "qualify", match: "Q1", winner: "Aspen", version: 1, at: 95, ...extra };
}

function rulesRaw(qualifiers: Raw[] = [{ id: "Q1", division: "main", seat: 8, deadline: 120 }], extra: Raw = {}): Raw {
  return {
    event: EVENT,
    issuers: ["North", "Tide"],
    divisions: [
      { id: "main", slots: 8, protectedSlots: 2, inviteSlots: 1, opens: 10, closes: 100 },
      { id: "west", slots: 4, protectedSlots: 0, inviteSlots: 0, opens: 10, closes: 80 },
    ],
    qualifiers,
    ...extra,
  };
}

function bytes(issuer: string, edition: string, rows: Raw[]): Buffer {
  return makeFile({ event: EVENT, issuer, edition }, rows);
}

function readDoc(name: string, data: Buffer, width = data.length) {
  const admission = new FileAdmission(name);
  for (let offset = 0; offset < data.length; offset += width) {
    admission.push(data.subarray(offset, offset + width));
  }
  return admission.finish();
}

function mainFieldRows(): Raw[] {
  return [
    entry("Aspen", 5), entry("Elm", 6), entry("Oak", 7), entry("Birch", 8),
    entry("Yew", 10), entry("Maple", 11), entry("Alder", 12), entry("Pine", 17),
    special("Reed", 12, "protected"), special("Flax", 14, "protected"), special("Ivy", 15, "protected"),
  ];
}

function tideRows(): Raw[] {
  return [
    special("Fennel", 6, "invite"), special("Thyme", 10, "invite"),
    entry("Aster", 5, { division: "west", at: 18 }),
    entry("Daisy", 18, { division: "west", at: 18 }),
  ];
}

function scenarioDocs(width = 65536, qualRows: Raw[] | Raw = qual(), includeQual = true) {
  const docs = [
    readDoc("northern", bytes("North", "Uno", mainFieldRows()), width),
    readDoc("coastal", bytes("Tide", "Uno", tideRows()), width),
  ];
  if (includeQual) {
    const rows = Array.isArray(qualRows) ? qualRows : [qualRows];
    docs.push(readDoc("quals", bytes("North", "Quals", rows), width));
  }
  return docs;
}

function snapshotState(report: ReturnType<typeof inspect>) {
  return {
    lists: report.lists.map(list => ({
      division: list.division,
      seats: list.seats.map(seat => ({
        number: seat.number, origin: seat.origin, id: seat.id,
        qualifier: seat.qualifier ? {
          match: seat.qualifier.match, state: seat.qualifier.state,
          version: seat.qualifier.version, at: seat.qualifier.at,
          reason: seat.qualifier.reason, convertedBy: seat.qualifier.convertedBy,
          evidence: seat.qualifier.evidence ? {
            name: seat.qualifier.evidence.name, from: seat.qualifier.evidence.from,
            to: seat.qualifier.evidence.to, sha256: seat.qualifier.evidence.sha256,
          } : null,
        } : null,
      })),
      reserves: list.reserves.map(r => ({ position: r.position, origin: r.origin, id: r.entry.id })),
    })),
    draw: report.draw,
    qualifiers: report.qualifiers,
    cutoff: report.cutoff,
  };
}

test("rules reserve numbered seats for named qualifier matches with per-match deadline", () => {
  const rules = readRules(rulesRaw());
  assert.deepEqual(rules.qualifiers, [{ id: "Q1", division: "main", seat: 8, deadline: 120 }]);

  // 嵌在组内的资格配置与别名同样可解析。
  const embedded = readRules({
    event: EVENT, issuers: ["North"],
    divisions: [{
      id: "cup", slots: 4, protectedSlots: 0, inviteSlots: 0, opens: 0, closes: 50,
      qualifiers: [{ match: "Q2", position: 4, confirmDeadline: 80 }],
    }],
  });
  assert.deepEqual(embedded.qualifiers, [{ id: "Q2", division: "cup", seat: 4, deadline: 80 }]);

  assert.throws(() => readRules(rulesRaw([{ id: "Q", division: "nope", seat: 1, deadline: 1 }])), /unknown division/);
  assert.throws(() => readRules(rulesRaw([{ id: "Q", division: "main", seat: 9, deadline: 1 }])), /exceeds/);
  assert.throws(() => readRules(rulesRaw([
    { id: "Q1", division: "main", seat: 8, deadline: 120 },
    { id: "Q2", division: "main", seat: 8, deadline: 130 },
  ])), /repeated qualifier/);
  assert.throws(() => readRules(rulesRaw([{ id: "Q1", division: "main", seat: 8, deadline: 9999 }])), /deadline/);
  assert.throws(() => readRules({ ...rulesRaw(), undocumented: 1 }), /unknown field/);
});

test("qualification results are sealed length records with match, winner, version and arrival", () => {
  const data = bytes("North", "Quals", [qual()]);
  const doc = readDoc("quals", data);
  assert.equal(doc.complete, true);
  assert.equal(doc.quals.length, 1);
  const record = doc.quals[0]!;
  assert.equal(record.match, "Q1");
  assert.equal(record.winner, "Aspen");
  assert.equal(record.version, 1);
  assert.equal(record.at, 95);
  assert.equal(checksum(data.subarray(record.evidence.from, record.evidence.to)), record.evidence.sha256);
});

test("different read widths yield identical positions, reserves and first-round draws", () => {
  const baseline = snapshotState(inspect(rulesRaw(), scenarioDocs(65536), 130));
  for (const width of [1, 2, 3, 5, 13, 64, 4096]) {
    const report = inspect(rulesRaw(), scenarioDocs(width), 130);
    assert.deepEqual(snapshotState(report), baseline, "width " + width);
  }
  // 输入文件顺序反转也不改变办理结果。
  const reversed = inspect(rulesRaw(), scenarioDocs(7).reverse(), 130);
  assert.deepEqual(snapshotState(reversed), baseline);
});

test("within the confirmation period the qual seat is pending and the opponent is no bye", () => {
  const report = inspect(rulesRaw(), scenarioDocs(), 100);
  const position = report.qualifiers.positions[0]!;
  assert.equal(position.state, "pending");
  assert.equal(position.winner, null);
  const main = report.lists[0]!;
  const seat8 = main.seats.find(s => s.number === 8)!;
  assert.equal(seat8.entry, null);
  assert.equal(seat8.origin, "qualifier");
  assert.equal(seat8.qualifier?.state, "pending");
  assert.equal(main.filled, 7);
  // 普通候补没有被填进预留位。
  assert.deepEqual(main.reserves.map(r => r.entry.id), ["Yew", "Maple", "Alder", "Pine", "Ivy", "Thyme"]);
  const firstMatch = report.draw[0]!;
  assert.equal(firstMatch.position, 1);
  assert.equal(firstMatch.home, 1);
  assert.equal(firstMatch.away, 8);
  assert.equal(firstMatch.homeEntrant, "Aspen");
  assert.equal(firstMatch.awayEntrant, null);
  assert.equal(firstMatch.state, "pending");
  assert.equal(firstMatch.advances, null);
  assert.deepEqual(firstMatch.qualifier, { match: "Q1", state: "pending" });
  const notice = drawNotice(report.draw[0]!);
  assert.match(notice, /Q1/);
  assert.match(notice, /待定/);
  assert.doesNotMatch(notice, /轮空晋级/);
  // 截止前一分钟仍在确认期。
  assert.equal(inspect(rulesRaw(), scenarioDocs(), 119).qualifiers.positions[0]!.state, "pending");
});

test("on-time winner at the deadline takes the reserved seat and releases a held ordinary seat", () => {
  const atDeadline = inspect(rulesRaw(), scenarioDocs(), 120);
  const position = atDeadline.qualifiers.positions[0]!;
  assert.equal(position.state, "confirmed");
  assert.equal(position.winner, "Aspen");
  assert.equal(position.version, 1);
  assert.equal(position.arrivedAt, 95);
  assert.ok(position.basis?.evidence.sha256);

  const report = inspect(rulesRaw(), scenarioDocs(), 130);
  const main = report.lists[0]!;
  const byNumber = new Map(main.seats.map(s => [s.number, s]));
  // Aspen 原占 1 号普通席位（direct 排序第一），释放后由第一位 direct 候补 Yew 递补。
  assert.equal(byNumber.get(1)!.id, "Yew");
  assert.equal(byNumber.get(1)!.origin, "direct");
  assert.equal(byNumber.get(8)!.id, "Aspen");
  assert.equal(byNumber.get(8)!.origin, "qualifier");
  assert.equal(byNumber.get(8)!.qualifier?.state, "confirmed");
  assert.equal(byNumber.get(8)!.qualifier?.evidence?.name, "quals");
  assert.deepEqual(main.reserves.map(r => r.entry.id), ["Maple", "Alder", "Pine", "Ivy", "Thyme"]);
  // 首轮对阵按固定编号重算：1 号（递补者 Yew）对 8 号（资格胜者 Aspen）为正常对阵。
  const first = report.draw[0]!;
  assert.equal(first.state, "contest");
  assert.deepEqual([first.homeEntrant, first.awayEntrant], ["Yew", "Aspen"]);
});

test("a qualifier winner drawn from reserves leaves the reserve pool without cascading promotion", () => {
  const raw = {
    event: EVENT, issuers: ["North"],
    divisions: [{ id: "cup", slots: 4, protectedSlots: 0, inviteSlots: 0, opens: 0, closes: 50 }],
    qualifiers: [{ id: "Q", division: "cup", seat: 4, deadline: 80 }],
  };
  const rows = [entry("A", 1, { division: "cup" }), entry("B", 2, { division: "cup" }),
    entry("C", 3, { division: "cup" }), entry("D", 4, { division: "cup" })];
  const docs = [
    readDoc("n", bytes("North", "Base", rows)),
    readDoc("q", bytes("North", "Qual", [qual({ division: "cup", match: "Q", winner: "D", at: 60 })])),
  ];
  const report = inspect(raw, docs, 90);
  const list = report.lists[0]!;
  assert.deepEqual(list.seats.map(s => [s.number, s.id, s.origin]), [
    [1, "A", "direct"], [2, "B", "direct"], [3, "C", "direct"], [4, "D", "qualifier"],
  ]);
  assert.deepEqual(list.reserves.map(r => r.entry.id), []);
  assert.equal(report.draw[0]!.state, "contest");
  assert.deepEqual([report.draw[0]!.homeEntrant, report.draw[0]!.awayEntrant], ["A", "D"]);
});

test("a protected-seat winner releases the seat and the same-lane reserve fills it", () => {
  const raw = {
    event: EVENT, issuers: ["North"],
    divisions: [{ id: "cup", slots: 8, protectedSlots: 2, inviteSlots: 0, opens: 0, closes: 50 }],
    qualifiers: [{ id: "Q", division: "cup", seat: 8, deadline: 120 }],
  };
  const rows = [
    entry("D1", 1, { division: "cup" }), entry("D2", 2, { division: "cup" }),
    entry("D3", 3, { division: "cup" }), entry("D4", 4, { division: "cup" }),
    entry("D5", 5, { division: "cup" }),
    special("Reed", 12, "protected", { division: "cup" }),
    special("Flax", 14, "protected", { division: "cup" }),
    special("Ivy", 15, "protected", { division: "cup" }),
  ];
  const docs = [
    readDoc("n", bytes("North", "Base", rows)),
    readDoc("q", bytes("North", "Qual", [qual({ division: "cup", match: "Q", winner: "Reed", at: 95 })])),
  ];
  const report = inspect(raw, docs, 130);
  const seats = new Map(report.lists[0]!.seats.map(s => [s.number, s]));
  assert.equal(seats.get(6)!.id, "Ivy");
  assert.equal(seats.get(6)!.origin, "protected");
  assert.equal(seats.get(6)!.entry?.lane, "protected");
  assert.equal(seats.get(8)!.id, "Reed");
  assert.equal(seats.get(8)!.origin, "qualifier");
  assert.equal(report.lists[0]!.reserves.length, 0);
});

test("after the deadline an unconfirmed qual seat uses ordinary reserves, then becomes a real bye vacancy", () => {
  const raw = {
    event: EVENT, issuers: ["North"],
    divisions: [{ id: "cup", slots: 4, protectedSlots: 0, inviteSlots: 0, opens: 0, closes: 50 }],
    qualifiers: [{ id: "Q", division: "cup", seat: 4, deadline: 80 }],
  };
  // 只有三位普通报名：预留 4 号后普通编号 1..3 全满，没有候补。
  const noReserve = [
    readDoc("n", bytes("North", "Base", [
      entry("A", 1, { division: "cup" }), entry("B", 2, { division: "cup" }), entry("C", 3, { division: "cup" }),
    ])),
  ];
  const pending = inspect(raw, noReserve, 70);
  // seedOrder(4) = [1,4,2,3]：预留的 4 号位与 1 号位（A）同在首场。
  assert.equal(pending.draw[0]!.state, "pending");
  assert.equal(pending.draw[0]!.homeEntrant, "A");
  assert.equal(pending.draw[0]!.awayEntrant, null);
  assert.equal(pending.draw[0]!.advances, null);
  const expired = inspect(raw, noReserve, 90);
  const seat4 = expired.lists[0]!.seats.find(s => s.number === 4)!;
  assert.equal(seat4.entry, null);
  assert.equal(seat4.qualifier?.state, "expired");
  assert.equal(seat4.qualifier?.convertedBy, null);
  // 没有候补时，4 号真正留空，对面的 A 才显示轮空晋级。
  assert.equal(expired.draw[0]!.state, "advance");
  assert.equal(expired.draw[0]!.advances, "A");
  assert.equal(expired.draw[0]!.qualifier, null);
  // 另一场 2 对 3 始终是正常对阵。
  assert.deepEqual([expired.draw[1]!.homeEntrant, expired.draw[1]!.awayEntrant], ["B", "C"]);

  // 多出一位 direct 候补 D：逾期位置转普通候补，D 上 4 号，首场恢复 contest。
  const withReserve = [
    readDoc("n", bytes("North", "Base", [
      entry("A", 1, { division: "cup" }), entry("B", 2, { division: "cup" }),
      entry("C", 3, { division: "cup" }), entry("D", 4, { division: "cup" }),
    ])),
  ];
  const converted = inspect(raw, withReserve, 90);
  const convertedSeat4 = converted.lists[0]!.seats.find(s => s.number === 4)!;
  assert.equal(convertedSeat4.id, "D");
  assert.equal(convertedSeat4.qualifier?.state, "expired");
  assert.equal(convertedSeat4.qualifier?.convertedBy, "D");
  assert.equal(converted.draw[0]!.state, "contest");
  assert.deepEqual([converted.draw[0]!.homeEntrant, converted.draw[0]!.awayEntrant], ["A", "D"]);
});

test("late, wrong-group, unknown-match and unknown-winner results carry queryable reasons", () => {
  const raw = rulesRaw([
    { id: "Q1", division: "main", seat: 8, deadline: 120 },
    { id: "Q2", division: "west", seat: 4, deadline: 90 },
  ]);
  const docs = [
    readDoc("northern", bytes("North", "Uno", mainFieldRows())),
    readDoc("coastal", bytes("Tide", "Uno", tideRows())),
    readDoc("bad", bytes("North", "QualBad", [
      qual({ match: "Q1", winner: "Aspen", version: 1, at: 130 }),                 // 超时
      qual({ match: "Q1", division: "west", winner: "Aster", version: 2, at: 90 }), // 不合组
      qual({ match: "Q9", winner: "Aspen", version: 1, at: 90 }),                 // 场号未配置
      qual({ match: "Q2", division: "west", winner: "Ghost", version: 1, at: 80 }), // 胜者无报名
      qual({ match: "Q2", division: "west", winner: "Aster", version: 2, at: 80 }), // 有效
    ])),
  ];
  const report = inspect(raw, docs, 200);
  const byKey = new Map(report.qualifiers.outcomes.map(o => [`${o.match}/${o.version}`, o]));
  assert.equal(byKey.get("Q1/1")!.status, "late");
  assert.equal(byKey.get("Q1/2")!.status, "wrong_group");
  assert.equal(byKey.get("Q9/1")!.status, "unknown_match");
  assert.equal(byKey.get("Q2/1")!.status, "winner_unknown");
  assert.equal(byKey.get("Q2/2")!.status, "received");
  const q1 = report.qualifiers.positions.find(p => p.match === "Q1")!;
  assert.equal(q1.state, "expired");
  assert.equal(q1.reason, "late");
  const q2 = report.qualifiers.positions.find(p => p.match === "Q2")!;
  assert.equal(q2.state, "confirmed");
  assert.equal(q2.winner, "Aster");
  assert.ok(report.qualifiers.issues.some(i => i.reason === "late" && i.count === 1));
  assert.ok(report.qualifiers.issues.some(i => i.reason === "wrong_group"));
  // 可明确归因的业务拒绝不阻止无争议材料签发。
  assert.equal(report.register.ready, true);
  assert.equal(report.qualifiers.blocked, false);
  assert.doesNotThrow(() => issue(report, "WithReasons", 200));
});

test("same version with two different results is a conflict left to the operator and blocks issue", () => {
  const withinOneFile = scenarioDocs(65536, [
    qual({ winner: "Aspen", version: 1, at: 90 }),
    qual({ winner: "Elm", version: 1, at: 91 }),
  ]);
  const report = inspect(rulesRaw(), withinOneFile, 130);
  assert.equal(report.qualifiers.blocked, true);
  assert.equal(report.qualifiers.positions[0]!.state, "conflict");
  assert.equal(report.qualifiers.positions[0]!.reason, "conflict");
  assert.deepEqual(report.qualifiers.outcomes.map(o => o.status), ["conflict", "conflict"]);
  assert.ok(report.qualifiers.issues.some(i => i.reason === "conflict" && i.count === 2));
  // 冲突位仍按待定类处理，不产生轮空。
  assert.equal(report.draw[0]!.state, "pending");
  assert.equal(report.draw[0]!.advances, null);
  assert.throws(() => issue(report, "Conflict", 130), /cannot be issued/);

  // 同版本相同结果（重复送达）不是冲突。
  const duplicated = scenarioDocs(65536, [
    qual({ winner: "Aspen", version: 1, at: 90 }),
    qual({ winner: "Aspen", version: 1, at: 90 }),
  ]);
  const dupReport = inspect(rulesRaw(), duplicated, 130);
  assert.equal(dupReport.qualifiers.blocked, false);
  assert.equal(dupReport.qualifiers.positions[0]!.state, "confirmed");

  // 冲突也可能跨两份不同版次原件出现。
  const crossDocs = [
    readDoc("northern", bytes("North", "Uno", mainFieldRows())),
    readDoc("coastal", bytes("Tide", "Uno", tideRows())),
    readDoc("qa", bytes("North", "QualA", [qual({ winner: "Aspen", version: 1, at: 90 })])),
    readDoc("qb", bytes("North", "QualB", [qual({ winner: "Oak", version: 1, at: 92 })])),
  ];
  assert.equal(inspect(rulesRaw(), crossDocs, 130).qualifiers.blocked, true);
});

test("results are received only from complete sealed originals", () => {
  const valid = qual();
  const sealed = bytes("North", "Quals", [valid]);
  const truncated = readDoc("quals", sealed.subarray(0, sealed.length - 6), 1);
  assert.equal(truncated.complete, false);
  const docs = [
    readDoc("northern", bytes("North", "Uno", mainFieldRows())),
    readDoc("coastal", bytes("Tide", "Uno", tideRows())),
    truncated,
  ];
  const report = inspect(rulesRaw(), docs, 130);
  const source = report.register.sources.find(s => s.name === "quals")!;
  assert.equal(source.state, "unclosed");
  assert.equal(report.register.ready, false);
  // 未完整封签的资格结果整份不接收：没有任何资格 outcome，截点后该位只能逾期。
  assert.equal(report.qualifiers.outcomes.length, 0);
  assert.equal(report.qualifiers.positions[0]!.state, "expired");
  assert.equal(report.qualifiers.positions[0]!.reason, "no_result");
  assert.throws(() => issue(report, "Broken", 130), /cannot be issued/);

  // 封签摘要被改坏同样整份不可接收：改动 close 中 body 摘要的最后一个十六进制位。
  const tampered = Buffer.from(sealed);
  const digestByte = tampered.length - 4;
  tampered[digestByte] = tampered[digestByte] === 0x30 ? 0x31 : 0x30;
  const badSeal = readDoc("quals", tampered, 3);
  assert.equal(badSeal.complete, false);
  assert.ok(badSeal.faults.some(f => f.code === "body" || f.code === "count"));
});

test("issued archives record the qual basis and later results cannot rewrite an old archive", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pq-qual-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rules = rulesRaw();
  await writeFile(join(dir, "rules.json"), JSON.stringify(rules));
  await writeFile(join(dir, "north.bin"), bytes("North", "Uno", mainFieldRows()));
  await writeFile(join(dir, "tide.bin"), bytes("Tide", "Uno", tideRows()));
  const manifest1 = join(dir, "manifest1.json");
  await writeFile(manifest1, JSON.stringify({ files: [
    { name: "northern", file: "north.bin" }, { name: "coastal", file: "tide.bin" },
  ] }));

  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const runJson = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" }));
  const runSync = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  // 初版在 100 分签发：资格截止 120 未到，Q1 待定。
  const chain1 = join(dir, "chain1.json");
  const opened = runJson("issue", "--rules", join(dir, "rules.json"), "--sources", manifest1,
    "--width", "1", "--name", "Opening", "--minute", "100", "--out", chain1);
  assert.match(opened.digest, /^[0-9a-f]{64}$/);
  const earlyChain = JSON.parse(await readFile(chain1, "utf8"));
  assert.equal(earlyChain.releases[0].sheet.qualifiers[0].state, "pending");
  assert.equal(earlyChain.releases[0].sheet.draw[0].state, "pending");

  // 后续补到的资格结果文件（记录到达 110，晚于旧档案截点 100）进入新清单。
  await writeFile(join(dir, "qual.bin"), bytes("North", "Quals", [qual({ at: 110 })]));
  const manifest2 = join(dir, "manifest2.json");
  await writeFile(manifest2, JSON.stringify({ files: [
    { name: "northern", file: "north.bin" },
    { name: "coastal", file: "tide.bin" },
    { name: "quals", file: "qual.bin" },
  ] }));

  // 用新清单复算旧档案：来源范围 + 截点双重隔离，旧档案仍逐字段吻合。
  const verifiedOld = runJson("verify", "--chain", chain1, "--sources", manifest2, "--width", "5");
  assert.equal(verifiedOld.verified, true);
  assert.equal(verifiedOld.checks.length, 1);

  // 预览在旧截点仍是待定；在 130 截点确认 Aspen。
  const previewEarly = runJson("preview", "--rules", join(dir, "rules.json"), "--sources", manifest2,
    "--width", "2", "--minute", "100");
  assert.equal(previewEarly.qualifiers.positions[0].state, "pending");
  assert.equal(previewEarly.report.draw[0].state, "pending");
  const previewLate = runJson("preview", "--rules", join(dir, "rules.json"), "--sources", manifest2,
    "--width", "2", "--minute", "130");
  assert.equal(previewLate.qualifiers.positions[0].state, "confirmed");
  assert.equal(previewLate.qualifiers.positions[0].winner, "Aspen");

  // 130 分签发含最终资格依据的新档案并可复算。
  const chain2 = join(dir, "chain2.json");
  runJson("issue", "--rules", join(dir, "rules.json"), "--sources", manifest2,
    "--name", "Final", "--minute", "130", "--out", chain2);
  const verifiedNew = runJson("verify", "--chain", chain2, "--sources", manifest2, "--width", "13");
  assert.equal(verifiedNew.verified, true);
  const finalChain = JSON.parse(await readFile(chain2, "utf8"));
  const basis = finalChain.releases[0].sheet.qualifiers[0];
  assert.equal(basis.state, "confirmed");
  assert.equal(basis.winner, "Aspen");
  assert.equal(basis.version, 1);
  assert.equal(basis.at, 110);
  assert.equal(basis.evidence.name, "quals");
  assert.match(basis.evidence.sha256, /^[0-9a-f]{64}$/);

  // trace 能查到胜者的资格结果与当前资格位。
  const traced = runJson("trace", "--rules", join(dir, "rules.json"), "--sources", manifest2,
    "--entrant", "Aspen", "--division", "main", "--minute", "130");
  assert.equal(traced.current.number, 8);
  assert.equal(traced.current.placement, "seat");
  assert.equal(traced.current.qualifier.match, "Q1");
  assert.equal(traced.qualResults.length, 1);
  assert.equal(traced.qualResults[0].status, "received");

  // original 同时核对胜者报名记录与资格结果原件字节范围。
  const cited = runJson("original", "--chain", chain2, "--sources", manifest2,
    "--name", "Final", "--division", "main", "--seat", "8");
  assert.equal(cited.record.id, "Aspen");
  assert.equal(cited.qualifier.match, "Q1");
  assert.equal(cited.qualifier.record.winner, "Aspen");
  assert.equal(cited.qualifier.source.name, "quals");

  // qualifiers 查询命令输出同一结算报告。
  const queried = runJson("qualifiers", "--rules", join(dir, "rules.json"), "--sources", manifest2,
    "--minute", "130");
  assert.equal(queried.positions[0].state, "confirmed");

  // 冲突材料下 preview 输出诊断并以 2 退出。
  await writeFile(join(dir, "conflict.bin"), bytes("North", "QualConflict", [
    qual({ winner: "Aspen", version: 7, at: 120 }),
    qual({ winner: "Elm", version: 7, at: 121 }),
  ]));
  const manifest3 = join(dir, "manifest3.json");
  await writeFile(manifest3, JSON.stringify({ files: [
    { name: "northern", file: "north.bin" },
    { name: "coastal", file: "tide.bin" },
    { name: "conflict", file: "conflict.bin" },
  ] }));
  const conflictRun = runSync("preview", "--rules", join(dir, "rules.json"), "--sources", manifest3,
    "--minute", "130");
  assert.equal(conflictRun.status, 2);
  const conflictJson = JSON.parse(conflictRun.stdout);
  assert.equal(conflictJson.qualifiers.blocked, true);
  assert.ok(conflictJson.issues.some((i: Raw) => i.reason === "conflict"));
});
