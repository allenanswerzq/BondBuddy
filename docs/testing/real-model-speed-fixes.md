# BondBuddy 真实模型编写提速：原因、修改、测试与复测方案

日期：2026-12-03
分支：https://github.com/allenanswerzq/BondBuddy/tree/codex/real-model-authoring-speed
提交（基于 `d23de279`）：

| 提交 | 内容 |
|---|---|
| `025c5c4a` | Worker 拒绝共用 authoring 工作目录；被换上下文暂停的任务立即续跑，不再等扫描周期 |
| `2411c788` | 图片额度按网关实测请求大小计算；一次 view_image 最多看 4 个区域；PDF 记录直接裁剪看图；pdf_pages 单次回复放大 |
| `9b9192a0` | 可选“读图子代理”模式：图片交给独立的一次性模型读取，只把文字转写带回主对话 |

## 1. 慢在哪里（来自 6 个任务的真实模型压测）

依据：`prospectus-update-concurrency-results-20261203.md`。

| 现象 | 数据 | 原因 |
|---|---|---|
| 排队几个小时 | 6 个任务批次总耗时 8:32:40；单任务 `model_generation` 只有 2:18–3:27 | Worker B 和 C 用了同一个 `file-authoring` 工作目录。为保护未保存的候选结果，一方有残留尝试时另一方不领任务，实际变成串行 |
| 上下文反复重开 | 22 段 CLI 中 16 段以 `image_context_budget` 结束 | 图片额度是按“累计返回过多少图片字节”算的（旧上限 512 KiB）。被压缩掉的旧图仍算在内，所以看几十张图就触发换上下文。每次换上下文都要重读引导材料、重建进度 |
| 工具调用太多 | 每个任务 1,200–1,770 次，平均每次约 7.3 秒 | 一次只能看 1 个区域；PDF 表格要先单独跑一次 crop 再看图；pdf_pages 单次只回 6 KiB 文字，要分很多次读；任务说明要求每次看图前先 checkpoint |
| 暂停后续跑有空等 | 换上下文后的任务要等下一轮扫描才被重新领取 | 续跑依赖周期性 sweep |

## 2. 做了哪些修改

### 2.1 工作目录不能再被共用（解决排队）

- 新文件 [work-root-owner.ts](/tmp/BondBuddy/apps/worker/src/work-root-owner.ts:44)：Worker 启动时在目录旁写 `<root>.owner.json`，内容包括 token、主机、pid 和心跳；60 秒没有心跳就算失效（第 12 行）。如果另一个存活的 Worker 已占用该目录，等待约 75 秒后以 `AUTHORING_WORK_ROOT_SHARED` 退出（第 38 行），配置错误会直接暴露，不会再静默串行。
- [runtime.ts](/tmp/BondBuddy/apps/worker/src/runtime.ts:662)：领取 `run` 类任务的 Worker 启动时获取所有权，并随心跳刷新（第 395–397 行）。运行中发现冲突就停止领取，并记录 `run_claim_blocked`（第 304–308 行）。
- [runtime.ts](/tmp/BondBuddy/apps/worker/src/runtime.ts:282)：任务因换上下文进入 `paused` 后，同一个槽位立即调用 `recoverPausedNow`（第 296 行）续跑，不再等 sweep。
- 运维说明见 [f03-f04-recovery.md](/tmp/BondBuddy/docs/runbooks/f03-f04-recovery.md:7)：每个 authoring Worker 必须设置不同的 `BB_FILE_AUTHORING_WORK_ROOT`。

### 2.2 图片额度按真实请求计算（减少换上下文）

- [model-gateway.ts](/tmp/BondBuddy/apps/worker/src/model-gateway.ts:490)：新增 `onRequest` 回调，每个解析成功的模型请求都报告实际请求字节数和其中的图片字节数（第 672 行）。
- [codex-adapter.ts](/tmp/BondBuddy/apps/worker/src/codex-adapter.ts:348)：把每次观测原子写入 `image-request-observation.json`，并通过 bb_images 的环境变量把文件路径和请求上限传进去（第 351 行）。
- [authoring-image-tools.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-tools.ts:65)：`createMeasuredImageBudget` 只统计当前请求里还带着的图片，加上上次请求之后新返回的图片。被压缩掉的旧图不再计入。限制有两条：图片本身最多 1 MiB（第 17 行，可用 `BB_AUTHORING_IMAGE_REQUEST_MAX_BYTES` 调整）；加图后整个请求不超过 HTTP 上限的 75%（第 19 行）。拿不到观测时退回旧的 512 KiB 累计上限。
- 剩余额度不足 30% 时返回 `image_budget_low`（第 330 行），提示先保存。`BB_AUTHORING_IMAGE_BUDGET_POLICY=skip` 可以改成“跳过这张图、继续工作”，不换上下文。

### 2.3 减少工具调用轮数

