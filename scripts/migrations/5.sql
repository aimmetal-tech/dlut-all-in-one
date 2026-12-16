-- 事项任务保留上次失败分类；available 为 NULL 表示暂停，不能被普通轮询领取。
ALTER TABLE jobs ADD COLUMN extractor integer NOT NULL DEFAULT 0,
  ADD COLUMN failure text,
  ALTER COLUMN available DROP NOT NULL;
