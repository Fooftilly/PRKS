-- Passages (#50; docs/passages.md). A Passage quotes one place in one file.
--
-- It belongs to that file's Asset, never to the Work: page positions and
-- coordinates mean something only in one file. `work_id` is the Asset's
-- Work, kept by the composite key's ON UPDATE CASCADE when the Asset's
-- Manifestation moves. The Manifestation is read from the Asset.
--
-- The source columns are written once. No statement of PRKS updates them:
-- `asset_id`, `source_sha256`, the page indexes, the captured page labels,
-- `quote`, `prefix`, `suffix`, `geometry`, `capture_method`,
-- `capture_detail`. `source_sha256` is the Asset's `document_sha256` at
-- capture, NULL when PRKS kept no pristine bytes: `asset_id` names the file
-- lineage, the hash proves bytes. `page_label_start` and `page_label_end`
-- are the labels the Asset showed at capture; the Asset's labels can change
-- later and these do not.
--
-- `title` is the researcher's handle and the only edited column; `revision`
-- counts its changes. A reading of the quote lives on the record that uses
-- the Passage, never here.
--
-- `annotation_id` names the highlight the Passage was made from and clears
-- when that highlight is deleted. `corrects_passage_id` names an earlier
-- capture on the same Asset that this one corrects and clears when that
-- capture is deleted. Deleting the Asset deletes its Passages.

ALTER TABLE prks.annotations
  ADD CONSTRAINT annotations_library_id_asset_id_id_key UNIQUE (library_id, asset_id, id);

CREATE TABLE prks.passages (
  library_id          text NOT NULL,
  id                  text PRIMARY KEY CHECK (id ~ '^PS-[0-9A-F]{32}$'),
  asset_id            text NOT NULL,
  work_id             text NOT NULL,                 -- the Asset's Work, kept by cascade
  source_sha256       text CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  page_index_start    integer NOT NULL CHECK (page_index_start >= 0),
  page_index_end      integer NOT NULL,
  page_label_start    text NOT NULL DEFAULT '',
  page_label_end      text NOT NULL DEFAULT '',
  quote               text NOT NULL CHECK (char_length(quote) BETWEEN 1 AND 10000
                                           AND quote !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  prefix              text NOT NULL DEFAULT '' CHECK (char_length(prefix) <= 200
                                                      AND prefix !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  suffix              text NOT NULL DEFAULT '' CHECK (char_length(suffix) <= 200
                                                      AND suffix !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  geometry            jsonb NOT NULL CHECK (jsonb_typeof(geometry) = 'array'),
  capture_method      text NOT NULL CHECK (capture_method IN ('pdf_text', 'transcription', 'reader_text')),
  capture_detail      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(capture_detail) = 'object'),
  annotation_id       text,
  corrects_passage_id text,
  title               text NOT NULL DEFAULT '' CHECK (char_length(title) <= 240 AND title = btrim(title)
                                                      AND title !~ '[\x01-\x1f\x7f]|  '),
  revision            bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT passages_pages_check CHECK (page_index_end >= page_index_start),
  CONSTRAINT passages_corrects_check CHECK (corrects_passage_id <> id),
  CONSTRAINT passages_library_id_id_key UNIQUE (library_id, id),
  CONSTRAINT passages_library_id_id_asset_id_key UNIQUE (library_id, id, asset_id),
  CONSTRAINT passages_asset_fkey FOREIGN KEY (library_id, asset_id, work_id)
    REFERENCES prks.assets (library_id, id, work_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT passages_annotation_fkey FOREIGN KEY (library_id, asset_id, annotation_id)
    REFERENCES prks.annotations (library_id, asset_id, id) ON DELETE SET NULL (annotation_id),
  CONSTRAINT passages_corrects_fkey FOREIGN KEY (library_id, corrects_passage_id, asset_id)
    REFERENCES prks.passages (library_id, id, asset_id) ON DELETE SET NULL (corrects_passage_id)
);
CREATE INDEX passages_asset ON prks.passages (library_id, asset_id, work_id);
CREATE INDEX passages_work ON prks.passages (library_id, work_id);
CREATE INDEX passages_annotation ON prks.passages (library_id, asset_id, annotation_id)
  WHERE annotation_id IS NOT NULL;
CREATE INDEX passages_corrects ON prks.passages (library_id, corrects_passage_id)
  WHERE corrects_passage_id IS NOT NULL;
