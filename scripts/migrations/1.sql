CREATE TABLE users (
  id text PRIMARY KEY, username text NOT NULL, salt text NOT NULL, password_hash text NOT NULL, admin integer NOT NULL
);
CREATE UNIQUE INDEX usernames ON users(lower(username));
CREATE TABLE invites (
  id text PRIMARY KEY, digest text UNIQUE NOT NULL, hint text NOT NULL, issuer text REFERENCES users,
  created bigint NOT NULL, expires bigint NOT NULL, redeemed_by text REFERENCES users, revoked integer DEFAULT 0
);
CREATE TABLE sessions (digest text PRIMARY KEY, user_id text REFERENCES users, expires bigint NOT NULL);
CREATE TABLE conversations (user_id text PRIMARY KEY, revision bigint NOT NULL);
CREATE TABLE turns (user_id text REFERENCES conversations, position bigint NOT NULL, content jsonb NOT NULL,
  PRIMARY KEY(user_id, position));

CREATE TABLE profiles (
  "user" TEXT PRIMARY KEY, level TEXT DEFAULT '', major TEXT DEFAULT '', preferences TEXT DEFAULT '',
  year TEXT, term TEXT, synced integer DEFAULT 0, updated bigint DEFAULT 0, revision bigint DEFAULT 1, campus text DEFAULT ''
);
CREATE TABLE follows (
  id TEXT PRIMARY KEY, "user" TEXT NOT NULL, text TEXT NOT NULL, once_only bigint NOT NULL,
  until_day TEXT NOT NULL, created bigint NOT NULL, policy text DEFAULT '{}', status text DEFAULT 'active', locked text, source text DEFAULT 'user', revision bigint DEFAULT 1, UNIQUE("user",text)
);
CREATE TABLE proposals (
  "user" TEXT, channel TEXT, change TEXT, expires bigint, PRIMARY KEY("user",channel)
);
CREATE TABLE robots (bot TEXT PRIMARY KEY, seen bigint);
CREATE TABLE bindings (
  "user" TEXT PRIMARY KEY, bot TEXT, qq TEXT UNIQUE, version TEXT UNIQUE, enabled bigint, since bigint
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, "user" TEXT, bot TEXT, qq TEXT, question TEXT, refs TEXT, message TEXT,
  state TEXT, stamp bigint, UNIQUE(bot,qq,message)
);
CREATE TABLE incoming (
  bot TEXT, qq TEXT, message TEXT, PRIMARY KEY(bot,qq,message)
);
CREATE TABLE consumed (key TEXT PRIMARY KEY, version bigint);
CREATE TABLE matters (
  id TEXT PRIMARY KEY, version bigint, key TEXT, facts TEXT, notice TEXT, state TEXT,
  observed bigint, silent bigint, change TEXT, ends bigint
);
CREATE TABLE matter_sources (
  matter TEXT, key TEXT, version bigint, facts TEXT, notice TEXT, current bigint,
  PRIMARY KEY(matter,key,version)
);
CREATE INDEX source_changes ON matter_sources(key,current);
CREATE TABLE reviews (
  "user" TEXT, concern TEXT, revision bigint, matter TEXT, version bigint, result TEXT,
  PRIMARY KEY("user",concern,revision,matter,version)
);
CREATE TABLE impacts (
  "user" TEXT, matter TEXT, version bigint, detail TEXT, state TEXT, created bigint,
  seen bigint, attending integer DEFAULT 0, snooze bigint, PRIMARY KEY("user",matter)
);
CREATE TABLE outcomes (
  "user" TEXT, matter TEXT, version bigint, action TEXT, target TEXT, stamp bigint
);
CREATE INDEX outcome_lookup ON outcomes("user",matter,action);
CREATE TABLE muted ("user" TEXT,category TEXT,PRIMARY KEY("user",category));
CREATE TABLE commands ("user" TEXT, token TEXT, response TEXT, PRIMARY KEY("user",token));
CREATE TABLE agenda_queue (
  id TEXT PRIMARY KEY, "user" TEXT, matter TEXT, version bigint, purpose TEXT, planned bigint,
  available bigint, expires bigint, state TEXT, reason TEXT, batch TEXT, attempts bigint DEFAULT 0,
  policy bigint DEFAULT 1, binding TEXT, stamp bigint
);
CREATE INDEX due_agenda ON agenda_queue(state,available);
CREATE INDEX user_agenda ON agenda_queue("user",matter);
CREATE TABLE learning ("user" TEXT PRIMARY KEY, enabled bigint);
CREATE TABLE signals (
  "user" TEXT,topic TEXT,day TEXT,action TEXT,count bigint,PRIMARY KEY("user",topic,day,action)
);
CREATE TABLE rule_modes (rule TEXT PRIMARY KEY, enabled bigint, stamp bigint);
CREATE TABLE evaluations (
  id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  "user" TEXT,matter TEXT,version bigint,rule TEXT,level TEXT,reason TEXT,mode TEXT,
  planned bigint,deadline bigint,stamp bigint,seen bigint,review TEXT,
  PRIMARY KEY("user",matter,version,rule)
);
CREATE INDEX rule_time ON evaluations(rule,stamp);
CREATE TABLE changes ("user" TEXT,action TEXT,stamp bigint);
CREATE TABLE deliveries (
  "user" TEXT, plan TEXT, batch TEXT, state TEXT, claimed bigint, received bigint,
  PRIMARY KEY(plan,batch)
);

