-- Users, Libraries, memberships, sessions, the login attempt limiter,
-- login-device tokens, passkeys, session ceremonies, security notices, recovery codes and bootstrap tokens (docs/postgresql-architecture.md
-- §6.2, §9). L-ID-1 owns this file after PG-2.

CREATE TABLE prks.users (
  id            text PRIMARY KEY CHECK (id ~ '^U-[0-9A-F]{32}$'),
  login_name    text NOT NULL,
  -- Identity key of the login name (§8.1); unique, so two spellings of one
  -- name are one account.
  login_key     text NOT NULL GENERATED ALWAYS AS (prks.identity_key(login_name)) STORED
                UNIQUE CHECK (login_key <> ''),
  display_name  text NOT NULL,
  password_hash text,                  -- argon2id; NULL until set
  disabled_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prks.libraries (
  id              text PRIMARY KEY CHECK (id ~ '^LIB-[0-9A-F]{32}$'),
  name            text NOT NULL,
  maintenance     text CHECK (maintenance IN ('restore', 'rebuild')),
  maintenance_run uuid,                -- the restore/rebuild run that set it (§11.4)
  epoch           bigint NOT NULL DEFAULT 1 CHECK (epoch >= 1),  -- +1 on every restore (§11.4)
  -- Folding of the last completed search+text rebuild (§8.6). A new Library
  -- has nothing to fold, so it starts with the current folding.
  search_folding  text DEFAULT prks.search_folding(),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE prks.library_memberships (
  library_id text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  user_id    text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner', 'editor', 'reader')),
  -- The member's own choice: false keeps no search (`196_recent_activity.sql`).
  keeps_searches boolean NOT NULL DEFAULT true,
  -- A search from before it is not kept, also when it arrives later.
  searches_cleared_at timestamptz,
  -- Orders the lists of what the member did last, for a device that gets two of them.
  activity_changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (library_id, user_id)
);

CREATE TABLE prks.sessions (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  -- the cookie holds the token, the database its hash
  token_sha256 bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  user_id      text NOT NULL,
  library_id   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  -- the last proof of a passkey or recovery code: the second step of the
  -- sign-in, or a step-up since (§9.3)
  stepped_up_at timestamptz,
  -- What the lists of sessions show of the device (domain/identity/session_device.py);
  -- NULL: not known. The User-Agent header itself is never stored.
  browser       text CHECK (browser IN ('Chrome', 'Edge', 'Firefox', 'Opera', 'Safari', 'Samsung Internet')),
  system        text CHECK (system IN ('Android', 'ChromeOS', 'Linux', 'Windows', 'iPad', 'iPhone', 'macOS')),
  trusted       boolean,
  device_name   text CHECK (char_length(device_name) BETWEEN 1 AND 60),
  -- the login device that keeps device_name for the next sign-in
  device_sha256 bytea CHECK (octet_length(device_sha256) = 32),
  FOREIGN KEY (library_id, user_id)    -- a session exists only while its membership does
    REFERENCES prks.library_memberships ON DELETE CASCADE
);
CREATE INDEX sessions_user_id ON prks.sessions (user_id);
CREATE INDEX sessions_expires_at ON prks.sessions (expires_at);

-- Login attempt limiter (§9.3). One row per key: `acct:<login_key>`,
-- `ip:<address or IPv6 /64>`, `dev:<login-device token hash, hex>` or
-- `reauth:<user id>` (current-password checks of a signed-in user). Each
-- attempt is counted by one upsert committed on its own, before any password
-- check; a window older than the configured length starts over at 1.
CREATE TABLE prks.login_attempts (
  key          text PRIMARY KEY CHECK (key ~ '^(acct|ip|dev|reauth):.+$'),
  attempts     integer NOT NULL CHECK (attempts >= 1),
  window_start timestamptz NOT NULL
);
CREATE INDEX login_attempts_window_start ON prks.login_attempts (window_start);

-- Known login devices (§9.3, the OWASP device-cookie pattern). The
-- `prks_login_device` cookie holds a 256-bit token; the database keeps only
-- its SHA-256. Every successful password login deletes the token it
-- presented and stores a new one, so a token is valid for one year from its
-- creation and until its next successful use. `last_used_at` records the
-- last attempt it gated; expired rows are deleted by `sessions.prune`.
CREATE TABLE prks.login_device_tokens (
  token_sha256 bytea PRIMARY KEY CHECK (octet_length(token_sha256) = 32),
  user_id      text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  -- what the user calls this device; it moves to the token that replaces this one
  name         text CHECK (char_length(name) BETWEEN 1 AND 60)
);
CREATE INDEX login_device_tokens_user_id ON prks.login_device_tokens (user_id);
CREATE INDEX login_device_tokens_created_at ON prks.login_device_tokens (created_at);

-- One-time password setup codes (§9.3). A code lets its holder choose the
-- account's password once, before `expires_at`, and register the account's
-- first passkey. The database keeps only the SHA-256 of a code; one row per
-- account, so a new code replaces the old. Setting the password deletes the
-- row. `passkey_challenge` is the open registration challenge, if any.
CREATE TABLE prks.account_setup_codes (
  user_id           text PRIMARY KEY REFERENCES prks.users ON DELETE CASCADE,
  token_sha256      bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  passkey_challenge bytea CHECK (octet_length(passkey_challenge) = 32),
  CHECK (expires_at > created_at)
);

-- Passkeys (WebAuthn public key credentials, §9.3). Every account signs in
-- with its password and then one of its passkeys. `public_key` is the COSE
-- key the authenticator registered; `sign_count` the last signature counter
-- it reported (0 when it keeps none).
CREATE TABLE prks.passkeys (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  credential_id bytea NOT NULL UNIQUE CHECK (octet_length(credential_id) BETWEEN 16 AND 1023),
  public_key    bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 2048),
  sign_count    bigint NOT NULL DEFAULT 0 CHECK (sign_count BETWEEN 0 AND 4294967295),
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX passkeys_user_id ON prks.passkeys (user_id);

-- Open WebAuthn ceremonies of signed-in sessions (§9.3): a step-up or a new
-- passkey. One per session, so a new one replaces the old; the first answer
-- deletes it, so a challenge is answered at most once.
CREATE TABLE prks.session_ceremonies (
  session_id uuid PRIMARY KEY REFERENCES prks.sessions ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('step_up', 'add_passkey')),
  challenge  bytea NOT NULL CHECK (octet_length(challenge) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);

-- Sign-ins that passed the password and wait for a passkey or a recovery
-- code (§9.3). The `prks_sign_in` cookie holds a 256-bit token; the database
-- keeps its SHA-256. The second step deletes the row whether it succeeds or
-- not, so a challenge is answered at most once. The row keeps what the final
-- step needs: the password hash that matched (a change since refuses the
-- sign-in), the limiter key that gated the attempt and the login device it
-- presented.
CREATE TABLE prks.pending_sign_ins (
  token_sha256  bytea PRIMARY KEY CHECK (octet_length(token_sha256) = 32),
  user_id       text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  challenge     bytea NOT NULL CHECK (octet_length(challenge) = 32),
  password_hash text NOT NULL,
  gating_key    text NOT NULL,
  device_sha256 bytea CHECK (octet_length(device_sha256) = 32),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX pending_sign_ins_user_id ON prks.pending_sign_ins (user_id);
CREATE INDEX pending_sign_ins_expires_at ON prks.pending_sign_ins (expires_at);

-- Security notices to the account's holder (ASVS 6.3.5, 6.3.7): one row per
-- kind, counted. Every write takes a new seq, so a dismissal deletes only the
-- rows its reader saw. The sessions.prune job deletes rows past their lifetime.
-- MAXVALUE keeps every version exact as a JSON number in a browser (2^53 - 1).
CREATE SEQUENCE prks.account_notice_seq MAXVALUE 9007199254740991;
CREATE TABLE prks.account_notices (
  user_id  text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  kind     text NOT NULL CHECK (kind IN (
             'sign_in_failed', 'second_step_missed', 'new_device', 'password_changed', 'password_reset',
             'passkey_added', 'passkey_removed', 'passkeys_reset', 'recovery_codes_replaced')),
  count    bigint NOT NULL CHECK (count > 0),
  first_at timestamptz NOT NULL,
  last_at  timestamptz NOT NULL,
  seq      bigint NOT NULL,
  PRIMARY KEY (user_id, kind),
  CHECK (last_at >= first_at)
);
CREATE INDEX account_notices_last_at ON prks.account_notices (last_at);

-- Recovery codes (§9.3): single-use lookup secrets of 120 random bits that
-- stand in for a passkey at sign-in. The database keeps only their SHA-256.
-- A new set replaces the old one.
CREATE TABLE prks.recovery_codes (
  user_id     text NOT NULL REFERENCES prks.users ON DELETE CASCADE,
  code_sha256 bytea NOT NULL CHECK (octet_length(code_sha256) = 32),
  -- every code of one set has the same id: a replacement names the set it replaces
  set_id      uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code_sha256)
);

-- One-time bootstrap tokens (§9.2). The database keeps only the SHA-256 of a
-- token. At most one token is outstanding (neither consumed nor revoked):
-- issuing a token revokes the one before it, and setup consumes it in the
-- transaction that marks the instance ready.
CREATE TABLE prks.bootstrap_tokens (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  token_sha256 bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  revoked_at   timestamptz,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX bootstrap_tokens_one_outstanding ON prks.bootstrap_tokens ((true))
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
