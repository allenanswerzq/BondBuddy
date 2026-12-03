# 募集书更新 6 并发端到端测试：改进前后耗时对比（2026-12-03）

## 结论

同样 6 个并发更新任务、同样 3 个 worker（各 2 个槽位）、同样材料：

| 运行 | 代码 | 工作目录 | 批次总耗时 | 单任务平均总耗时 | 单任务平均模型阶段 |
|---|---|---|---|---|---|
| R1 | 旧代码 e1d826d2 | B、C 共用（复现用户文档） | **19:05** | 14:10 | 10:46 |
| R2 | 旧代码 e1d826d2 | 每个 worker 独立 | 12:08 | 11:59 | 10:55 |
| R3 | 新代码（本分支） | 每个 worker 独立，图片直接进上下文 | **8:25** | 8:18 | **7:04** |
| R4 | 新代码（本分支） | 每个 worker 独立，看图子代理 | 8:44 | 8:41 | 7:36 |

- 批次总耗时从 19:05 降到 8:25，少了 56%。其中共用工作目录造成的排队贡献了约 7 分钟（R1 → R2），图片和读取相关的改动又让每个任务的模型阶段少了约 35%（R2 → R3）。
- 每个任务的模型请求从 201 次降到 117 次（-42%），发给模型的输入 token 总量从 8,808 万降到 5,359 万（-39%）。
- 旧代码每个任务都因为 512 KiB 图片上限中途被换上下文 1 次（6/6）；新代码 0 次。
- 看图子代理模式（R4）让主对话里不再带任何图片：发给模型的图片数据从 106 MB 降到 3.3 MB，单次最大请求从 835 KB 降到 455 KB。在这个模拟里它比直接看图慢 19 秒左右，因为每次看图多启动一个读图进程；它的价值是在真实模型上避免上下文膨胀和 413。
- 共用工作目录在新代码下不再“静默卡住”：第二个 worker 等待约 75 秒后直接退出，并给出 `AUTHORING_WORK_ROOT_SHARED` 错误和修改方法（见第 5 节）。

## 1. 测试方法

参照用户文档 `prospectus-update-concurrency-results-20261203.md` 的设置：6 个并发 `unified_v1` 更新任务，worker A/B/C 各 2 个槽位，全局模型并发 20，模型网关按 2 MiB 请求上限测量。材料是同一份真实资料：1 个募集说明书 docx（6.8 MB）和 3 个 PDF（2024、2025 年报扫描件，2026 半年报）。

真实部分（全部是项目自己的代码，按生产方式启动）：API、parse worker、3 个 authoring worker、PostgreSQL、Azurite 对象存储、上传和 PDF 质检、输入锁定、计费、模型网关、`pdf_pages.py` OCR 和裁剪、`bb_images` MCP 看图工具、看图子代理、`fixed_edit` 编辑工具、上下文轮换和恢复、Word 交付（LibreOffice 渲染和质检）。每个任务都从注册用户、上传 4 个文件开始，到生成 Word 结束，6 个任务全部成功。

模拟部分：没有真实模型凭证，所以模型和 Codex CLI 用脚本代替。

- `upstream.mjs`：假的模型服务（HTTPS，`/v1/responses`）。每轮延迟 = 1.0 秒 + 每 10 万 token 1.5 秒；读图子代理 2 秒；压缩 3 秒。
- `fake-codex.mjs`：假的 Codex CLI。每轮把完整历史（含图片 data URL）POST 到项目的模型网关，到 `model_auto_compact_token_limit` 就压缩，按 `tool_output_token_limit` 截断工具输出，调用真实的 `bb_images` MCP 和真实 shell 工具。它按固定剧本工作：读 task.md 等启动材料、分 6 段读 docx、读 2024/2025 年报第 4–9 页并对含金额的页各看 2 个区域、读 2026 半年报第 2–7 页、找 16 个金额候选并用 `fixed_edit` 改 6 处、写交付说明。
- 旧代码走旧流程：每个区域先用 shell 执行 `pdf_pages.py crop`，再按路径看图，一次一张。新代码走新流程：一次 `view_image` 传 `items`（每项是 `pdf/page/record_ids`），一次最多 4 个区域。

对比时剧本和材料完全相同，差别只来自代码（工具限制、接口、上下文管理）和部署（是否共用目录）。

## 2. 每个任务的明细

R1（旧代码，B/C 共用目录）：

