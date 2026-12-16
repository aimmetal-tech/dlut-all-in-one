-- 旧的单会话继续使用 default，保留原轮次和并发版本号。
ALTER TABLE conversations ADD COLUMN id text NOT NULL DEFAULT 'default',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE turns ADD COLUMN conversation_id text NOT NULL DEFAULT 'default';
ALTER TABLE turns DROP CONSTRAINT turns_user_id_fkey, DROP CONSTRAINT turns_pkey;
ALTER TABLE conversations DROP CONSTRAINT conversations_pkey, ADD PRIMARY KEY (user_id,id);
ALTER TABLE turns ADD PRIMARY KEY (user_id,conversation_id,position),
  ADD FOREIGN KEY (user_id,conversation_id) REFERENCES conversations(user_id,id);
CREATE INDEX conversations_recent ON conversations(user_id,updated_at DESC);
UPDATE proposals SET channel='web:default' WHERE channel='web';
UPDATE commands SET token='web:default:' || substr(token,5) WHERE starts_with(token,'web:');

-- 清空 QQ 对话时失效在途回答，不改变机器人绑定和提醒队列。
ALTER TABLE bindings ADD COLUMN chat_epoch bigint NOT NULL DEFAULT 0;
