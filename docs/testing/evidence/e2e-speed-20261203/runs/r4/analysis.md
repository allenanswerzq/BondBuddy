{"run": "r4", "jobs": 6, "batch": 523.954638, "states": {"succeeded": 6}, "contexts": 6, "budget_exceeded": 0, "compactions": 12, "cli_turns": 690, "views": 48, "view_items": 96, "view_errors": 0, "upstream_requests": 750, "turn_requests": 690, "compact_requests": 12, "reader_requests": 48, "max_request_bytes": 454662, "max_images_in_request": 0, "image_bytes_sent": 3346248, "input_tokens": 52756429, "avg_turn_ms": 2109, "run_claim_blocked": 0}
| 任务 | 状态 | 总耗时 | 排队 | 模型阶段 | Word交付 | 主模型段数 | 看图子代理 | 网关请求 | 工具调用 | 平均工具耗时 | 调用尝试 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | succeeded | 0:08:40 | 0:00:01 | 0:07:36 | 0:01:02 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
| 2 | succeeded | 0:08:40 | 0:00:01 | 0:07:32 | 0:01:06 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
| 3 | succeeded | 0:08:39 | 0:00:01 | 0:07:34 | 0:01:02 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
| 4 | succeeded | 0:08:39 | 0:00:01 | 0:07:36 | 0:01:01 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
| 5 | succeeded | 0:08:44 | 0:00:01 | 0:07:38 | 0:01:03 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
| 6 | succeeded | 0:08:43 | 0:00:01 | 0:07:37 | 0:01:04 | 1 | 8 | 125 | 115 | 1.7s | {"completed": 1} |
api MemoryPeak=306987008 CPUUsageNSec=7218977000 
parse MemoryPeak=410959872 CPUUsageNSec=20617709000 
worker-A MemoryPeak=2109861888 CPUUsageNSec=489598672000 
worker-B MemoryPeak=1977757696 CPUUsageNSec=489013210000 
worker-C MemoryPeak=1884483584 CPUUsageNSec=489761044000 
upstream MemoryPeak=92360704 CPUUsageNSec=2224556000 