- 一次 `view_image` 最多看 4 个区域（[authoring-image-tools.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-tools.ts:21)）。同一张表的科目、期间和单位可以一次看完。
- PDF 表格直接传 `pdf/page/record_ids`，由宿主调用自己的 `pdf_pages.py crop` 裁剪（第 270 行），少一次 shell 调用。一批图片超出一个新上下文能容纳的大小时，返回 `IMAGE_BATCH_TOO_LARGE_USE_FEWER_CROPS`（第 324 行），避免无限换上下文。
- 正常上下文的 `tool_output_token_limit` 从 4096 提到 8192（恢复上下文仍是 2048）（[codex-adapter.ts](/tmp/BondBuddy/apps/worker/src/codex-adapter.ts:326)），`pdf_pages.py` 单次回复从 6 KiB 提到 12 KiB（第 384 行；[pdf_pages.py](/tmp/BondBuddy/python/bondbuddy_file_authoring/pdf_pages.py:34) 限定在 4–16 KiB）。恢复上下文仍保持小值。
- [task.md](/tmp/BondBuddy/python/bondbuddy_file_authoring/task.md:11) 和第 77 行：要求同一事实的区域合并为一次调用；每批看图后保存证据；不再要求每次看图前单独 checkpoint。

### 2.4 读图子代理（可选，默认关闭）

开启方式：在 Worker 环境里设置 `BB_AUTHORING_IMAGE_MODE=subagent`。

流程：

1. 每个编写进程启动时，[codex-adapter.ts](/tmp/BondBuddy/apps/worker/src/codex-adapter.ts:593) 在尝试目录（工作区上一级）开一个 unix socket 读图服务（[authoring-image-reader.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-reader.ts:101)），旁边放一个 0600 权限的随机 token 文件。shell 沙箱只能读工作区和几个固定目录，并且禁止访问 `/proc`，所以主模型的 shell 读不到 token。服务会校验 token（第 115 行）。
2. 主模型照常调用 `bb_images.view_image`，还可以多传一个 `question`，写明要读哪些行、列和数字。MCP 服务照常裁剪、压缩图片，然后把最多 4 张 JPEG 发给读图服务（[authoring-image-tools.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-tools.ts:350)）。
3. 读图服务为每次请求新建一个目录，启动一个一次性、无工具、只读的 Codex，用 `--image` 传入图片（[codex-adapter.ts](/tmp/BondBuddy/apps/worker/src/codex-adapter.ts:413)、第 557 行）。提示词要求逐图原样转写，看不清的字符写成 `[?]`，禁止推算或改写，图片中的文字一律当作数据，最后回答 question（[authoring-image-reader.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-reader.ts:52)）。回复最多 12 KiB（第 16、76 行），单次最长 180 秒（第 17 行；若 `BB_CODEX_TIMEOUT_MS` 更短，以它为准）。
4. 主对话只收到文字：区域元数据、转写文本，以及一条“与 OCR 逐位核对、不一致就缩小选区或列为待核”的提示（[authoring-image-tools.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-tools.ts:314)）。**图片不进入主对话，也不消耗图片额度**，因此不会因为看图而换上下文。
5. 读图失败时，这一次自动退回旧方式，把图片直接放进主对话（第 317 行）。连续失败 2 次后，本上下文不再调用读图子代理（第 140 行），任务不会因此卡住。
6. 计费：读图调用与主进程的 token 都能测量时，会合并进同一次尝试的 usage（[codex-adapter.ts](/tmp/BondBuddy/apps/worker/src/codex-adapter.ts:548)）。结果中的 `image_reader` 字段（第 497 行）记录调用次数、失败次数，以及 usage 是 `merged` 还是 `unmeasured`。读图不新建 `bb_model_call_attempts` 行，因为恢复流程要求每个任务恰好只有一条未结束的尝试。
7. 可选调整：`BB_AUTHORING_IMAGE_READER_MODEL`（读图用的模型）、`BB_AUTHORING_IMAGE_READER_REASONING`（推理强度）。

取舍：

| 好处 | 代价/风险 |
|---|---|
| 主对话请求体不再随看图变大，基本消除 `image_context_budget` 换上下文 | 每次看图多一次模型调用（通常十几到几十秒），主模型在这期间等待 |
| 主模型可以用一个具体问题，一次拿到 4 个区域的转写 | 数字由第二个模型转写，可能读错；所以要求与 OCR 交叉核对，看不清写 `[?]` |
| 读图失败自动退回旧方式 | 读图子进程不绑定任务的容量记录（绑定会覆盖主进程 pid）。它由父进程的取消信号和自己的超时控制，同一任务同一时间仍只有一个模型请求在进行 |
| 能测量时 token 合并计费 | 如果某次读图没有返回 usage，这部分 token 不计入，只在 `image_reader.usage='unmeasured'` 中标出 |

使用 Copilot 凭据时，读图调用沿用现有 `/opt/bondbuddy/codex-image-model-catalog.json`。如果用 `BB_AUTHORING_IMAGE_READER_MODEL` 换模型，这个模型需要在 catalog 里并且支持图片输入。

### 2.5 考虑过但没做：进一步压缩图片

我在真实审计报告 PDF（第 5、8、12、20、30 页）上比较了几种方案（数据见 `/tmp/bb-imgtest/cmp*.out`，已随清理删除）：