| 任务 | 总耗时 | 排队 | 模型阶段 | Word 交付 | 模型段数 | 模型请求 |
|---|---|---|---|---|---|---|
| 1 | 11:42 | 0:01 | 10:36 | 1:00 | 2 | 201 |
| 2 | 11:43 | 0:01 | 10:36 | 0:59 | 2 | 201 |
| 3 | 11:43 | 0:01 | 10:38 | 0:59 | 2 | 201 |
| 4 | 11:45 | 0:00 | 10:38 | 1:02 | 2 | 201 |
| 5 | 19:05 | **7:16** | 11:03 | 0:40 | 2 | 201 |
| 6 | 19:05 | **7:17** | 11:02 | 0:40 | 2 | 201 |

R2（旧代码，独立目录）：6 个任务排队都在 1 秒内，总耗时 11:48–12:08，模型阶段 10:46–11:00，每个任务 2 段、201 次请求。

R3（新代码，直接看图）：总耗时 8:09–8:25，模型阶段 6:56–7:10，每个任务 1 段、117 次请求。

R4（新代码，看图子代理）：总耗时 8:39–8:44，模型阶段 7:32–7:38，每个任务 1 段主对话、8 次读图子代理、125 次请求。

## 3. 时间省在哪里

| 指标（6 个任务合计） | R2 旧代码 | R3 新代码直接看图 | R4 新代码子代理 |
|---|---|---|---|
| CLI 上下文数 | 12 | 6 | 6 |
| 因图片上限被换上下文 | 6 | 0 | 0 |
| 压缩次数 | 12 | 12 | 12 |
| 模型轮次 | 1,194 | 690 | 690 |
| 看图调用 / 看过的区域 | 102 / 102 | 48 / 96 | 48 / 96 |
| 模型请求总数 | 1,206 | 702 | 750（含 48 次读图） |
| 单次最大请求 | 835 KB | 718 KB | 455 KB |
| 单次请求最多图片数 | 8 | 10 | 0（主对话） |
| 发给模型的图片数据 | 106.1 MB | 58.2 MB | 3.3 MB |
| 输入 token 总量 | 8,808 万 | 5,359 万 | 5,276 万 |

每个任务少了 84 轮模型调用，原因有以下几个：

1. **不再中途换上下文**。旧代码每个上下文最多 512 KiB 图片，看到第 14 张左右就被强制结束，worker 要重启一个恢复上下文，重新读 task.md、进度和工作记录。新代码按网关实际测到的请求大小来算预算（`apps/worker/src/authoring-image-tools.ts:341`，`apps/worker/src/codex-adapter.ts:353` 的 `authoringImageBudgetEnv`），2 MiB 以内都可以继续。
2. **看图次数减半，裁剪不用单独一步**。旧流程每个区域要两轮：一轮 shell 裁剪，一轮看图。新流程一次 `view_image` 直接传 `pdf/page/record_ids`，工具内部调用宿主的 `pdf_pages.py` 裁剪（`apps/worker/src/authoring-image-tools.ts:270` 起的 `runPdfCrop`），一次最多 4 个区域（`apps/worker/src/authoring-image-tools.ts:161`）。
3. **一次能读更多内容**。`pdf_pages.py` 每次返回从 6 KiB 提到 12 KiB（`apps/worker/src/codex-adapter.ts:386`，`python/bondbuddy_file_authoring/pdf_pages.py:42`），工具输出上限 `tool_output_token_limit` 设为 8192（`apps/worker/src/codex-adapter.ts:326`），docx 段落不再被截断后重读。

我没有把这 84 轮逐项拆开测，上面三项是按剧本行为推出来的来源。

## 4. CPU 和内存（6 个任务，systemd cgroup 统计）

| | R1 | R2 | R3 | R4 |
|---|---|---|---|---|
| 3 个 worker CPU 合计 | 1,641 秒 | 1,717 秒 | 1,455 秒 | 1,468 秒 |
| worker 内存峰值（最大的一个） | 2.87 GB | 2.25 GB | 2.19 GB | 2.11 GB |
| API CPU / 内存峰值 | 7.7 秒 / 369 MB | 8.3 秒 / 415 MB | 7.7 秒 / 405 MB | 7.2 秒 / 307 MB |

worker 的 CPU 主要花在 OCR 和 Word 渲染上。新代码少了 15% 的 CPU，因为没有恢复上下文重复的工作，处理的请求也更小。

## 5. 共用工作目录的验证

R1 复现了用户文档的问题：B 和 C 共用 `BB_PARSE_STAGING_DIR`，其中一个 worker 一直不接任务，最后 2 个任务排队 7 分 16 秒。用户文档里的真实任务每个要 2–3 小时，同样的问题会变成几个小时的排队。

