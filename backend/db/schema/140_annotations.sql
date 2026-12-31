-- PDF annotations (docs/postgresql-architecture.md §6.5, §7.4;
-- docs/work-identity-model.md §6). L-A-1 (#635) owns this file.
--
-- An annotation is drawn on one file's pages, so it belongs to that file's
-- Asset, never to the Work: its identity is `(asset_id, id)` because the
-- viewer mints `id`, and one id embedded in two copies of a PDF names two
-- annotations. `work_id` is the Asset's Work, kept by the composite key's
-- ON UPDATE CASCADE when a Manifestation (and so its Assets) moves; the key
-- includes `library_id`, so an annotation never pairs with another Library's
-- Asset.
--
-- The first-class columns are those of `backend/pdf_annotations.py`
-- (`normalize_annotation`); `geometry` holds every other field the viewer
-- sent, as one JSON object. The Asset's
-- `canonical_annotation_set_revision` counts changes to the set and its
-- `materialized_pdf_annotation_revision` says which one the stored bytes
-- embed; `pdf_missing_annotation_ids` names the annotations of that set the
-- bytes lack, because the viewer could not draw them. Each annotation's
-- revision scope is `asset-annotation/[asset, id]` in `entity_revisions`, so
-- a deleted annotation leaves its scope behind.
--
-- `marked_text` is the text a highlight or another text markup covers, read
-- from the PDF by a job (`backend/domain/annotations/marked_text.py`), and
-- `marked_sha256` the document it was read from: the Asset's `ingest_sha256`
-- then, NULL while nothing was read for this place. `marked_failed` tells a
-- PDF that could not be read from one without text there. A replaced PDF keeps
-- the text, which then belongs to an earlier file.
--
-- An annotation owns a revision scope, so it never cascades away (§5.2): the
-- Asset key is NO ACTION, and a Work delete removes the Work's annotations
-- and tombstones their scopes before it deletes the Assets
-- (`backend/domain/annotations/store.py` `release_work`).

-- The rectangles a text markup covers, NULL for any other annotation. A markup
-- without lines covers its `rect`, as the viewer draws it.
CREATE FUNCTION prks.marked_rects(type text, geometry jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
BEGIN ATOMIC
  SELECT CASE
    WHEN jsonb_typeof(geometry->'segmentRects') = 'array' AND geometry->'segmentRects' <> '[]'::jsonb
      THEN geometry->'segmentRects'
    WHEN lower(type) IN ('9', '10', '11', '12', 'highlight', 'underline', 'squiggly', 'strike', 'strikeout')
         AND jsonb_typeof(geometry->'rect') = 'object'
      THEN jsonb_build_array(geometry->'rect')
  END;
END;

CREATE TABLE prks.annotations (
  library_id text NOT NULL,
  asset_id   text NOT NULL,
  id         text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
  work_id    text NOT NULL,                 -- the Asset's Work, kept by cascade
  type       text NOT NULL DEFAULT '',
  content    text NOT NULL DEFAULT '',      -- the comment
  page_index integer CHECK (page_index >= 0),
  color      text NOT NULL DEFAULT '',
  geometry   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(geometry) = 'object'),
  marked_text   text NOT NULL DEFAULT '' CHECK (char_length(marked_text) <= 10000),
  marked_sha256 text CHECK (marked_sha256 ~ '^[0-9a-f]{64}$'),
  marked_failed boolean NOT NULL DEFAULT false CHECK (NOT marked_failed OR (marked_text = '' AND marked_sha256 IS NOT NULL)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, id),
  CONSTRAINT annotations_asset_fkey FOREIGN KEY (library_id, asset_id, work_id)
    REFERENCES prks.assets (library_id, id, work_id) ON UPDATE CASCADE
);
CREATE INDEX annotations_asset ON prks.annotations (library_id, asset_id, work_id);
CREATE INDEX annotations_work ON prks.annotations (library_id, work_id);
