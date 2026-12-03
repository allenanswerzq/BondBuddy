{"run": "r2", "jobs": 6, "batch": 727.708866, "states": {"succeeded": 6}, "contexts": 12, "budget_exceeded": 6, "compactions": 12, "cli_turns": 1194, "views": 102, "view_items": 102, "view_errors": 0, "upstream_requests": 1206, "turn_requests": 1194, "compact_requests": 12, "reader_requests": 0, "max_request_bytes": 834933, "max_images_in_request": 8, "image_bytes_sent": 106119726, "input_tokens": 88079591, "avg_turn_ms": 2087, "run_claim_blocked": 0}
| 任务 | 状态 | 总耗时 | 排队 | 模型阶段 | Word交付 | 主模型段数 | 看图子代理 | 网关请求 | 工具调用 | 平均工具耗时 | 调用尝试 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | succeeded | 0:12:08 | 0:00:00 | 0:11:00 | 0:00:53 | 2 | 0 | 201 | 195 | 1.1s | {"failed": 1, "completed": 1} |
| 2 | succeeded | 0:12:05 | 0:00:00 | 0:10:59 | 0:00:50 | 2 | 0 | 201 | 195 | 1.1s | {"failed": 1, "completed": 1} |
| 3 | succeeded | 0:12:05 | 0:00:00 | 0:10:56 | 0:00:51 | 2 | 0 | 201 | 195 | 1.1s | {"completed": 1, "failed": 1} |
| 4 | succeeded | 0:11:48 | 0:00:01 | 0:10:50 | 0:00:51 | 2 | 0 | 201 | 195 | 1.1s | {"completed": 1, "failed": 1} |
| 5 | succeeded | 0:11:48 | 0:00:01 | 0:10:46 | 0:00:51 | 2 | 0 | 201 | 195 | 1.0s | {"failed": 1, "completed": 1} |
| 6 | succeeded | 0:12:02 | 0:00:01 | 0:10:56 | 0:00:49 | 2 | 0 | 201 | 195 | 1.1s | {"failed": 1, "completed": 1} |
api MemoryPeak=415330304 CPUUsageNSec=8277004000 
parse MemoryPeak=383672320 CPUUsageNSec=20320414000 
worker-A MemoryPeak=2120400896 CPUUsageNSec=574476056000 
worker-B MemoryPeak=2234605568 CPUUsageNSec=573445183000 
worker-C MemoryPeak=2247184384 CPUUsageNSec=568862728000 
upstream MemoryPeak=95526912 CPUUsageNSec=3602350000 

