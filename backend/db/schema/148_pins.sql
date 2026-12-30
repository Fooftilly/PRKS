-- Pinned places (#2388): what each member keeps at the top of the sidebar.
-- `backend/domain/activity/pins.py` owns this file.
--
-- One row per member, because the order is one value. `pins` is an array of
-- {"type", "id"} in the order of the sidebar. It names its records without a
-- foreign key: a record that is gone is not read, and the next change drops it.
CREATE TABLE prks.pin_lists (
  library_id text        NOT NULL REFERENCES prks.libraries,
  user_id    text        NOT NULL REFERENCES prks.users,
  pins       jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(pins) = 'array'),
  -- The keys of the changes it took, the newest last. A change that comes twice counts once.
  applied    jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(applied) = 'array'),
  -- Those of the keys whose place a full list did not take.
  refused    jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(refused) = 'array'),
  -- Orders the lists that a device gets.
  changed_at timestamptz NOT NULL,
  PRIMARY KEY (library_id, user_id)
);
