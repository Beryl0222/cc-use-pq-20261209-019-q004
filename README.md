# 松柏杯正赛与递补工作台

松柏杯是一场虚构网球赛。这个工作台用赛事工作人员交接的原始记录重建报名、正赛名单和首轮对阵。它只使用本地合成数据。所有分钟数都以同一赛务日的开始为零点。

## 运行

需要 Node.js 22 或更新版本。安装锁定依赖用 npm ci。npm test 编译项目并运行测试，npm run acceptance 用一个临时目录办理初版和递补名单、分片复算并对照原件。npm run build 后可用 npm run desk -- <操作> 调用工作台。

## 原件和规则

赛务规则是 JSON 对象，包含 event、issuers 和 divisions。每组独立设置 id、slots、protectedSlots、inviteSlots、opens 和 closes。slots 为 2 至 128 之间的二次幂。受保护与外卡名额之和须小于总席位。报名窗口包含 opens，排除 closes。

规则还可用顶层 `qualifiers` 数组把指定编号的对阵位置留给指定资格场，每项为 `{ id, division, seat, deadline }`：`id` 是资格场号（结果记录按它归场），`division` 是所属组，`seat` 是该组 1..slots 中被预留的固定编号，`deadline` 是该场的确认截止分钟（同一赛务日零点起，0..1440）。同组内场号唯一、`division+seat` 不得重复，seat 不得超出该组 slots。资格配置也允许嵌在单个 division 对象的 `qualifiers` 数组里（此时省略 division）；解析同时接受 `match/matchId`、`position/slot`、`confirmDeadline/deadlineMinute` 等近义键名。

清单 JSON 的 files 数组每项给出唯一的短标签 name 和相对清单目录的 file 路径。保留标签、原件和清单，以便查回签发时引用的字节。可用 --width 改变读块字节数，默认 65536。每条记录由十进制 UTF-8 字节长度、冒号、JSON 内容与一个逗号组成，记录之间无换行或空格。头为 kind=open、schema=1 和 event、issuer、edition。尾为 kind=close、count 和 body，后者是全部业务记录 JSON 内容字节拼接后的 SHA-256 十六进制摘要。测试的 material.ts 包含合成样本和用 makeFile 生成原件的例子。

报名 kind=enter 的字段为 id、division、version、at、name、lane、rank 和 citation。lane 为 direct、protected 或 invite。普通报名的 citation 是 null，其余通道必须附编号。撤回 kind=withdraw 只有 id、division、version 和 at。当前编号按组和报名人递增，原经办方保有更正权。同一个引用编号不能被另一份报名占用。摘要损坏、尾部截断、来源版本竞争及相同版本的冲突应交给经办人处理，影响正式签发。可明确归因的业务拒绝，例如在截止分钟提交更正，会出现在预览里，其他无争议报名仍可使用。

资格场结果沿用同一种长度记录（`十进制字节长度:JSON,`），可与报名记录混在同一原件流，也可放在清单内的独立原件中；记录 kind 取 `qualify`（亦接受 `qual`、`qualification`、`qualifier` 等同义值），语义字段为场号 `match`、胜者的已有报名编号 `winner`（亦可写作 `id`/`winnerId`）、结果版本 `version` 和到达分钟 `at`，可选 `division` 用于显式标明组别。资格结果同样只在原件完整封签（open 头、count 与 body 摘要全部核对无误、无解析故障）且来源属于本赛事 issuers 时接收；未封签或竞争隔离的原件中的资格记录整份不参与办理。

## 签发与递补

| 操作 | 参数与结果 |
| --- | --- |
| preview | --rules 与 --sources，可选 --minute（办理截点，缺省为赛务日结束 1440；亦接受 --cutoff/--at）。查看可签发状态、全部来源、未接收原因、资格位结算、初始分组与对阵。 |
| trace | --rules、--sources、--entrant 与 --division，可选 --minute。查看报名版本、旧原件范围、当前席位或候补位置，以及该编号相关的资格结果。 |
| qualifiers | --rules 与 --sources，可选 --minute。只输出每场资格位的截点状态、逐条结果原因与冲突汇总（别名 qual、qualifier）。 |
| issue | --rules、--sources、--name、--minute 与 --out。生成一份新的初版档案，输出路径必须不存在；档案按 --minute 这个截点结算资格位。 |
| withdraw | --chain、--sources、--withdrawals、--name、--minute 与 --out。先按原件复算上一份档案，再签发包含新版本的独立文件。 |
| verify | --chain 与 --sources。逐份重建档案并报告首个不合的字段路径；旧档案只按其 sheet.sources 记录的原件清单与该份档案的 minute 截点复算。 |
| compare | --chain、--from 与 --to。列出两个签发版本之间的席位人员和对阵变化。 |
| credits | --chain、--name 与 --division。列出当前已占用席位的来源摘要、记录范围与入围通道。 |
| original | --chain、--sources、--name、--division 与 --seat。按原件摘要及记录字节范围核对席位对应的报名记录；资格胜者席位还会额外核对其资格结果记录的字节范围。 |