在新代码上用同样的共用配置启动（R5，只启动不跑任务）：B 先记录 `authoring_work_root: waiting_for_owner`，等 75 秒（`apps/worker/src/work-root-owner.ts:47`）后退出，错误信息是：

```
AUTHORING_WORK_ROOT_SHARED: .../stage-shared/file-authoring is owned by live worker authoring_omarchy-2268439-... on host omarchy (pid 2268439).
Each authoring worker process needs its own file-authoring work root; set BB_FILE_AUTHORING_WORK_ROOT (or BB_PARSE_STAGING_DIR / a separate volume) per worker.
```

A 和 C 正常运行。也就是说，新代码不会自动让共用目录变快，而是让错误配置在启动时就暴露出来，不会再悄悄排队几个小时。

## 6. 测试中发现并修复的问题

新代码里一次传 `pdf/page/record_ids` 看图时，工具调用 `pdf_pages.py crop` 的环境只保留了 PATH 等少数变量，丢掉了 `TESSDATA_PREFIX`。如果 tesseract 语言包不在默认路径，所有直接裁剪都会返回 `IMAGE_PDF_CROP_FAILED`（底层是 `OCR_LANGUAGE_UNAVAILABLE`）。生产镜像 `deploy/m1/Dockerfile:152` 设置的就是默认路径，所以生产不受影响，但换一台机器就会失败。修复：

- `apps/worker/src/codex-adapter.ts:351`：worker 有 `TESSDATA_PREFIX` 时，把它传给 `bb_images` MCP 进程（第 393 行）。
- `apps/worker/src/authoring-image-tools.ts:275`：裁剪子进程保留 `TESSDATA_PREFIX`。

`authoring-image-tools`、`codex-adapter`、`authoring-image-reader` 相关的 84 个单元测试全部通过。

## 7. 和真实模型的差距，以及粗略估算

这次测的是“同一份剧本在新旧代码下的差别”，不是真实模型的绝对耗时。

- 模拟模型每轮约 2.1 秒，真实 gpt-6-sol 平均约 7.3 秒。
- 真实任务每个有 1,200–1,770 次工具调用，模拟剧本每个只有 115–199 轮，读的页数和改的地方都少得多。
- 模拟里图片只按 token 估算延迟；真实模型处理图片通常更慢，图片越多的请求越吃亏。
- 真实模型自己决定看什么、看几次，不会像剧本一样固定。

粗略估算（不是实测）：如果按真实的每轮 7.3 秒计算，模拟剧本的模型阶段从 201 × 7.3 ≈ 24.5 分钟降到 117 × 7.3 ≈ 14.2 分钟，约少 42%。用户文档的真实任务中，22 个 CLI 段里有 16 个因为图片上限结束，比这次模拟的 12 段中 6 段更多。所以真实任务在图片部分省下的比例可能不低于模拟，但需要用真实模型重跑才能确认。

另外，Word 交付在 R3/R4 平均 1:12/1:03，R2 是 0:51。多出的时间全在 `document.quality.check`（47 秒 → 67 秒），这次的改动没有碰这段代码。新代码的 6 个任务几乎同时结束模型阶段（开始质检的时间差 15 秒和 7 秒，R2 是 19 秒），6 个 LibreOffice 渲染同时抢 CPU。新代码单任务测试的 Word 交付是 36–39 秒。

## 8. 环境说明和复现

- 机器：8 核 / 15 GB；worker A/B/C 都用 systemd 限制为 CPUQuota=200%，内存 A 8G、B/C 4G。
- PostgreSQL 16、Node 22、Python venv（numpy、pypdf 6.21、Pillow 12.3）、tesseract（chi_sim+eng，`OMP_THREAD_LIMIT=1`，避免 6 个任务并发时 OCR 超过 35 秒超时，见 `python/bondbuddy_ocr/engine.py:51`）。
- 测试数据库去掉了 `bb_execution_capacity_policy` 的两条检查，让非托管节点的全局并发也能设为 20，和用户文档一致。新旧代码用的是同样的设置。
- 模拟脚本、启动脚本和每次运行的结果在 `docs/testing/evidence/e2e-speed-20261203/`。用法：`run.sh 名称 源码目录 共用目录(0/1) 子代理(0/1)`，任务数用环境变量 `JOBS` 设置；跑完用 `finish.sh 名称` 收集结果。
- 所有测试服务和临时数据在测试结束后都已停止并删除。
