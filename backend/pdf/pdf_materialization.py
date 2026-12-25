"""PDF annotation materialization lag tracking.

Canonical annotation metadata and managed PDF bytes are separate. Semantic
ACK of CREATE/SET/DELETE must never wait on a multi-MB PDF upload.

`works.canonical_annotation_set_revision` advances when annotation meaning
changes. `works.materialized_pdf_annotation_revision` advances only when the
managed PDF bytes have been rebuilt to embed that annotation generation.

Equal ⇒ PDF bytes match metadata. Canonical ahead ⇒
`ANNOTATION_MATERIALIZATION_STALE` (rebuild; never a user-facing binary conflict).

Materialization may only claim an *acknowledged* generation: the client must
send `materialized_annotation_set_revision` equal to the current canonical
generation. A future or arbitrary generation must never clear stale. It also
names the document the viewer rendered (`source_sha256`): an open viewer can
learn the current generation of a document that replaced its own.
"""

STALE_CODE = "ANNOTATION_MATERIALIZATION_STALE"
DOCUMENT_REPLACED_CODE = "ANNOTATION_DOCUMENT_REPLACED"
