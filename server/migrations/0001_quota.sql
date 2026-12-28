CREATE TABLE IF NOT EXISTS tts_quota (
  month_key TEXT NOT NULL,
  tier TEXT NOT NULL,
  used_chars INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month_key, tier)
);

CREATE TABLE IF NOT EXISTS ai_daily_quota (
  date_key TEXT NOT NULL PRIMARY KEY,
  request_count INTEGER NOT NULL DEFAULT 0
);
