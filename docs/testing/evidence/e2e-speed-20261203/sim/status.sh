#!/bin/bash
N=$1; P=/nix/store/p03v87wgjmqrb0nn7fqh60pf58nyggj7-postgresql-16.16/bin/psql
$P -h /var/tmp/bb-e2e -p 55432 -U postgres -At bb_$N -c "select state,count(*) from bb_runs group by 1" 2>&1 | head
echo "upstream $(wc -l < /var/tmp/bb-e2e/runs/$N/upstream.jsonl) cli $(grep -c . /var/tmp/bb-e2e/logs/cli.jsonl)"
tail -n 2 /var/tmp/bb-e2e/logs/cli.jsonl | cut -c1-400
grep -hiE '"level":(50|60)|error' /var/tmp/bb-e2e/runs/$N/logs/worker-*.log | tail -3 | cut -c1-600
