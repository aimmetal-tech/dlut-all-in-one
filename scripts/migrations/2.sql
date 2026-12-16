ALTER TABLE notices ADD COLUMN listed bigint;
ALTER TABLE notice_versions ADD COLUMN listed bigint, ADD COLUMN analyzed bigint;
CREATE INDEX version_latency ON notice_versions(observed) WHERE silent=0;
