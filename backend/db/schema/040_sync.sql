-- Sync identity, revisions and the operation ledger (docs/postgresql-architecture.md
-- §6.2, §6.6). The durable-operation semantics stay those of
-- docs/local-first-sync.md; only the storage moves (PG18).

CREATE TABLE prks.devices (            -- client/sync identity, never authentication
  id         uuid NOT NULL,            -- the browser's device_id
  user_id    text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  label      text,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE prks.entity_revisions (
  library_id text   NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  scope_type text   NOT NULL,
  scope_id   text   NOT NULL,          -- canonical JSON array text, unchanged format
  revision   bigint NOT NULL CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (library_id, scope_type, scope_id)
);

CREATE TABLE prks.sync_operations (
  op_id          uuid PRIMARY KEY,
  library_id     text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  device_id      uuid NOT NULL,
  user_id        text NOT NULL REFERENCES prks.users,
  operation_type text NOT NULL,
  entity_type    text NOT NULL,
  entity_id      text NOT NULL,
  request_sha256 bytea NOT NULL,
  status         text NOT NULL,
  http_status    smallint NOT NULL,
  result         jsonb NOT NULL,
  applied_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, device_id) REFERENCES prks.devices (user_id, id)
);
CREATE INDEX sync_operations_device ON prks.sync_operations (device_id, applied_at);

-- The outcome of a keyed mutation (#822, backend/domain/request_outcomes.py).
-- The request claims its key in the transaction of its effect and stores its
-- answer there; a client that lost the answer closes the key. The first
-- writer wins, so a closed key never commits and a committed key keeps its
-- answer. Work ids in an answer are not foreign keys: the answer stays the
-- same after a Work is merged or deleted.
CREATE TABLE prks.request_outcomes (
  library_id     text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  request_key    uuid NOT NULL,
  user_id        text NOT NULL REFERENCES prks.users,
  outcome        text NOT NULL CHECK (outcome IN ('committed', 'closed')),
  route          text,
  request_sha256 text CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  response       jsonb CHECK (jsonb_typeof(response) = 'object'),
  decided_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (library_id, request_key),
  CHECK ((outcome = 'committed') = (route IS NOT NULL AND request_sha256 IS NOT NULL AND response IS NOT NULL))
);
