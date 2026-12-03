{"run": "r3", "jobs": 6, "batch": 504.61236, "states": {"succeeded": 6}, "contexts": 6, "budget_exceeded": 0, "compactions": 12, "cli_turns": 690, "views": 48, "view_items": 96, "view_errors": 0, "upstream_requests": 702, "turn_requests": 690, "compact_requests": 12, "reader_requests": 0, "max_request_bytes": 718029, "max_images_in_request": 10, "image_bytes_sent": 58199592, "input_tokens": 53585573, "avg_turn_ms": 2130, "run_claim_blocked": 0}
| 任务 | 状态 | 总耗时 | 排队 | 模型阶段 | Word交付 | 主模型段数 | 看图子代理 | 网关请求 | 工具调用 | 平均工具耗时 | 调用尝试 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | succeeded | 0:08:24 | 0:00:01 | 0:07:09 | 0:01:13 | 1 | 0 | 117 | 115 | 1.5s | {"completed": 1} |
| 2 | succeeded | 0:08:25 | 0:00:01 | 0:07:10 | 0:01:13 | 1 | 0 | 117 | 115 | 1.5s | {"completed": 1} |
| 3 | succeeded | 0:08:18 | 0:00:01 | 0:07:06 | 0:01:10 | 1 | 0 | 117 | 115 | 1.4s | {"completed": 1} |
| 4 | succeeded | 0:08:09 | 0:00:01 | 0:06:56 | 0:01:11 | 1 | 0 | 117 | 115 | 1.3s | {"completed": 1} |
| 5 | succeeded | 0:08:14 | 0:00:01 | 0:07:01 | 0:01:12 | 1 | 0 | 117 | 115 | 1.4s | {"completed": 1} |
| 6 | succeeded | 0:08:17 | 0:00:01 | 0:07:03 | 0:01:11 | 1 | 0 | 117 | 115 | 1.4s | {"completed": 1} |
api MemoryPeak=405143552 CPUUsageNSec=7704169000 
parse MemoryPeak=402075648 CPUUsageNSec=20927483000 
worker-A MemoryPeak=2192023552 CPUUsageNSec=488761063000 
worker-B MemoryPeak=1826537472 CPUUsageNSec=487580284000 
worker-C MemoryPeak=1948897280 CPUUsageNSec=478522976000 
upstream MemoryPeak=95313920 CPUUsageNSec=2351807000 

