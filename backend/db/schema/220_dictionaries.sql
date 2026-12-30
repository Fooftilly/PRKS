-- Dictionaries for looking up a word while reading (#2349). The entries are
-- public data of Wiktionary, the same for every Library, so one copy serves
-- the installation. prks.library_dictionaries says which Libraries use it;
-- the copy goes when the last one removes it.

CREATE TABLE prks.dictionaries (
  language    text PRIMARY KEY CHECK (language IN ('en', 'sh')),
  state       text NOT NULL CHECK (state IN ('loading', 'ready', 'failed')),
  job_id      uuid NOT NULL,          -- only the job named here may write entries
  error       text CHECK (error IN ('unreachable', 'broken', 'storage', 'stopped')),
  read_bytes  bigint NOT NULL DEFAULT 0 CHECK (read_bytes >= 0),
  total_bytes bigint CHECK (total_bytes > 0),
  entries     integer NOT NULL DEFAULT 0 CHECK (entries >= 0),
  published   timestamptz,            -- when the source made the file
  CHECK ((state = 'failed') = (error IS NOT NULL))
);

CREATE TABLE prks.library_dictionaries (
  library_id text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  language   text NOT NULL REFERENCES prks.dictionaries,
  PRIMARY KEY (library_id, language)
);
CREATE INDEX library_dictionaries_language ON prks.library_dictionaries (language);

-- One row per word and kind, in the order of the source. `head` and `keys`
-- are search_norm of the word, and of the word with its inflected forms.
-- `meanings` are the English words that a Serbo-Croatian word translates. A
-- row with `lemmas` has no senses: it is a form of those words.
CREATE TABLE prks.dictionary_entries (
  language     text NOT NULL,
  position     integer NOT NULL,
  word         text NOT NULL,
  head         text COLLATE "C" NOT NULL,
  kind         text NOT NULL,
  sound        text,
  senses       text[] NOT NULL,
  translations text[] NOT NULL,
  meanings     text[] NOT NULL,
  lemmas       text[] NOT NULL,
  keys         text[] NOT NULL,
  PRIMARY KEY (language, position)
) PARTITION BY LIST (language);
CREATE TABLE prks.dictionary_entries_en PARTITION OF prks.dictionary_entries FOR VALUES IN ('en');
CREATE TABLE prks.dictionary_entries_sh PARTITION OF prks.dictionary_entries FOR VALUES IN ('sh');
CREATE INDEX dictionary_entries_keys ON prks.dictionary_entries USING gin (keys);
CREATE INDEX dictionary_entries_meanings ON prks.dictionary_entries USING gin (meanings);
CREATE INDEX dictionary_entries_head ON prks.dictionary_entries (head);

-- TRUNCATE gives the space of a removed dictionary back at once. The runtime
-- role holds no TRUNCATE, so it empties one dictionary through this function.
CREATE FUNCTION prks.clear_dictionary(language text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF language NOT IN ('en', 'sh') THEN
    RAISE EXCEPTION 'no such dictionary';
  END IF;
  EXECUTE format('TRUNCATE prks.%I', 'dictionary_entries_' || language);
END
$$;
REVOKE ALL ON FUNCTION prks.clear_dictionary(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION prks.clear_dictionary(text) TO prks_runtime;
