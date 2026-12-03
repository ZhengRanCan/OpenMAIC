# LongTutor 学生画像实验工具

本工具实现 F117 公共流程。它用 XES3G5M Human Gold1000 的历史问答和四类当前题诊断衡量画像对任务的支持。合成路径使用固定回执，只验证数据流、正式 Memory 内核接入和评分核算。该路径不产生模型任务表现或学生学习效果的证据。

## 本地合成验证

从 OpenMAIC 根目录执行。每个输出目录必须是新路径，同一批次重复验证时更换根目录。

```powershell
$bench = Join-Path ([IO.Path]::GetTempPath()) ('openmaic-f117-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $bench | Out-Null
$cli = 'eval/learner-profile/benchmark/cli.ts'
corepack pnpm exec tsx $cli fixture "$bench/fixture"
corepack pnpm exec tsx $cli prepare "$bench/fixture/sequences.jsonl" "$bench/fixture/questions.jsonl" "$bench/fixture/gold.jsonl" "$bench/prepared" --synthetic 2
corepack pnpm exec tsx $cli predict-fixture "$bench/prepared/public.json" "$bench/fixture/config.json" "$bench/run"
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/pending"
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/scored" --synthetic
corepack pnpm exec vitest run tests/eval/learner-profile
```

如已通过合法途径本地取得官方文件，用同一 `prepare` 命令传入 `sequences_long.jsonl`、`questions.jsonl`、`human_an_updated.jsonl`，省略 `--synthetic 2`。导入验证 1,000 个预期案例，并要求每个关联成功的案例有 199 条历史和独立当前题。缺失或重复关联、无效参考和缺题登记在清单内。题库或 Gold 无法确定唯一键时命令失败。全量公开文件关联尚未验证。

## 输入和产物

- `public.json` 保存案例清单、四个预期任务、只读历史、独立当前题和三个 Query。正误及原始时间保留，题库答案、解析、学生实际作答、助学过程和隐藏统计均不进入模型视图。当前题和 Query 的阶段可见性由配置显式控制。这个文件另含本地评价指纹，绑定本次已准备的参考版本，预测适配器不接收此字段。
- `evaluation.json` 独立保存原始参考答案、诊断、理由，以及原 Gold 文件的 SHA256。预测命令无评价文件参数。当前 CLI 仅运行合成预测，正式预测和有裁判的正式评分由受控适配器接入。
- `run/predictions.json` 固定本次配置、源码指纹、原始输出和逐任务状态。保存文件后再启动评分。原始失败、中断记录与快照保留在单独日志。新目录重跑，工具不自动恢复或覆盖先前预测。
- `run/inputs-and-views.jsonl` 保存提供给历史处理的实际批次范围及固定可读表示。选材返回该表示中的条目 ID。`run/calls.jsonl` 记录分阶段的派发及最终调用状态、输入输出指纹、用量、时长与可得成本。共用构建耗费只记录一次；未知用量或价格与已知总量并列。
- `report.json` 保存预测和参考指纹、协议、逐任务评分、覆盖及失败原因、分项和分类统计。裁判另记调用与成本。所有百分比指标以 0–1 表示。

## 适配器

`pipeline.ts` 的 `predict` 接受公开材料、运行配置与 `Adapters`。原始历史条件直接提供当前案例的允许历史。摘要和画像适配器分别实现 `Builder.ingest` 和 `finish`，只收到已开放批次及显式授权的任务材料。画像的全部读取和选取读取共用一个冻结的条目列表；选取器收到列表副本与当前任务并仅能返回条目 ID。两路使用同一回答器工厂，每项任务创建独立实例；任务间不传递答案。此版本通过短序列合成回执验证独立任务调用，正式实验可另行确认是否需要联合生成。

`memory.ts` 复用正式 Memory 的来源投影、维护提示和快照校验，并投影可用正文及条件，保留未知作答／帮助，不回读引用原文。该适配器未接入 Mastery。摘要、产品选择器和统一回答器的合成适配仅用于技术预检。适配器须使用传入的调用接口以统一预算、超时和账目，并保持工厂实例、缓存及传输会话隔离。接口约束受信任的适配代码，部署外部或不受信任程序需另行限制其文件和网络访问。

## 评分协议

`score` 默认执行 `pending` 审计。可核对空白规范后的命中、覆盖和分类原始计数，主指标保持空值。显式协议须预先声明分母、标签集合、零分母处理、Diagnosis Accuracy 对标签的比较方式、裁判失败处理及裁判身份和解码设置。语义裁判接收任务、已冻结预测与最小参考字段。它的结论只影响对应二元正确性，原始诊断标签继续用于 F1 和混淆矩阵。

固定版本 LongTutor 官方代码按实际配对的预测行汇总，语义裁判故障计错，Macro-F1 对规范空白后的原始标签并集计算。RegulaTutor 报告全量预期分母和四类 Macro-F1。这里提供显式选项及可注入裁判；合成协议 `synthetic-contract-only` 仅测试接口和算术。两种论文设置的正式裁判适配和核定尚未完成。[固定版本官方评分脚本](https://github.com/liano3/LongTutor/blob/ba40af3b9e976f5960c42a15a645c0e9c3a7d718/scripts/compute_ai_tutor_eval_metrics.py)
