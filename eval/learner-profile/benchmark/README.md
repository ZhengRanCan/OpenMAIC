# LongTutor 学生画像实验工具

本工具在 F117 公共流程上实现 F118 的 LongTutor 画像对照。八组展开为 12 个读取条件。合成路径使用固定文本回执和本地确定性向量，验证数据流、正式 Memory 内核接入和评分核算。

## 本地合成验证

从 OpenMAIC 根目录执行。每个输出目录必须是新路径，同一批次重复验证时更换根目录。

```powershell
$bench = Join-Path ([IO.Path]::GetTempPath()) ('openmaic-f118-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $bench | Out-Null
$cli = 'eval/learner-profile/benchmark/cli.ts'
corepack pnpm exec tsx $cli fixture "$bench/fixture" --matrix
corepack pnpm exec tsx $cli prepare "$bench/fixture/sequences.jsonl" "$bench/fixture/questions.jsonl" "$bench/fixture/gold.jsonl" "$bench/prepared" --synthetic 18
corepack pnpm exec tsx $cli predict-fixture "$bench/prepared/public.json" "$bench/fixture/config.json" "$bench/run"
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/pending"
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/scored" --synthetic
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/holdout" --synthetic --split holdout
corepack pnpm exec vitest run tests/eval/learner-profile
```

既有 F117 流程继续使用 `fixture OUT` 和 `prepare … --synthetic 2`。准备官方文件时，向 `prepare` 传入 `sequences_long.jsonl`、`questions.jsonl`、`human_an_updated.jsonl` 并省略 `--synthetic`。1,000 个预期案例包含无法关联的清单行。关联成功的案例包含 199 条历史和独立当前题。报告可对冻结的全量预测按 `--split dev-3` 或 `--split holdout` 分账。配置的 `split` 也可直接约束预测样本。正式数据关联与模型效果以随后授权的运行验收为准。

## 输入和产物

- `public.json` 保存案例清单、四个预期任务、只读历史、独立当前题和三个 Query。正误及原始时间保留，题库答案、解析、学生实际作答、助学过程和隐藏统计均不进入模型视图。当前题和 Query 的阶段可见性由配置显式控制。这个文件另含本地评价指纹，绑定本次已准备的参考版本，预测适配器不接收此字段。
- `evaluation.json` 独立保存原始参考答案、诊断、理由，以及原 Gold 文件的 SHA256。预测命令无评价文件参数。
- `run/predictions.json` 固定本次配置、源码指纹、原始输出和逐任务状态。保存文件后再启动评分。原始失败、中断记录与快照保留在单独日志。新目录重跑，工具不自动恢复或覆盖先前预测。
- `run/inputs-and-views.jsonl` 保存历史批次范围及固定可读表示。选材只返回画像条目 ID。`run/calls.jsonl` 记录五阶段调用、指纹、字节、用量、时长和可得成本。共享画像构建与共享向量索引分别记一次，查询逐任务计费。评分时读取预测文件同目录的调用账本并核对指纹。
- `report.json` 保存当前划分、预测和参考指纹、双口径分项、充分性、覆盖、故障与成本。所有百分比指标以 0–1 表示。

## 适配器

`pipeline.ts` 的 `predict` 接受公开材料、运行配置与 `Adapters`。原始历史条件直接提供当前案例的允许历史。摘要和画像适配器分别实现 `Builder.ingest` 和 `finish`，只收到已开放批次及显式授权的任务材料。画像的全部读取和选取读取共用一个冻结的条目列表；选取器收到列表副本与当前任务并仅能返回条目 ID。两路使用同一回答器工厂，每项任务创建独立实例；任务间不传递答案。此版本通过短序列合成回执验证独立任务调用，正式实验可另行确认是否需要联合生成。

F118 配置 `groups` 可选择 `b1`、`b2`、`b3`、`e0` 至 `e3`、`e3:rag`。B1、B2、B3 分别输出 `raw-history`、`summary`、`raw-hybrid-rag`。E0–E3 各输出 `:all`、`:selected`。选择 `e3:rag` 时复用同案例的 E3 画像。各组使用同一结构化回答器。三个 Evidence 任务只看历史派生视图，Diagnosis 额外可看独立当前题的公开信息及已发生正误。

## 经授权的真实传输入口

```powershell
corepack pnpm exec tsx $cli predict "$bench/prepared/public.json" run-config.json "$bench/run" services.json
corepack pnpm exec tsx $cli score "$bench/prepared/public.json" "$bench/prepared/evaluation.json" "$bench/run/predictions.json" "$bench/scored" --services services.json --split holdout
```

以合成矩阵 `config.json` 为模板，修改 `adapterVersion`、`answerer`（必须等于实际模型标识）、调用预算、超时、分组和划分。需要检索时，固定 `embedding.model` 为 `BAAI/bge-m3`，配置已部署权重的 `revision` 和 `dimensions`，并与服务配置保持一致。服务侧 `embedding.maxBatchSize` 默认 32，建索引按有效上限分批，账本逐次记录请求。`judge.maxCalls` 可独立设置，省略时沿用预测配置的调用上限。凭据从 `apiKeyEnv` 指定的环境变量读取。Base URL 使用 OpenAI 兼容 API 根路径。

```json
{
  "chat": {"baseUrl":"http://localhost:8000/v1","model":"local-chat","apiKeyEnv":"BENCHMARK_CHAT_KEY"},
  "judge": {"baseUrl":"http://localhost:8000/v1","model":"local-judge","apiKeyEnv":"BENCHMARK_JUDGE_KEY","maxCalls":1000},
  "embedding": {
    "baseUrl":"http://localhost:8001/v1",
    "model":"BAAI/bge-m3",
    "revision":"replace-with-deployed-revision",
    "dimensions":1024,
    "maxBatchSize":32
  }
}
```

## 评分协议

`score` 默认执行 `pending` 审计。可核对空白规范后的命中、覆盖和分类原始计数，主指标保持空值。显式协议须预先声明分母、标签集合、零分母处理、Diagnosis Accuracy 对标签的比较方式、裁判失败处理及裁判身份和解码设置。语义裁判接收任务、已冻结预测与最小参考字段。它的结论只影响对应二元正确性，原始诊断标签继续用于 F1 和混淆矩阵。

显式评分复用同一次语义裁判结果输出双口径。四类标准诊断标签按互斥枚举直接计分，官方对照口径保留非空的非标准诊断文本进入语义兜底。主表使用预期全量分母与固定四类 Macro-F1，对照表使用已配对预测行与观测标签并集。语义裁判温度固定为 0，系统失败和裁判失败分别记录。合成协议 `synthetic-contract-only` 仅测试接口与算术。 [固定版本官方评分脚本](https://github.com/liano3/LongTutor/blob/ba40af3b9e976f5960c42a15a645c0e9c3a7d718/scripts/compute_ai_tutor_eval_metrics.py)