INSERT INTO rule_modes(rule,enabled,stamp) VALUES ('本人义务',1,0),('本人考试',1,0),('日程变更',1,0);
CREATE INDEX pending_messages ON messages("user",stamp DESC);
CREATE INDEX pending_impacts ON impacts("user",state);

CREATE TABLE feeds (source text PRIMARY KEY, checked bigint NOT NULL, archived bigint, partial boolean NOT NULL,
  stale boolean NOT NULL, baseline boolean DEFAULT false);
CREATE TABLE notices (
  key text PRIMARY KEY, source text NOT NULL, title text NOT NULL, date text NOT NULL, url text NOT NULL,
  text text NOT NULL DEFAULT '', attachments jsonb NOT NULL DEFAULT '[]', fetched bigint, stale boolean DEFAULT false,
  live boolean DEFAULT false, version bigint, terms text[] NOT NULL DEFAULT '{}', size integer DEFAULT 0
);
CREATE INDEX notices_date ON notices(date DESC, key DESC);
CREATE INDEX notices_source_date ON notices(source,date DESC,key DESC);
CREATE INDEX notice_terms ON notices USING gin(terms);
CREATE TABLE notice_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, key text NOT NULL, hash text NOT NULL, observed bigint NOT NULL,
  kind text NOT NULL, silent integer NOT NULL, snapshot jsonb NOT NULL
);
CREATE INDEX notice_versions_key ON notice_versions(key,id DESC);
CREATE TABLE notice_facts (key text, hash text, extractor integer, facts text NOT NULL, PRIMARY KEY(key,hash,extractor));
CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, task text NOT NULL, key text NOT NULL, version bigint NOT NULL,
  priority integer NOT NULL, available bigint NOT NULL DEFAULT 0, attempts integer NOT NULL DEFAULT 0,
  lease text, UNIQUE(task,key)
);
CREATE INDEX jobs_ready ON jobs(task,priority DESC,available,id);
CREATE TABLE files (
  digest text PRIMARY KEY, bytes bigint NOT NULL, media text NOT NULL, created bigint NOT NULL
);
CREATE TABLE attachments (
  key text, version bigint REFERENCES notice_versions, id text, name text NOT NULL, url text NOT NULL,
  state text NOT NULL DEFAULT 'pending', digest text REFERENCES files, reason text, checked bigint,
  PRIMARY KEY(key,version,id)
);
CREATE INDEX file_sources ON attachments(url,checked DESC);
CREATE TABLE passages (
  key text, version bigint REFERENCES notice_versions, part text, position integer, body text NOT NULL,
  location text NOT NULL, terms text[] NOT NULL, hash text NOT NULL, model text, embedding vector(1024),
  PRIMARY KEY(key,version,part,position)
);
CREATE INDEX passage_terms ON passages USING gin(terms);
CREATE INDEX reusable_embeddings ON passages(hash,model) WHERE embedding IS NOT NULL;
CREATE TABLE wiki_rules (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, topic text NOT NULL, subject text NOT NULL,
  scope text NOT NULL, rule text NOT NULL, start_day text, end_day text, evidence jsonb NOT NULL,
  state text NOT NULL, created bigint NOT NULL, terms text[] NOT NULL, hash text UNIQUE NOT NULL
);
CREATE INDEX wiki_terms ON wiki_rules USING gin(terms);
CREATE TABLE wiki_sources (
  rule_id bigint REFERENCES wiki_rules, key text, version bigint REFERENCES notice_versions,
  PRIMARY KEY(rule_id,key,version)
);
CREATE INDEX wiki_dependencies ON wiki_sources(key,version);
