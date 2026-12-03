{"run": "r1", "jobs": 6, "batch": 1144.79226, "states": {"succeeded": 6}, "contexts": 12, "budget_exceeded": 6, "compactions": 12, "cli_turns": 1194, "views": 102, "view_items": 102, "view_errors": 0, "upstream_requests": 1206, "turn_requests": 1194, "compact_requests": 12, "reader_requests": 0, "max_request_bytes": 834933, "max_images_in_request": 8, "image_bytes_sent": 106119726, "input_tokens": 88076719, "avg_turn_ms": 2087, "run_claim_blocked": 0}
| 任务 | 状态 | 总耗时 | 排队 | 模型阶段 | Word交付 | 主模型段数 | 看图子代理 | 网关请求 | 工具调用 | 平均工具耗时 | 调用尝试 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | succeeded | 0:11:42 | 0:00:01 | 0:10:36 | 0:01:00 | 2 | 0 | 201 | 195 | 1.0s | {"completed": 1, "failed": 1} |
| 2 | succeeded | 0:11:43 | 0:00:01 | 0:10:36 | 0:00:59 | 2 | 0 | 201 | 195 | 1.0s | {"completed": 1, "failed": 1} |
| 3 | succeeded | 0:11:43 | 0:00:01 | 0:10:38 | 0:00:59 | 2 | 0 | 201 | 195 | 1.0s | {"failed": 1, "completed": 1} |
| 4 | succeeded | 0:11:45 | 0:00:00 | 0:10:38 | 0:01:02 | 2 | 0 | 201 | 195 | 1.0s | {"completed": 1, "failed": 1} |
| 5 | succeeded | 0:19:05 | 0:07:16 | 0:11:03 | 0:00:40 | 2 | 0 | 201 | 195 | 1.1s | {"completed": 1, "failed": 1} |
| 6 | succeeded | 0:19:05 | 0:07:17 | 0:11:02 | 0:00:40 | 2 | 0 | 201 | 195 | 1.1s | {"completed": 1, "failed": 1} |
api MemoryPeak=369463296 CPUUsageNSec=7745018000 
parse MemoryPeak=362315776 CPUUsageNSec=21532625000 
worker-A MemoryPeak=2870968320 CPUUsageNSec=864853595000 
worker-B MemoryPeak=2428477440 CPUUsageNSec=224266643000 
worker-C MemoryPeak=2688933888 CPUUsageNSec=551466223000 
upstream MemoryPeak=94547968 CPUUsageNSec=3953053000 

