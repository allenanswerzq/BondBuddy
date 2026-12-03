#!/bin/bash
N=$1; R=/var/tmp/bb-e2e/runs/$N
cp /var/tmp/bb-e2e/logs/cli.jsonl $R/cli.jsonl
: > $R/resources.txt
for U in api parse worker-A worker-B worker-C upstream; do
  echo "$U $(systemctl --user show bb-$N-$U -p CPUUsageNSec -p MemoryPeak | tr '\n' ' ')" >> $R/resources.txt
done
python3 /var/tmp/bb-e2e/sim/analyze.py $N > $R/analysis.md
/var/tmp/bb-e2e/sim/stopall.sh
cat $R/analysis.md