初版必须等全部组的窗口关闭后签发。各通道按更好的排名、更早的报名分钟、再按编号排序。保护与外卡通道实收人数少于其上限时，剩余名额转给普通通道。尚未填补的普通席位保留空位。对阵位置依编号固定。只有一位参赛者的对阵显示轮空晋级。

递补通知的 JSON 为对象数组，每项包含 division、id、reference 和 minute；整组通知晚于上一份签发，且须在拟签发的分钟前到达。递补先选原通道第一位仍可用的候补，再选普通候补。同一批也要退赛的候补不能在中途上位。无可用人时相应位置空出。新版本保留原有席位号并重新计算受影响对阵。历史档案的摘要是材料核对值，组织方应另行保存最初收到的档案和赛务规则。

## 资格赛位与截点复算

资格赛结束晚于正赛名单预览，因此资格位按办理截点（preview/issue 的 minute）分四种状态结算：

- `pending`：截点仍早于该场 `deadline`。预留编号保持空席并带资格标记，普通候补不得填入；首轮对阵中该位所在比赛显示为 `pending`（JSON 的 match.state 为 `"pending"`、`advances` 为 null），对面参赛者不会被显示为轮空晋级。
- `confirmed`：截点已到截止，且存在到达分钟不晚于截止、组别与胜者报名均有效的结果。同一 `match+version` 内容一致的重复送达取最高版本并以证据范围最前的记录为档案依据；按时收到的有效胜者取得预留编号。
- `conflict`：同一 `match+version` 出现两个不同胜者（或不同组别）。系统不选择任何一方，位置保持冲突标记，preview/qualifiers 输出 `conflict` 原因并以 2 退出，issue 拒绝签发，冲突留给经办方。
- `expired`：截点已过截止但没有有效结果（无记录、全部超时、不合组、胜者无报名等）。该资格位才转用普通（direct）候补，按候补排名取第一位仍可用者；若没有普通候补，预留位留下真正的空席，此后首轮对阵才按既有规则把对面参赛者显示为轮空晋级。

胜者若在普通分配中已占有席位，确认时释放其原席位，并按该席位原通道优先、普通候补兜底的既有递补规则补人；胜者本身是候补时直接离开候补池。同一批资格胜者不会在递补途中被选为补位者。超时（`late`）、记录组别与配置不符（`wrong_group`）、场号未配置（`unknown_match`）、胜者编号不在该组有效报名中（`winner_unknown`/`winner_inactive`）都是可查询的业务原因，出现在 `qualifiers.outcomes`、`qualifiers.issues` 与 preview 的 `issues` 中；这类可归因拒绝不影响其他无争议材料签发。

同一份原件无论用多大的 `--width` 分块读取，报名位置、候补顺序、资格结算与首轮结果都逐字段一致（证据范围始终指向完整记录帧的字节区间）。签发档案的 `qualifiers` 数组记录每个资格位在该档案截点的最终依据：状态、场号、版本、到达分钟以及资格结果记录的 `Evidence`（原件标签、字节范围与 SHA-256）。`verify` 重建旧档案时只使用该份档案 `sheet.sources` 登记过的原件（标签与整文件摘要一致），并以该份档案自己的 `minute` 作为资格截点；之后才补进清单的原件或到达分钟更晚的结果不会改写旧档案，复算差异仍按退出码 3 报告。

指令正常退出码为 0。预览、追溯或 qualifiers 遇到无法签发的材料（含资格同版本冲突）时仍输出诊断并以 2 退出。复算发现归档内容与重新办理结果有差异时以 3 退出。参数、文件或签发失败以 1 退出，并将原因写到标准错误。
