#!/bin/bash
for u in $(systemctl --user list-units 'bb-*' --all --no-legend | awk '{print $1}' | grep -v '^bb-e2e-pg.service$'); do systemctl --user stop "$u"; done
systemctl --user reset-failed
systemctl --user list-units 'bb-*' --no-legend | awk '{print $1}'
