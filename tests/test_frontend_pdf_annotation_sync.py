"""Frontend PDF annotation durable family: registration + Node selftests."""
import pathlib
import re
import subprocess
import unittest

from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / "frontend" / "js"


class PdfAnnotationSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_sync_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_capability_selftests(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_capability_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_adoption_stays_offline_after_async_pending_check(self):
        """The actual PDF adoption branch must not POST after an offline flip."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" /
                         "run_pdf_annotation_adopt_offline_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_materialization_handoff_selftests(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_handoff_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_stale_snapshot_retry_is_single_flight(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_stale_snapshot_retry_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_a_catch_up_counts_as_waiting_until_its_gate(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_catch_up_waiting_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_export_sends_no_claim_known_to_be_stale(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_superseded_claim_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_the_malware_scan_refuses_is_not_sent_again(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_scan_refusal_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_durable_write_does_not_wait_on_materialization_handoff(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_write_handoff_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_a_recorded_edit_is_not_reported_failed_by_its_projection(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_edits_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_open_pdf_takes_an_edit_only_when_it_can_be_saved(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_work_pdf_editing_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_pass_counts_as_saved_only_with_its_bytes(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_export_pass_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_same_document_under_a_new_key_keeps_the_viewer(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_stored_export_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_an_export_keeps_the_passage_source_of_its_document(self):
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_export_passage_source_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_comment_save_selftests(self):
        """#401: every comment edit records an intent; failures are reported."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_annotation_comment_save_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_cow_remount_retry_selftests(self):
        """Behavioral: failed staged remount retries despite live shared viewer."""
        proc = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_pdf_cow_remount_retry_selftest.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)

    def test_the_family_is_registered_everywhere_it_must_be(self):
        families = (
            "CREATE_PDF_ANNOTATION",
            "SET_PDF_ANNOTATION",
            "DELETE_PDF_ANNOTATION",
        )
        store = (FRONTEND / "local-store.js").read_text(encoding="utf-8")
        runtime = (FRONTEND / "sync-runtime.js").read_text(encoding="utf-8")
        diagnostics = (FRONTEND / "sync-diagnostics.js").read_text(encoding="utf-8")
        discard = (FRONTEND / "offline-runtime.js").read_text(encoding="utf-8")
        index = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
        self.assertIn("pdf-annotation-state.js", index)
        for family in families:
            with self.subTest(family=family):
                self.assertIn(family, envelope.supported_operations())
                self.assertIn("'%s'," % family, store)
                self.assertIn("%s: root.prksPdfAnnotationSyncHandler" % family, runtime)
                self.assertIn("%s: workAnd('work-annotations-snapshot')" % family, discard)
        coordinator = runtime[: runtime.index("root.createPrksSyncRuntime = createRuntime;")]
        for leaked in families + ("annotation_id", "pdf-annotation"):
            self.assertNotIn(leaked, coordinator, leaked)

    def test_only_the_state_module_writes_annotation_revisions(self):
        owner = ROOT / "frontend" / "js" / "pdf-annotation-state.js"
        write = re.compile(r"annotationRevisions(?:\.\w+|\[[^\]]+\])?\s*(?:=(?!=)|\+\+|--|[-+*/]=)")
        writers = [
            str(path.relative_to(ROOT))
            for path in (ROOT / "frontend" / "js").rglob("*.js")
            if path != owner and write.search(path.read_text(encoding="utf-8"))
        ]
        self.assertEqual(writers, [])
        self.assertTrue(write.search(owner.read_text(encoding="utf-8")))

    def test_only_the_state_module_writes_the_confirmed_annotation_set(self):
        """`annotationCache` (confirmed bodies) and `annotationState` (their
        revisions and tombstones) change only through the commands of
        pdf-annotation-state.js: an ACK, a snapshot, a "use server" choice
        or a document bind."""
        owner = ROOT / "frontend" / "js" / "pdf-annotation-state.js"
        write = re.compile(r"\bannotation(?:Cache|State)(?:\.\w+|\[[^\]]+\])?\s*(?:=(?!=)|\+\+|--|[-+*/]=)")
        sources = [ROOT / "frontend" / "js" / "pdf-work-runtime.js", *(ROOT / "frontend" / "js").rglob("*.js")]
        writers = sorted({
            str(path.relative_to(ROOT)) for path in sources
            if path != owner and write.search(path.read_text(encoding="utf-8"))
        })
        self.assertEqual(writers, [])
        self.assertTrue(write.search(owner.read_text(encoding="utf-8")))
        for refused in ("runtime.annotationCache = { items: [] };", "runtime.annotationState.known_absent = {};",
                        "rt.annotationCache[k] = v;"):
            self.assertTrue(write.search(refused), refused)
        self.assertIsNone(write.search("if (runtime.annotationCache === null) return;"))

    def test_the_ack_rules_have_one_source(self):
        """The cached snapshot and a mounted runtime order annotation ACKs and
        advance the set revision with the shared reconcile core."""
        runtime = (FRONTEND / "offline-runtime.js").read_text(encoding="utf-8")
        state = (FRONTEND / "pdf-annotation-state.js").read_text(encoding="utf-8")
        for source in (runtime, state):
            self.assertIn("reconcileCore.annotationAckSuperseded(", source)
            self.assertIn("reconcileCore.applyAnnotationAck(", source)
            self.assertIn("reconcileCore.annotationSetAfterAck(", source)
            self.assertNotIn("nextGen === prevGen + 1", source)
            self.assertNotIn("next === prev + 1", source)

    def test_works_pdf_holds_review_invariants(self):
        """Static contracts for local-first PDF annotation review blockers."""
        works_pdf = (FRONTEND / "components" / "works-pdf.js").read_text(encoding="utf-8")
        edits = (FRONTEND / "pdf-annotation-edits.js").read_text(encoding="utf-8")
        catch_up = (FRONTEND / "pdf-annotation-catch-up.js").read_text(encoding="utf-8")
        state = (FRONTEND / "pdf-annotation-state.js").read_text(encoding="utf-8")
        store = (FRONTEND / "local-store.js").read_text(encoding="utf-8")
        runtime = (FRONTEND / "sync-runtime.js").read_text(encoding="utf-8")
        # 1. Pending hydrate before reconcile
        self.assertIn("prksRefreshPendingPdfAnnotations", works_pdf)
        # 2. Live ACK applies revision to runtimes
        self.assertIn("prksApplyPdfAnnotationAckToLiveRuntimes", state)
        self.assertIn("prksApplyPdfAnnotationAckToLiveRuntimes", catch_up)
        # 3. Coherent snapshot (items + revisions together)
        self.assertIn("work-annotations-snapshot", state)
        self.assertIn("annotations-snapshot", catch_up)
        self.assertIn("prksIsPdfAnnotationsSnapshotShape", catch_up)
        # 4. Mutation gated until durable bridge ready
        self.assertIn("annotationDurableBridgeReady", works_pdf)
        self.assertIn("online_awaiting_base", state)
        self.assertIn("online_awaiting_bridge", state)
        self.assertIn("mode: 'preview', durable: false, reason: 'online_awaiting_base'", state)
        # 5. Materialize only after ACK + clean queue (the runtime's export claim)
        self.assertIn("window.prksClaimPdfAnnotationExport(runtime)", catch_up)
        managed = (FRONTEND / "pdf-managed-write.js").read_text(encoding="utf-8")
        self.assertIn("materialized_annotation_set_revision", managed)
        self.assertIn("prksWorkHasUnresolvedPdfAnnotationOps", catch_up)
        self.assertIn("Do NOT materialize PDF bytes here", edits)
        self.assertIn("maybeCatchUpMaterialization", catch_up)
        # Catch-up always fetches/applies coherent /annotations-snapshot
        # (bodies + gens together; never gens-only /pdf-materialization).
        catch_up_at = catch_up.index("async function maybeCatchUpMaterialization")
        catch_up_end = catch_up.index("function scheduleStaleSnapshotCatchUp", catch_up_at)
        catch_up_body = catch_up[catch_up_at:catch_up_end]
        snapshot_at = catch_up.index("async function prksRequestAnnotationSnapshot")
        snapshot_end = catch_up.index("\n}\n", snapshot_at)
        self.assertIn("/annotations-snapshot", catch_up[snapshot_at:snapshot_end])
        self.assertIn("prksRequestAnnotationSnapshot(workId, runtime)", catch_up_body)
        self.assertIn("applyAnnotationSnapshotToRuntime", catch_up_body)
        self.assertNotIn("/pdf-materialization", catch_up_body)
        self.assertLess(
            catch_up_body.index("prksRequestAnnotationSnapshot(workId, runtime)"),
            catch_up_body.index("if (!window.prksPdfAnnotationBytesBehind(runtime)) {"),
        )
        # Fresh snapshot must project into live viewer+sidebar before unlock /
        # materialize decision — even when the PDF is not behind.
        self.assertIn(
            "restoreEffectiveViewerAnnotations({ paintList: true, required: true })",
            catch_up_body,
        )
        self.assertLess(
            catch_up_body.index(
                "restoreEffectiveViewerAnnotations({ paintList: true, required: true })"
            ),
            catch_up_body.index("if (!window.prksPdfAnnotationBytesBehind(runtime)) {"),
        )
        self.assertIn("prksRefreshPendingPdfAnnotations", catch_up_body)
        # Pending hydrate + viewer projection are fail-closed after snapshot accept
        # (no best-effort swallow that unlocks against a stale viewer).
        self.assertIn("_annotationCatchUpBlocksMutation = true", catch_up_body)
        self.assertIn("ANNOTATION_PENDING_HYDRATION_UNAVAILABLE", catch_up_body)
        self.assertIn("required: true", catch_up_body)
        self.assertNotIn("catch (_ePend)", catch_up_body)
        self.assertNotIn("catch (_eProj)", catch_up_body)
        self.assertIn("scheduleCatchUpProjectionRetry", catch_up_body)
        self.assertIn("prksBeginAnnotationMaterializationGate", catch_up_body)
        self.assertIn("prksEndAnnotationMaterializationGate", catch_up_body)
        # Catch-up finally ends its own gate. When shouldMaterialize, it must
        # begin a handoff block and MUST NOT re-enable user mutation / await
        # capability before releasing the gate (no unlocked interval).
        finally_at = catch_up_body.rindex("} finally {")
        finally_end = catch_up_body.index(
            "// Independent materialization gate", finally_at
        )
        catch_up_finally = catch_up_body[finally_at:finally_end]
        self.assertIn("prksEndAnnotationMaterializationGate(runtime)", catch_up_finally)
        self.assertIn("projectionReady", catch_up_finally)
        self.assertIn("scheduleCatchUpProjectionRetry", catch_up_finally)
        self.assertIn("prksBeginMaterializationHandoff(runtime)", catch_up_finally)
        self.assertIn("shouldMaterialize", catch_up_finally)
        self.assertNotIn("void requestFlush('materialize')", catch_up_finally)
        handoff_branch = catch_up_finally[
            catch_up_finally.index("if (shouldMaterialize && stillLive())") : catch_up_finally.index(
                "} else if (projectionReady"
            )
        ]
        self.assertIn("prksBeginMaterializationHandoff", handoff_branch)
        self.assertIn("setMutationEnabled(false)", handoff_branch)
        self.assertNotIn("setMutationEnabled(runtime.mode === 'work')", handoff_branch)
        self.assertNotIn("applyCapability", handoff_branch)
        try_end = catch_up_body.index("} catch (_eCatchUp)")
        try_body = catch_up_body[:try_end]
        self.assertNotIn("void requestFlush('materialize')", try_body)
        self.assertIn("shouldMaterialize = true", try_body)
        after_finally = catch_up_body[finally_end:]
        self.assertIn("void requestFlush('materialize')", after_finally)
        self.assertLess(
            catch_up_body.rindex("prksEndAnnotationMaterializationGate(runtime)"),
            catch_up_body.index("void requestFlush('materialize')"),
        )
        # ACK-drained path must also use coherent catch-up — never assign
        # an export claim from an incremental ACK alone.
        # The PDF-op predicate lives in pdfAnnotationAckForWork; the sync
        # subscriber that consumes that ACK is what may catch up.
        ack_fn_at = catch_up.index("function pdfAnnotationAckForWork")
        ack_fn_end = catch_up.index("async function unresolvedPdfAnnotationOps", ack_fn_at)
        ack_fn = catch_up[ack_fn_at:ack_fn_end]
        self.assertIn("PDF_ANNOTATION_OPERATIONS.indexOf(op.operation) !== -1", ack_fn)
        self.assertIn(
            "['CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION']",
            catch_up[: catch_up.index("async function prksRequestAnnotationSnapshot")],
        )
        ack_sub_at = catch_up.index("const ack = pdfAnnotationAckForWork(event);", ack_fn_at)
        ack_sub_end = catch_up.index("renderSyncIndicator();", ack_sub_at)
        ack_sub = catch_up[ack_sub_at:ack_sub_end]
        self.assertIn("maybeCatchUpMaterialization", ack_sub)
        self.assertEqual(ack_sub.count("maybeCatchUpMaterialization"), 2)
        self.assertNotIn("prksClaimPdfAnnotationExport", ack_sub)
        self.assertNotIn("requestFlush('materialize')", ack_sub)
        # Incremental ACK must not relabel snapshot gen without continuity + changed
        # (reconcile.annotations.test.ts holds the rule; both holders call it).
        offline = (ROOT / "frontend" / "js" / "offline-runtime.js").read_text(encoding="utf-8")
        rec_at = offline.index("async function reconcilePdfAnnotation")
        rec_body = offline[rec_at:offline.index("\n        }\n", rec_at)]
        self.assertIn("reconcileCore.annotationSetAfterAck(snap.canonical_annotation_set_revision, result)", rec_body)
        state_js = (ROOT / "frontend" / "js" / "pdf-annotation-state.js").read_text(encoding="utf-8")
        self.assertIn("held.coherent = reconcileCore.annotationSetAfterAck(held.coherent, data);", state_js)
        # User sidebar/editor waits out materialization; programmatic = reconcile only.
        self.assertIn("prksWaitOutAnnotationMaterialization", works_pdf)
        self.assertIn("prksBeginAnnotationMaterializationGate", catch_up)
        self.assertIn("prksEndAnnotationMaterializationGate", catch_up)
        self.assertIn("_annotationMaterializationGate", managed)
        wait_fn_at = managed.index("async function prksWaitOutAnnotationMaterialization")
        wait_fn_end = managed.index("\nfunction pdfCacheController", wait_fn_at)
        wait_fn = managed[wait_fn_at:wait_fn_end]
        # Deadline/lifecycle must cover the gate itself — no unbounded await gate.
        self.assertNotIn("await gate", wait_fn)
        self.assertIn("Promise.race", wait_fn)
        self.assertLess(wait_fn.index("const deadline"), wait_fn.index("Promise.race"))
        self.assertIn("lifecycleEscape", wait_fn)
        self.assertIn("pdf._destroyed", wait_fn)
        self.assertIn("persistence.destroyed", wait_fn)
        self.assertIn("persistence.paused", wait_fn)
        self.assertIn("30000", wait_fn)
        # No-gate handoff must await the timeout slice — not race an empty resolve.
        self.assertIn("await timeout", wait_fn)
        self.assertIn("else {\n            await timeout;\n        }", wait_fn)
        self.assertNotIn("? Promise.resolve(gate)", wait_fn)
        self.assertNotIn(": Promise.resolve()", wait_fn)
        # Client fidelity keys must include ink geometry (backend parity).
        self.assertIn("'inkList'", state_js)
        self.assertIn("'vertices'", state_js)
        self.assertIn("User path: plain delete after materialization lock", works_pdf)
        self.assertIn("prksPdfUserMutationStillAllowed", works_pdf)
        # Capability re-check after gate wait (Delete/comment) — no false UI settle.
        del_at = works_pdf.index("window.deletePdfAnnotationFromEditor")
        del_body = works_pdf[del_at:del_at + 1800]
        wait_at = del_body.index("prksWaitOutAnnotationMaterialization")
        self.assertIn("prksPdfUserMutationStillAllowed", del_body[wait_at:])
        # Materialization fail-closed: ACK-only reconcile must not be swallowed.
        mat_pass_at = managed.index("async function runWorkAnnotationAndPdfPersistencePass")
        mat_pass_end = managed.index(
            "\n    let queueRequested = false;", mat_pass_at
        )
        mat_pass = managed[mat_pass_at:mat_pass_end]
        self.assertIn("if (!prksBeginAnnotationMaterializationGate(runtime))", mat_pass)
        self.assertIn("_annotationDurableWriteChain", mat_pass)
        self.assertIn("setMutationEnabled(false)", mat_pass)
        self.assertIn("restoreEffectiveViewerAnnotations", mat_pass)
        self.assertIn("await window.prksReconcileViewerAnnotations(matLive, ackOnly", mat_pass)
        self.assertNotIn("catch (_eRec)", mat_pass)
        # One save path: the durable queue. The page never posts the full set.
        self.assertNotIn("`/api/works/${workId}/annotations`", works_pdf)
        self.assertNotIn("annotations_json", works_pdf)
        # Materialization finally: clear handoff + enable + end gate synchronously
        # (no await after enabling controller mutation before gate ends).
        self.assertIn("prksClearMaterializationHandoff(runtime)", mat_pass)
        self.assertIn("prksEndAnnotationMaterializationGate", mat_pass)
        end_gate_at = mat_pass.rindex("prksEndAnnotationMaterializationGate")
        restore_at = mat_pass.index("restoreEffectiveViewerAnnotations")
        clear_handoff_at = mat_pass.index("prksClearMaterializationHandoff(runtime)")
        # Path-bound unlock: work mode alone is not enough — viewer must be on
        # the exclusive managed path (shared-URL survivors stay locked).
        unlock_at = mat_pass.index("unlockViewer.setMutationEnabled(allowUnlock)")
        self.assertLess(restore_at, end_gate_at)
        self.assertLess(clear_handoff_at, unlock_at)
        self.assertLess(unlock_at, end_gate_at)
        self.assertGreater(end_gate_at, mat_pass.index("finally {"))
        mat_finally = mat_pass[mat_pass.rindex("} finally {") : end_gate_at + 80]
        # No await between enabling user mutation and ending the gate.
        enable_at = mat_finally.index("unlockViewer.setMutationEnabled(allowUnlock)")
        gate_end_at = mat_finally.index("prksEndAnnotationMaterializationGate")
        between = mat_finally[enable_at:gate_end_at]
        self.assertNotIn("await ", between)
        self.assertIn("allowUnlock = !!(unlockToWork && viewerBoundExclusive &&", mat_finally)
        # Capability helper respects catch-up projection + handoff blocks.
        self.assertIn("catch_up_projection_pending", works_pdf)
        self.assertIn("materialization_handoff", works_pdf)
        self.assertIn("_annotationCatchUpBlocksMutation", works_pdf)
        self.assertIn("_annotationMaterializationHandoff", works_pdf)
        self.assertIn("prksBeginMaterializationHandoff", catch_up)
        self.assertIn("prksClearMaterializationHandoff", managed)
        # Real write-chain serializer: enqueue write fn, do not start early.
        self.assertIn("function enqueueDurableAnnotationWrite", edits)
        self.assertIn("enqueueDurableAnnotationWrite(async function", edits)
        # STALE recovery: clear obsolete claim, coherent catch-up, no identical retry.
        self.assertIn("ANNOTATION_MATERIALIZATION_STALE", managed)
        stale_at = managed.index("msg === 'ANNOTATION_MATERIALIZATION_STALE'")
        stale_handler = managed[stale_at:stale_at + 700]
        self.assertIn("window.prksDropPdfAnnotationExportClaim(runtime, err.claimed)", stale_handler)
        self.assertIn("maybeCatchUpMaterialization", stale_handler)
        self.assertNotIn("scheduleRetry", stale_handler)
        # Snapshot hydration retries after transient non-OK.
        self.assertIn("scheduleAnnotationBaseHydrationRetry", catch_up)
        self.assertIn("_annotationBaseHydrationNeedsRetry", works_pdf)
        self.assertIn("hydrateAnnotationBaseFromServer", catch_up)
        # Adoption skips known-stale bytes / unresolved ops.
        self.assertIn("adoptBlocked", catch_up)
        adopt_py = (ROOT / "backend" / "domain" / "annotations" / "operations.py").read_text(encoding="utf-8")
        self.assertIn("known-stale PDF bytes", adopt_py)
        self.assertIn("STALE_CODE", adopt_py)
        # Local durable save path must not immediately flush PDF bytes.
        save_idx = edits.index("await window.prksSavePdfAnnotationDurably")
        save_tail = edits[save_idx:save_idx + 1600]
        self.assertIn("Do NOT materialize PDF bytes here", save_tail)
        self.assertNotIn("requestFlush('materialize')", save_tail)
        self.assertNotIn("prksClaimPdfAnnotationExport", save_tail)
        # Materialization flush from catch-up after gate release (plus optional
        # handoff-retry flush if gate acquire fails — same string), and the
        # release of a claim held while an unsaved annotation was on the page
        # (#401), which only re-runs an already-claimed generation.
        only_flush = (
            works_pdf.count("void requestFlush('materialize')")
            + managed.count("void requestFlush('materialize')")
            + catch_up.count("void requestFlush('materialize')")
        )
        self.assertGreaterEqual(only_flush, 1)
        self.assertLessEqual(only_flush, 3)
        release = managed[managed.index("function releaseHeldMaterialization()"):]
        release = release[:release.index("\n    }\n")]
        self.assertIn("window.prksPdfAnnotationExportClaim(runtime) !== null", release)
        self.assertIn("void requestFlush('materialize');", release)
        self.assertIn("void requestFlush('materialize');", catch_up_body)
        # 6. SENT successor rebased against actual ACK server_revision
        self.assertIn("rebasePdfAnnotationDependents", store)
        self.assertIn("rebasePdfAnnotationDependents", state)
        self.assertIn("provisionalRevisionAfterAttempted", store)
        # Coordinator stays family-agnostic (no PDF op names in drain).
        self.assertNotIn("CREATE_PDF_ANNOTATION", runtime.split("root.createPrksSyncRuntime")[0])
        # 7. Terminal discard for gone Work / id reuse
        self.assertIn("discard: data.code", state)
        self.assertIn("ANNOTATION_ID_REUSED", state)

    def test_only_the_export_coordinator_writes_the_managed_pdf(self):
        """The managed PDF has one writer on the page: pdf-managed-write.js."""
        js = ROOT / "frontend" / "js"
        writes_pdf = re.compile(r"\.saveCopy\(|/api/works/(?:\$\{[^}]*\}|'\s*\+[^+]*\+\s*')/pdf[`'?]")
        for other in ("`/api/works/${id}/pdf`", "'/api/works/' + id + '/pdf'", "`/api/works/${w.id}/pdf?x=1`"):
            self.assertRegex(other, writes_pdf)
        writers = []
        for path in sorted(js.rglob("*.js")):
            if writes_pdf.search(path.read_text(encoding="utf-8")):
                writers.append(path.relative_to(js).as_posix())
        self.assertEqual(writers, ["pdf-managed-write.js"])
        works_pdf = (js / "components" / "works-pdf.js").read_text(encoding="utf-8")
        self.assertEqual(works_pdf.count("createPdfExportCoordinator({"), 1)

    def test_every_viewer_gets_the_handler_teardown_removes(self):
        """A remounted viewer must stop reporting once the setup ends.

        offAnnotationEvent removes only the function onAnnotationEvent added,
        so the setup gives every viewer one stable handler.
        """
        works_pdf = (FRONTEND / "components" / "works-pdf.js").read_text(encoding="utf-8")
        setup = works_pdf[works_pdf.index("const replacement = createPdfViewerReplacement({"):]
        replacement = setup[:setup.index("\n    });\n")]
        self.assertRegex(replacement, r"\n\s+onAnnotationEvent,\n")
        self.assertIn("function onAnnotationEvent(event) {", works_pdf)
        self.assertNotRegex(works_pdf, r"(const|let) onAnnotationEvent\b")
        self.assertIn("live.offAnnotationEvent(onAnnotationEvent)", works_pdf)
        self.assertIn("bridgeViewer.onAnnotationEvent(onAnnotationEvent)", works_pdf)

    def test_export_applies_cow_file_path_retarget(self):
        """After shared-PDF COW, client must adopt returned file_path.

        Regression: A+B share path → A materializes (COW) → client applies
        exclusive path + Cache Storage key + remounts viewer without bumping
        viewerSetupToken, so B overwriting the old shared file cannot affect
        A's live/offline capability.
        """
        works_pdf = (ROOT / "frontend" / "js" / "components" / "works-pdf.js").read_text(
            encoding="utf-8"
        )
        managed = (ROOT / "frontend" / "js" / "pdf-managed-write.js").read_text(encoding="utf-8")
        export_at = managed.index("async function exportAndPersistPdfCopy(")
        export_end = managed.index("\n    // A durable pass that kept its claim", export_at)
        cow_region = (ROOT / "frontend" / "js" / "pdf-viewer-replacement.js").read_text(encoding="utf-8")
        replacement_viewer = works_pdf[works_pdf.index("async function createReplacementViewer(") :]
        replacement_viewer = replacement_viewer[: replacement_viewer.index("\n    }\n")]
        cache_at = managed.index("export async function prksCacheManagedPdfBytes(")
        cache_fn = managed[cache_at:managed.index("export function createPdfExportCoordinator(", cache_at)]
        self.assertIn("okBody.file_path", managed[export_at:export_end])
        self.assertIn("applyCowPdfRetarget", cow_region)
        self.assertIn("runtime.filePath = path", cow_region)
        self.assertIn("runtime.work.file_path = path", cow_region)
        self.assertIn("prksCacheManagedPdfBytes", cow_region)
        self.assertIn("caches.open", cache_fn)
        self.assertIn("cache.put(path, response)", cache_fn)
        self.assertIn("remountPdfViewerAfterCowRetarget", cow_region)
        self.assertIn("await createPrksPdfViewer(", replacement_viewer)
        self.assertIn("detachAnnotationViewer", cow_region)
        # Persistence identity must survive remount: rebind viewer, do not bump token.
        remount_at = cow_region.index("async function remountPdfViewerAfterCowRetarget")
        remount_end = cow_region.index("\n    async function applyCowPdfRetarget", remount_at)
        remount = cow_region[remount_at:remount_end]
        self.assertIn("runtime.viewer = newViewer", remount)
        self.assertIn("deps.viewerMounted(newViewer)", remount)
        self.assertIn("viewer = next;", works_pdf)
        self.assertNotIn("viewerSetupToken =", remount)
        self.assertNotIn("viewerSetupToken || 0) + 1", remount)
        self.assertIn("leave viewerSetupToken", remount)
        self.assertIn("newViewer.onAnnotationEvent(deps.onAnnotationEvent)", remount)
        # P2: staging-first remount — never destroy old viewer before new succeeds.
        self.assertIn("pdf-viewer-cow-staging", remount)
        self.assertIn("keepOldViewerMutationDisabled", remount)
        detach_at = remount.index("detachAnnotationViewer(oldViewer)")
        create_at = remount.index("await deps.createViewer(")
        self.assertLess(create_at, detach_at)
        apply_at = cow_region.index("async function applyCowPdfRetarget")
        apply_fn = cow_region[apply_at:]
        self.assertIn("PDF_COW_REMOUNT_FAILED", apply_fn)
        self.assertIn("scheduleCowViewerRemount", apply_fn)
        # Remount retry must key off path binding, not mere viewer presence —
        # a surviving shared-URL viewer must not block recovery.
        schedule_at = cow_region.index("function scheduleCowViewerRemount")
        schedule_fn = cow_region[schedule_at:remount_at]
        self.assertIn("viewerBoundToManagedPath", schedule_fn)
        self.assertNotIn("if (liveAnnotationViewer()) return;", schedule_fn)
        self.assertIn("lockViewerPendingCowRemount", schedule_fn)
        self.assertIn("runtime.viewerFilePath", remount)
        self.assertIn("viewerBoundToManagedPath(path)", apply_fn)
        self.assertNotIn(
            "if (liveAnnotationViewer()) return false;",
            apply_fn.split("const remounted")[0],
        )
        # P1 failure path: apply file_path from non-OK bodies before throw.
        export_fn = managed[export_at:export_end]
        err_path = export_fn.index("if (!pdfRes.ok)")
        err_block = export_fn[err_path : export_fn.index("Every successful replacement", err_path)]
        self.assertIn("errBody.file_path", err_block)
        self.assertIn("applyCowPdfRetarget(errRetarget, buffer)", err_block)
        self.assertLess(
            err_block.index("applyCowPdfRetarget(errRetarget, buffer)"),
            err_block.index("if (code === 'ANNOTATION_MATERIALIZATION_STALE')"),
        )
        # Capability re-resolve after materialization must see the exclusive path
        # and must not unlock a shared-URL viewer still pending remount.
        mat_pass_at = managed.index("async function runWorkAnnotationAndPdfPersistencePass")
        mat_pass = managed[
            mat_pass_at : managed.index(
                "\n    let queueRequested = false;", mat_pass_at
            )
        ]
        self.assertIn("file_path: runtime.filePath", mat_pass)
        self.assertIn("liveAnnotationViewer", mat_pass)
        self.assertIn("viewerBoundExclusive", mat_pass)
        self.assertIn("allowUnlock = !!(unlockToWork && viewerBoundExclusive &&", mat_pass)
        self.assertIn("unlockViewer.setMutationEnabled(allowUnlock)", mat_pass)
        # Module-level capability must refuse mutation until viewerFilePath matches.
        cap_at = works_pdf.index("async function prksApplyPdfAnnotationCapability")
        cap_fn = works_pdf[cap_at : works_pdf.index("\nfunction prksCurrentPdfPageNumber", cap_at)]
        self.assertIn("prksViewerBoundToManagedPath", cap_fn)
        self.assertIn("cow_remount_pending", cap_fn)
        reconcile_at = works_pdf.index("function prksReconcilePdfMutationMode")
        reconcile_fn = works_pdf[
            reconcile_at : works_pdf.index("\nif (typeof prksOfflineRuntimeSubscribe", reconcile_at)
        ]
        self.assertIn("prksViewerBoundToManagedPath", reconcile_fn)
        self.assertIn("cow_remount_pending", reconcile_fn)
        mount_at = works_pdf.index("async function prksMountPdfViewer")
        mount_fn = works_pdf[mount_at : works_pdf.index("\nexport function initPdfViewerForWork", mount_at)]
        self.assertIn("runtime.viewerFilePath", mount_fn)

    def test_inplace_materialization_refreshes_whole_file_pdf_cache(self):
        """Successful POST /pdf refreshes the scoped PDF cache only on the canonical path.

        The success body always includes file_path. A path that differs from
        this tab retargets; an equal path is the only in-place cache write.
        A missing path must not fall through to runtime.filePath. A failed
        cache put throws before coherence hooks and before the caller settles
        the export claim. A COW remount failure still skips
        those hooks. Whole-file puts that can race a service-worker GET go
        through prks-pdf-cache-install. The bytes cached are the key's own
        (prksStoredPdfBytes), which linearization may have rewritten.
        """
        works_pdf = (ROOT / "frontend" / "js" / "components" / "works-pdf.js").read_text(
            encoding="utf-8"
        )
        sw = (ROOT / "frontend" / "sw.js").read_text(encoding="utf-8")
        managed = (ROOT / "frontend" / "js" / "pdf-managed-write.js").read_text(encoding="utf-8")
        export_at = managed.index("async function exportAndPersistPdfCopy(")
        export_end = managed.index("\n    // A durable pass that kept its claim", export_at)
        export_fn = managed[export_at:export_end]
        self.assertIn("okBody.file_path", export_fn)
        self.assertIn("throw new Error('PDF save missing file path')", export_fn)
        self.assertNotIn("runtime.filePath, buffer", export_fn)
        self.assertNotIn("if (!sawRetarget)", export_fn)
        # The cache only ever gets the key's own bytes (prksStoredPdfBytes),
        # read before either arm, never the export under a key that names
        # other bytes (linearized on PostgreSQL).
        stored_at = export_fn.index(
            "const stored = await prksStoredPdfBytes(okBody, canonical, buffer, bufferSha);"
        )
        refresh = "const cached = await prksCacheManagedPdfBytes(canonical, stored);"
        self.assertIn(refresh, export_fn)
        self.assertNotIn("prksCacheManagedPdfBytes(canonical, buffer)", export_fn)
        refresh_at = export_fn.index(refresh)
        fail_at = export_fn.index("if (!cached) throw new Error('PDF cache update failed')")
        self.assertLess(export_fn.index("throw new Error(`PDF save failed"), refresh_at)
        retarget_at = export_fn.index("if (needsRetarget)")
        self.assertLess(stored_at, retarget_at)
        self.assertLess(retarget_at, refresh_at)
        self.assertLess(refresh_at, fail_at)
        self.assertLess(fail_at, export_fn.index("prksOfflineMarkEntityChanged"))
        retarget_arm = export_fn[retarget_at:export_fn.index("} else {", retarget_at)]
        self.assertIn("applyCowPdfRetarget(canonical, stored)", retarget_arm)
        self.assertIn("rebindViewerToStoredExport(canonical, stored, activeViewer)", retarget_arm)
        self.assertNotIn("(canonical, buffer", retarget_arm)
        self.assertNotIn("cacheManagedPdfBytes", retarget_arm)
        rethrow = export_fn.index("throw cowRemountFailed")
        self.assertLess(fail_at, rethrow)
        self.assertLess(rethrow, export_fn.index("prksOfflineMarkEntityChanged"))
        # Cache failure must escape export so the durable success path never
        # clears the pending revision. Only STALE does that, and it does not retry.
        pass_at = managed.index("await exportAndPersistPdfCopy(claimed)")
        clear_at = managed.index("window.prksDropPdfAnnotationExportClaim(runtime", pass_at)
        self.assertLess(pass_at, clear_at)
        install_src = (ROOT / "frontend" / "js" / "pdf-cache-install.js").read_text(
            encoding="utf-8"
        )
        self.assertIn("type: 'prks-pdf-cache-install'", install_src)
        install_at = install_src.index("export function prksPostPdfCacheInstall(")
        install_fn = install_src[
            install_at:install_src.index("export function prksPdfCacheInstallOutcome(", install_at)
        ]
        self.assertIn("PDF_CACHE_INSTALL_ACK_TIMEOUT_MS", install_fn)
        self.assertIn("[channel.port2, body]", install_fn)
        self.assertIn("finish('unacknowledged')", install_fn)
        self.assertNotIn("finish(false)", install_fn)
        self.assertNotIn("}, 2000)", install_fn)
        self.assertIn("export const PDF_CACHE_INSTALL_ACK_TIMEOUT_MS = 120000;", install_src)
        self.assertIn("throw new Error('PDF cache install unacknowledged')", install_src)
        self.assertIn(
            "prksPostPdfCacheInstall(controller, pathname, body, { cacheName }).then(prksPdfCacheInstallOutcome)",
            managed,
        )
        self.assertIn("from '/js/pdf-cache-install.js'", managed)
        self.assertIn("from '/js/pdf-managed-write.js'", works_pdf)
        self.assertIn("PDF_CACHE_INSTALL_MESSAGE = 'prks-pdf-cache-install'", sw)
        self.assertIn("advanceWholeFilePdfGeneration(path, cacheName)", sw)
        self.assertIn("wholeFilePdfGeneration(path, cacheName) !== snapshot", sw)
        self.assertIn("generationAtStart = wholeFilePdfGeneration(pathname, cacheName)", sw)


if __name__ == "__main__":
    unittest.main()