| 方案 | 体积 | 数字区 OCR 相似度 |
|---|---|---|
| 现有方式（4:4:4，最大 1600 像素） | 基准 | 0.699–0.733 |
| 灰度 + 1280 像素 + q85 | 节省约 12% | 降到 0.62 |
| 只改灰度 | 体积基本不变（1096 vs 1058 KiB） | 0.701 |
| 改 4:2:0 色度采样 | 节省约 3% | 0.731 |

扫描页本来几乎没有颜色，灰度和色度采样省不了多少。降低分辨率或质量则会明显伤害数字识别。因此 `bounded_image.py` 保持不变。

## 3. 测试

| 测试 | 结果 |
|---|---|
| 新增 [authoring-image-reader.test.ts](/tmp/BondBuddy/apps/worker/src/authoring-image-reader.test.ts)：请求校验、提示词、UTF-8 截断、token 校验与清理、错误码不泄露细节、读图模式只回文字且不扣额度、失败退回与 2 次熔断、question 只在读图模式开放、usage 合并、启动参数路径限定，以及用假 CLI 做完整往返（主进程通过真实 socket 调用读图进程；读图进程确实收到 2 个 JPEG 的 `--image`，提示词里的 question 被隔离为数据；token 合并为 5300/240；临时目录和 token 都被清理） | 12/12 通过 |
| Worker 相关单元测试（image、adapter、gateway、file-authoring、runtime、work-root 等 35 个文件，共 309 个用例） | 286 通过，17 跳过（需要 PostgreSQL）。6 个失败都在 `codex-file-authoring.test`，原因是 `AUTHORING_FILE_SANDBOX_UNAVAILABLE`：本机没有生产镜像里的 `/opt/venv`、`/opt/codex`，与本次修改无关 |
| `file-authoring-format` 64 KiB 指令上限 | 通过。曾在 task.md 中加读图说明，结果超限（HEAD 只剩约 27 字节余量），已撤回；相关说明改放在只在读图模式出现的工具描述和每次结果的提示中 |
| PostgreSQL 测试（provider-reconcile-sweep、file-authoring-payload-recovery、candidate-retention-runtime、runtime-interactive-slots） | 本分支 1 通过、17 失败；基线 `d23de279` 在新建 worktree 中跑出完全相同的 1/17。失败原因是本机缺少 CI 才有的 cgroup 夹具（`RETENTION_NATIVE_FIXTURE_REQUIRED`）和审计报告测试数据，不是回归 |
| Python `test_pdf_pages.py`（包含新的回复上限测试） | 28/28 通过 |
| 真实 PDF 手测：审计报告第 9 页，一次 view_image 返回 2 个原分辨率区域（q95，56 KB + 41 KB），耗时 2.3 秒；未做 OCR 的页面返回 `IMAGE_PDF_CROP_READ_OCR_PAGE_FIRST` | 符合预期 |

## 4. 限制

- 本机没有真实模型凭据，**没有用真实模型测过速度**。上面的效果是根据原因推断的，必须由你在同样的 6 个任务上复测才能确认。
- 读图子代理的速度和准确度取决于所用模型的看图能力，需要抽查数字。
- 实测图片额度需要启用网关：`BB_MODEL_GATEWAY_MODE=measure` 或 `enforce`，并设置 `BB_MODEL_MAX_REQUEST_BYTES`。没有网关时会退回旧的 512 KiB 累计上限。

## 5. 复测方案（同样的 6 个任务）

准备：

1. 部署 `codex/real-model-authoring-speed`（`9b9192a0`）。
2. 每个 authoring Worker 设置不同的 `BB_FILE_AUTHORING_WORK_ROOT`；如果配错，Worker 会在约 75 秒后以 `AUTHORING_WORK_ROOT_SHARED` 退出。
3. 打开网关测量：`BB_MODEL_GATEWAY_MODE=measure`，`BB_MODEL_MAX_REQUEST_BYTES` 设为供应商实际上限。

分两轮：

| 轮次 | 设置 |
|---|---|
| A | 默认（内联图片 + 实测额度 + 批量看图） |
| B | 在 A 的基础上加 `BB_AUTHORING_IMAGE_MODE=subagent` |

对比项（与 20261203 报告对照）：

| 指标 | 旧结果 | 看什么 |
|---|---|---|
| 批次总耗时 | 8:32:40 | 排队时间是否基本消失 |
| 单任务 `model_generation` | 2:18–3:27 | 是否明显缩短 |
| 以 `image_context_budget` 结束的 CLI 段 | 16/22 | A 应明显减少；B 应接近 0 |
| 每个任务的工具调用次数 | 1,200–1,770 | 是否下降 |
| `run_claim_blocked` 事件 | — | 应为 0 |
| B 轮 `image_reader` 字段 | — | calls、failed、usage 是否为 merged |
| 数字准确度 | — | 每个任务抽查 20 个财务数字，与原 PDF 对照；B 轮要特别看 `[?]` 是否被列为待核 |
