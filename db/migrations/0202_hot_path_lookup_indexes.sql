-- Index the lookups that the dashboard, artifact naming and minute-by-minute billing audit
-- make on every call. Without them each lookup scans the whole table, so its cost grew with
-- every customer's history instead of with the caller's own rows.
CREATE INDEX IF NOT EXISTS bb_credit_events_reservation_kind_idx
  ON bb_credit_events(reservation_id,kind) WHERE reservation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bb_prospectus_selection_owner_version_idx
  ON bb_prospectus_selection(owner_user_id,version_id) WHERE version_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bb_review_artifacts_owner_artifact_idx
  ON bb_review_artifacts(owner_user_id,artifact_id,artifact_version);
