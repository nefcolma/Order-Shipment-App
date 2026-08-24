export type Env = {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY?: string;
  EASYPOST_API_KEY?: string;
  EASYPOST_WEBHOOK_SECRET?: string;
  SMART_ACCESS_PASSWORD?: string;
};
