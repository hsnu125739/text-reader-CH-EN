-- S9 後端補強：通行碼失敗節流計數＋配額異常記錄。
-- 部署順序：先套用本 migration，再部署 Worker（見 docs/DEPLOYMENT.md）。
CREATE TABLE IF NOT EXISTS auth_failures (
  key TEXT NOT NULL PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quota_anomalies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  tier TEXT NOT NULL,
  chars INTEGER NOT NULL,
  month_key TEXT NOT NULL
);
