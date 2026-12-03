#!/usr/bin/env python3
import json, subprocess, sys, re, glob, os, datetime as dt
name = sys.argv[1]
R = f'/var/tmp/bb-e2e/runs/{name}'
PSQL = '/nix/store/p03v87wgjmqrb0nn7fqh60pf58nyggj7-postgresql-16.16/bin/psql'
def q(sql):
    out = subprocess.run([PSQL,'-h','/var/tmp/bb-e2e','-p','55432','-U','postgres','-At',f'bb_{name}','-c',f'select coalesce(json_agg(t),$$[]$$::json) from ({sql}) t'],capture_output=True,text=True,check=True).stdout
    return json.loads(out)
def ts(s): return dt.datetime.fromisoformat(s.replace('Z','+00:00'))
def fmt(sec):
    if sec is None: return '-'
    sec = int(round(sec)); return f'{sec//3600}:{sec%3600//60:02d}:{sec%60:02d}'
meta = json.load(open(f'{R}/runs.json'))
sub = ts(meta['submitted_at'])
jobs = q("select j.id job_id, j.run_id, r.state, r.updated_at, j.state jstate from bb_jobs j join bb_runs r on r.id=j.run_id where j.job_type<>'parse'")
spans = q("select job_id, stage, step_key, status, duration_ms, attributes, started_at from bb_performance_spans where job_id is not null")
attempts = q("select job_id, status, count(*) n from bb_model_call_attempts group by 1,2")
order = {r['run_id']: r['job'] for r in meta['runs']}
rows = []
for j in sorted(jobs, key=lambda j: order.get(j['run_id'], 99)):
    S = [s for s in spans if s['job_id'] == j['job_id']]
    def dur(step, stage=None, agg=sum):
        v = [float(s['duration_ms']) for s in S if s['step_key']==step and (stage is None or s['stage']==stage) and s['duration_ms'] is not None]
        return agg(v)/1000 if v else None
    allex = [s for s in S if s['step_key']=='model.exec']
    ex = [s for s in allex if int((s['attributes'] or {}).get('tool_observed_start_count') or 0)>0 or s['status']=='running']
    readers = len(allex)-len(ex)
    tools = [s for s in S if s['step_key']=='model.tool' and s['duration_ms'] is not None]
    gw = sum(int((s['attributes'] or {}).get('gateway_request_count') or 0) for s in allex)
    end = ts(j['updated_at']) if j['state'] in ('succeeded','failed','cancelled','needs_input') or j['jstate'] in ('succeeded','failed') else None
    rows.append(dict(job=order.get(j['run_id']), state=j['state'], total=(end-sub).total_seconds() if end else None,
      queue=dur('job.queue_wait'), model=dur('stage.execute','model_generation'), word=dur('stage.execute','word_delivery'),
      segments=len(ex), readers=readers, gw=gw, tools=len(tools), tool_avg=(sum(float(t['duration_ms']) for t in tools)/len(tools)/1000) if tools else None,
      cap_wait=dur('model.capacity.wait'),
      attempts={a['status']:a['n'] for a in attempts if a['job_id']==j['job_id']}))
ends = [r['total'] for r in rows if r['total'] is not None]
cli = [json.loads(l) for l in open(f'{R}/cli.jsonl') if l.strip()] if os.path.exists(f'{R}/cli.jsonl') else []
fin = [c for c in cli if c.get('ev') in ('done','budget_exceeded')]
up = [json.loads(l) for l in open(f'{R}/upstream.jsonl') if l.strip()]
turns = [u for u in up if u.get('kind')=='turn']
blocked = 0
for f in glob.glob(f'{R}/logs/worker-*.log'):
    blocked += open(f, errors='ignore').read().count('run_claim_blocked')
res = {}
if os.path.exists(f'{R}/resources.txt'): res = open(f'{R}/resources.txt').read()
summary = dict(run=name, jobs=len(rows), batch=max(ends) if len(ends)==len(rows) and ends else None,
  states={s:sum(1 for r in rows if r['state']==s) for s in set(r['state'] for r in rows)},
  contexts=sum(1 for c in cli if c.get('ev')=='start'), budget_exceeded=sum(1 for c in cli if c.get('ev')=='budget_exceeded'),
  compactions=sum(1 for c in cli if c.get('ev')=='compact'), cli_turns=sum(c.get('turns',0) for c in fin),
  views=sum(c.get('view',0) for c in fin), view_items=sum(c.get('view_items',0) for c in fin),
  view_errors=sum(1 for c in cli if c.get('ev')=='view_error'),
  upstream_requests=len(up), turn_requests=len(turns), compact_requests=sum(1 for u in up if u.get('kind')=='compact'),
  reader_requests=sum(1 for u in up if u.get('kind')=='reader'),
  max_request_bytes=max((u['bytes'] for u in turns), default=0), max_images_in_request=max((u['images'] for u in turns), default=0),
  image_bytes_sent=sum(u.get('imageBytes',0) for u in up), input_tokens=sum(u.get('tokens',0) for u in up),
  avg_turn_ms=round(sum(u['ms'] for u in turns)/len(turns)) if turns else None, run_claim_blocked=blocked)
print(json.dumps(summary, ensure_ascii=False))
print('| 任务 | 状态 | 总耗时 | 排队 | 模型阶段 | Word交付 | 主模型段数 | 看图子代理 | 网关请求 | 工具调用 | 平均工具耗时 | 调用尝试 |')
print('|---|---|---|---|---|---|---|---|---|---|---|---|')
for r in rows:
    print(f"| {r['job']} | {r['state']} | {fmt(r['total'])} | {fmt(r['queue'])} | {fmt(r['model'])} | {fmt(r['word'])} | {r['segments']} | {r['readers']} | {r['gw']} | {r['tools']} | {r['tool_avg'] and round(r['tool_avg'],1)}s | {json.dumps(r['attempts'])} |")
if res: print(res)
json.dump(dict(summary=summary, rows=rows), open(f'{R}/analysis.json','w'), ensure_ascii=False, default=str)

