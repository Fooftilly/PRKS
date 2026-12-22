import gzip
import itertools
import json
import shutil
import subprocess
import tempfile
import unittest
from datetime import date
from pathlib import Path

from scripts.ci import ci_stats, ci_stats_site as site

_IDS = itertools.count(1)


def _run(workflow, sha, created, updated, **extra):
    return {"id": next(_IDS), "workflow": workflow, "event": "pull_request", "sha": sha, "attempt": 1,
            "status": "completed",
            "conclusion": "success", "class": "passed", "created": created, "updated": updated, **extra}


class PushWaitTests(unittest.TestCase):
    def test_a_push_waits_until_its_last_gate_ends(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:30Z", "2026-12-16T10:12:00Z"),
        ])
        self.assertEqual(found["days"]["2026-12-16"], {"pushes": 1, "p50": 12.0, "p90": 12.0})
        self.assertEqual(found["last_gate"], [["e2e-gate.yml", 1]])

    def test_the_recent_median_is_over_pushes_not_daily_medians(self):
        runs = [_run("test-gate.yml", sha, f"2026-12-{day}T10:00:00Z", f"2026-12-{day}T10:{minutes:02d}:00Z")
                for sha, day, minutes in (("a", 15, 1), ("b", 15, 1), ("c", 15, 50), ("d", 16, 50), ("e", 16, 50))]
        found = site.push_waits(runs, "2026-12-15")
        self.assertEqual(found["recent"], {"pushes": 5, "p50": 50.0})
        self.assertEqual(site.push_waits(runs, "2026-12-16")["recent"], {"pushes": 2, "p50": 50.0})

    def test_the_last_gate_is_the_most_frequent(self):
        runs = [_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("e2e-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:01:00Z"),
                _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("e2e-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("test-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:02:00Z")]
        self.assertEqual(site.push_waits(runs)["last_gate"], [["test-gate.yml", 2], ["e2e-gate.yml", 1]])

    def test_gates_that_end_together_all_finished_last(self):
        runs = [run for sha in ("a", "b") for run in (
            _run("test-gate.yml", sha, "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", sha, "2026-12-16T10:00:02Z", "2026-12-16T10:05:00Z"))]
        runs += [_run("test-gate.yml", "c", "2026-12-16T11:00:00Z", "2026-12-16T11:05:00Z"),
                 _run("e2e-gate.yml", "c", "2026-12-16T11:00:02Z", "2026-12-16T11:06:00Z")]
        found = site.push_waits(runs)
        self.assertEqual(found["last_gate"], [["e2e-gate.yml", 3], ["test-gate.yml", 2]])
        self.assertEqual(found["days"]["2026-12-16"]["pushes"], 3)

    def test_gates_tied_for_last_are_listed_by_name(self):
        runs = [_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("e2e-gate.yml", "a", "2026-12-16T10:00:02Z", "2026-12-16T10:05:00Z")]
        self.assertEqual(site.push_waits(runs)["last_gate"], [["e2e-gate.yml", 1], ["test-gate.yml", 1]])
        self.assertEqual(site.push_waits(runs[::-1])["last_gate"], [["e2e-gate.yml", 1], ["test-gate.yml", 1]])

    def test_a_gate_that_timed_out_still_ended_the_wait(self):
        found = site.push_waits([_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T11:00:00Z",
                                      conclusion="timed_out")])
        self.assertEqual(found["days"]["2026-12-16"]["p50"], 60.0)

    def test_a_reopened_pull_request_is_a_separate_push(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-10T10:00:00Z", "2026-12-10T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-10T10:00:10Z", "2026-12-10T10:07:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"]["2026-12-10"], {"pushes": 1, "p50": 7.0, "p90": 7.0})
        self.assertEqual(found["days"]["2026-12-16"], {"pushes": 1, "p50": 9.0, "p90": 9.0})

    def test_a_push_next_to_an_unlisted_day_is_left_out(self):
        runs = [
            _run("test-gate.yml", "a", "2026-12-15T23:59:50Z", "2026-12-16T00:05:00Z"),
            _run("test-gate.yml", "b", "2026-12-15T10:00:00Z", "2026-12-15T10:05:00Z"),
        ]
        found = site.push_waits(runs, listed={"2026-12-15"})
        self.assertEqual(found["days"], {"2026-12-15": {"pushes": 1, "p50": 5.0, "p90": 5.0}})
        self.assertEqual(site.push_waits(runs, listed={"2026-12-15", "2026-12-16"})["days"]["2026-12-15"]["pushes"], 2)

    def test_a_push_just_after_an_unlisted_day_is_left_out(self):
        runs = [
            _run("test-gate.yml", "a", "2026-12-16T00:00:10Z", "2026-12-16T00:05:00Z"),
            _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
        ]
        found = site.push_waits(runs, listed={"2026-12-16"})
        self.assertEqual(found["days"], {"2026-12-16": {"pushes": 1, "p50": 5.0, "p90": 5.0}})
        self.assertEqual(site.push_waits(runs, listed={"2026-12-15", "2026-12-16"})["days"]["2026-12-16"]["pushes"], 2)

    def test_two_triggers_close_together_are_left_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:00:05Z", "2026-12-16T10:06:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"], {})

    def test_triggers_that_straddle_the_spread_are_left_out_whole(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:02Z", "2026-12-16T10:20:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:10:00Z", "2026-12-16T10:40:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:10:02Z", "2026-12-16T10:11:00Z"),
        ])
        self.assertEqual((found["days"], found["last_gate"]), ({}, []))

    def test_a_gap_of_the_spread_separates_two_triggers(self):
        for gap, pushes in ((599, 0), (600, 2), (601, 2)):
            second = f"2026-12-16T10:{(2 + gap) // 60:02d}:{(2 + gap) % 60:02d}Z"
            runs = [_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                    _run("e2e-gate.yml", "a", "2026-12-16T10:00:02Z", "2026-12-16T10:05:00Z"),
                    _run("test-gate.yml", "a", second, "2026-12-16T10:20:00Z")]
            found = site.push_waits(runs)["days"]
            self.assertEqual(found.get("2026-12-16", {}).get("pushes", 0), pushes, gap)

    def test_a_group_resumes_after_a_gap_that_separates_it(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:09:00Z", "2026-12-16T10:15:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:30:00Z", "2026-12-16T10:37:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:30:05Z", "2026-12-16T10:36:00Z"),
        ])
        self.assertEqual(found["days"], {"2026-12-16": {"pushes": 1, "p50": 7.0, "p90": 7.0}})

    def test_a_group_that_spans_more_than_the_spread_is_left_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:09:00Z", "2026-12-16T10:15:00Z"),
            _run("static-analysis.yml", "a", "2026-12-16T10:18:00Z", "2026-12-16T10:20:00Z"),
        ])
        self.assertEqual(found["days"], {})

    def test_a_gate_run_without_a_start_leaves_its_sha_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", None, "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"], {})

    def test_a_gate_without_a_known_class_is_left_out(self):
        for unknown in (None, "unread"):
            with self.subTest(unknown=unknown):
                found = site.push_waits([
                    _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:01:00Z",
                         conclusion="failure", **{"class": unknown}),
                    _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:07:00Z"),
                ])
                self.assertEqual(found["days"], {})

    def test_reruns_cancellations_and_deferrals_are_left_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", attempt=2),
            _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", conclusion="cancelled"),
            _run("test-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", **{"class": "deferred"}),
            _run("test-gate.yml", "d", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", event="push"),
        ])
        self.assertEqual(found["days"], {})


class BuildTests(unittest.TestCase):
    def _store(self, data: Path, day: str, runs, workflows, capped: bool = False):
        folder = f"{day[:4]}/{day[5:7]}"
        (data / "runs" / folder).mkdir(parents=True, exist_ok=True)
        (data / "rollups" / folder).mkdir(parents=True, exist_ok=True)
        with gzip.open(data / "runs" / folder / f"{day}.jsonl.gz", "wt", encoding="utf-8") as handle:
            handle.writelines(json.dumps(run) + "\n" for run in runs)
        (data / "rollups" / folder / f"{day}.json").write_text(
            json.dumps({"complete": not capped, "gaps": {"capped": capped, "unread": 0, "unfinished": 0},
                        "workflows": workflows}), encoding="utf-8")

    def test_the_site_reads_only_the_window_and_writes_its_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            gate = {"events": {"pull_request": 3, "workflow_dispatch": 2},
                    "classes": {"flaky": 1}, "minutes_by_class": {"passed": 30.4, "superseded": 5, "failed": 2}}
            self._store(data, "2026-12-16", [
                _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z",
                     prs=[7], jobs=[{"started": "2026-12-16T10:01:00Z", "queue_s": 60, "seconds": 90}]),
            ], {"test-gate.yml": gate})
            # Outside the 7-day window: its pull request must not count.
            self._store(data, "2026-12-01", [
                _run("test-gate.yml", "z", "2026-12-01T10:00:00Z", "2026-12-01T10:05:00Z", prs=[99]),
            ], {"test-gate.yml": gate})
            # A capped day keeps its counts but gives no push waits.
            self._store(data, "2026-12-15", [
                _run("test-gate.yml", "y", "2026-12-15T10:00:00Z", "2026-12-15T10:05:00Z", prs=[8]),
            ], {"test-gate.yml": gate}, capped=True)
            self.assertEqual(site.main(["build", "--data", str(data), "--out", str(out), "--days", "7"]), 0)
            payload = json.loads((out / "data.json").read_text(encoding="utf-8"))
            self.assertTrue((out / "index.html").is_file() and (out / "app.js").is_file())
        self.assertEqual((payload["first"], payload["last"], payload["stored_days"]), ("2026-12-10", "2026-12-16", 2))
        self.assertEqual(sorted(payload["waits"]["days"]), ["2026-12-16"])
        self.assertEqual(payload["triggers"]["2026-12-16"], {"pull_request": 3, "workflow_dispatch": 2, "other": 0})
        self.assertEqual(payload["runner_seconds"]["all"]["2026-12-16"],
                         {"useful": 90, "waste": 0, "failures": 0, "unclassified": 0, "unmeasured": 0})
        self.assertEqual(payload["reliability"]["2026-12-16"], {"flaky": 1, "infrastructure": 0})
        self.assertEqual(payload["queue"]["hours"][10], {"hour": 10, "jobs": 1, "p50": 60.0, "p90": 60.0})
        self.assertEqual(payload["pushes_per_pr"], {"prs": 2, "p50": 1, "p90": 1})

    def test_a_window_of_no_days_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            site.main(["build", "--data", tmp, "--out", str(Path(tmp, "site")), "--days", "0"])

    def test_an_empty_branch_builds_a_site_with_no_days(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp, "site")
            self.assertEqual(site.main(["build", "--data", tmp, "--out", str(out)]), 0)
            payload = json.loads((out / "data.json").read_text(encoding="utf-8"))
            self.assertTrue(all((out / name).is_file() for name in ("index.html", "app.js", "style.css")))
        self.assertEqual(payload["stored_days"], 0)
        self.assertEqual(payload["waits"]["days"], {})

    def test_a_broken_day_file_still_fails_the_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp, "data")
            (data / "rollups/2026/12").mkdir(parents=True)
            (data / "rollups/2026/12/2026-12-16.json").write_text("{", encoding="utf-8")
            with self.assertRaises(json.JSONDecodeError):
                site.main(["build", "--data", str(data), "--out", str(Path(tmp, "site"))])

    def test_the_page_needs_no_inline_style(self):
        page = (site.SITE / "index.html").read_text(encoding="utf-8")
        self.assertIn("style-src 'self'", page)
        self.assertNotIn("unsafe-inline", page)
        self.assertNotIn("<style", page)
        self.assertNotIn("style:", (site.SITE / "app.js").read_text(encoding="utf-8"))

    def test_every_change_marker_has_a_date_and_label(self):
        self.assertTrue(site.load_changes())


# A DOM with only what app.js calls; the script runs in node without a browser.
_FAKE_DOM = r"""
const vm = require("vm");
class Node {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.listeners = {}; this.style = {};
    this.textContent = ""; this.offsetWidth = 0; this.offsetHeight = 0; }
  setAttribute(k, v) { this.attrs[k] = v; }
  appendChild(c) { this.children.push(c); return c; }
  replaceChildren() { this.children = []; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  text() { return this.textContent + this.children.map(c => c.text()).join(""); }
  all() { return [this, ...this.children.flatMap(c => c.all())]; }
  closest() { return this; }
  querySelector(tag) { return this.all().find(node => node.tag === tag); }
}
const ids = {};
const document = {
  getElementById: id => ids[id] || (ids[id] = new Node("div")),
  createElement: tag => new Node(tag), createElementNS: (ns, tag) => new Node(tag),
  createTextNode: text => Object.assign(new Node("#text"), { textContent: text }),
};
const context = { document, window: { innerWidth: 1000, innerHeight: 900 }, fetch: () => new Promise(() => {}) };
vm.createContext(context);
vm.runInContext(require("fs").readFileSync(process.argv[1], "utf8") + "; this.stackedBars = stackedBars;", context);
"""


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class StackedBarTipTests(unittest.TestCase):
    def test_two_subpixel_outcomes_are_both_in_the_day_tooltip(self):
        script = _FAKE_DOM + r"""
const parent = new Node("section");
parent.appendChild(Object.assign(new Node("h2"), { textContent: "Runner time" }));
const series = [
  { label: "useful", values: [36000, null] },
  { label: "waste", values: [60, null] },
  { label: "failures", values: [10, null] },
];
context.stackedBars(parent, ["2026-12-01", "2026-12-02"], series, "minutes", [], { digits: 1, scale: 60 });
const targets = parent.all().filter(node => node.listeners.pointermove);
targets[0].listeners.pointermove({ clientX: 10, clientY: 10 });
console.log(JSON.stringify({ targets: targets.length, tip: ids.tooltip.text() }));
"""
        out = subprocess.run(["node", "-e", script, str(site.SITE / "app.js")],
                             check=True, capture_output=True, text=True).stdout
        result = json.loads(out)
        self.assertEqual(result["targets"], 1)
        for row in ("600 useful", "1 waste", "0.2 failures", "601.2 total"):
            self.assertIn(row, result["tip"])


    def test_a_day_with_only_unmeasured_runs_has_a_tooltip_without_a_total(self):
        script = _FAKE_DOM + r"""
const parent = new Node("section");
parent.appendChild(Object.assign(new Node("h2"), { textContent: "Runner time" }));
const series = [{ label: "useful", values: [null, null] }, { label: "waste", values: [null, null] }];
const extra = { label: "runs not measured", values: [3, null] };
context.stackedBars(parent, ["2026-12-01", "2026-12-02"], series, "minutes", [], { digits: 1, scale: 60, extra });
const targets = parent.all().filter(node => node.listeners.pointermove);
targets[0].listeners.pointermove({ clientX: 10, clientY: 10 });
console.log(JSON.stringify({ targets: targets.length, tip: ids.tooltip.text() }));
"""
        out = subprocess.run(["node", "-e", script, str(site.SITE / "app.js")],
                             check=True, capture_output=True, text=True).stdout
        result = json.loads(out)
        self.assertEqual(result["targets"], 1)
        self.assertIn("– total", result["tip"])
        self.assertIn("3 runs not measured", result["tip"])

class MeasureTests(unittest.TestCase):
    DAY = date(2026, 12, 16)

    def _gate(self, workflow, cls, conclusion="failure", seconds=None, **extra):
        jobs = None if seconds is None else [{"name": "job", "seconds": seconds, "queue_s": 5}]
        return _run(workflow, "a", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z", conclusion=conclusion,
                    **{"class": cls, "jobs": jobs, **extra})

    def test_measured_minutes_of_an_unclassified_run_stay_in_the_total(self):
        runs = [self._gate("e2e-gate.yml", None, seconds=130), self._gate("e2e-gate.yml", None)]
        found = site.seconds_by_group({self.DAY: runs})
        for key in ("e2e-gate.yml", "all"):
            self.assertEqual(found[key]["2026-12-16"],
                             {"useful": 0, "waste": 0, "failures": 0, "unclassified": 130, "unmeasured": 1})

    def test_short_outcomes_keep_their_time(self):
        runs = [self._gate("static-analysis.yml", cls, conclusion, seconds=30)
                for cls, conclusion in (("passed", "success"), ("failed", "failure"), ("cancelled", "cancelled"))]
        day = site.seconds_by_group({self.DAY: runs})["all"]["2026-12-16"]
        self.assertEqual(day, {"useful": 30, "waste": 30, "failures": 30, "unclassified": 0, "unmeasured": 0})
        # Every run has a class: none of its time is unclassified, whatever the rounding.
        many = [self._gate(gate, "passed", "success", seconds=8) for gate in site.CI_WORKFLOWS for _ in range(3)]
        self.assertEqual(site.seconds_by_group({self.DAY: many})["all"]["2026-12-16"]["unclassified"], 0)

    def test_days_of_equal_time_have_equal_totals(self):
        split = [self._gate("static-analysis.yml", cls, conclusion, seconds=seconds) for cls, conclusion, seconds in
                 (("passed", "success", 20), ("failed", "failure", 20), ("cancelled", "cancelled", 5))]
        whole = [self._gate("static-analysis.yml", "passed", "success", seconds=45)]
        found = site.seconds_by_group({self.DAY: split, date(2026, 12, 15): whole})["all"]
        self.assertEqual([sum(found[day][key] for key in site.GROUPS) for day in ("2026-12-15", "2026-12-16")],
                         [45, 45])
        self.assertEqual((found["2026-12-16"]["useful"], found["2026-12-16"]["waste"],
                          found["2026-12-16"]["failures"]), (20, 5, 20))

    def test_a_day_with_no_measured_run_has_no_minutes_not_zero(self):
        day = site.seconds_by_group({self.DAY: [self._gate("e2e-gate.yml", None)]})["all"]["2026-12-16"]
        self.assertEqual(day, {"useful": None, "waste": None, "failures": None, "unclassified": None,
                               "unmeasured": 1})
        self.assertEqual(site.seconds_by_group({self.DAY: []})["all"]["2026-12-16"],
                         {"useful": 0, "waste": 0, "failures": 0, "unclassified": 0, "unmeasured": 0})

    def test_a_skipped_run_costs_zero_minutes(self):
        skipped = self._gate("e2e-gate.yml", None, conclusion="skipped")
        self.assertEqual(site.seconds_by_group({self.DAY: [skipped]})["all"]["2026-12-16"],
                         {"useful": 0, "waste": 0, "failures": 0, "unclassified": 0, "unmeasured": 0})

    def test_a_rerun_days_later_counts_in_the_queue_of_a_short_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            resumed = _run("test-gate.yml", "a", "2026-12-01T10:00:00Z", "2026-12-05T00:20:00Z",
                           jobs=[{"started": "2026-12-05T00:05:00Z", "queue_s": 300, "seconds": 60}])
            BuildTests._store(BuildTests(), data, "2026-12-01", [resumed], {})
            BuildTests._store(BuildTests(), data, "2026-12-17", [], {})
            for days in ("1", "90"):
                self.assertEqual(site.main(["build", "--data", str(data), "--out", str(out), "--days", days]), 0)
                queue = json.loads((out / "data.json").read_text(encoding="utf-8"))["queue"]
                self.assertEqual((queue["days"], queue["hours"][0]["jobs"], queue["hours"][0]["p50"]),
                                 (14, 1, 300.0), days)

    def test_the_recent_wait_covers_its_days_in_a_short_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            for day in range(10, 17):
                minutes = 30 if day == 16 else 1
                push = _run("test-gate.yml", f"s{day}", f"2026-12-{day}T10:00:00Z", f"2026-12-{day}T10:{minutes:02d}:00Z")
                BuildTests._store(BuildTests(), data, f"2026-12-{day}", [push], {})
            results = []
            for days in ("1", "7"):
                site.main(["build", "--data", str(data), "--out", str(out), "--days", days])
                results.append(json.loads((out / "data.json").read_text(encoding="utf-8"))["waits"]["recent"])
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], {"pushes": 7, "p50": 1.0, "days": 7})

    def test_the_first_day_reads_its_retained_neighbour(self):
        for previous in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                data, out = Path(tmp, "data"), Path(tmp, "site")
                if previous:
                    BuildTests._store(BuildTests(), data, "2026-12-15", [], {})
                push = _run("test-gate.yml", "a", "2026-12-16T00:03:00Z", "2026-12-16T00:13:00Z")
                BuildTests._store(BuildTests(), data, "2026-12-16", [push], {})
                waits = []
                for days in ("1", "2"):
                    site.main(["build", "--data", str(data), "--out", str(out), "--days", days])
                    found = json.loads((out / "data.json").read_text(encoding="utf-8"))["waits"]
                    waits.append((found["days"], found["last_gate"], found["recent"]["pushes"]))
            expected = ({"2026-12-16": {"pushes": 1, "p50": 10.0, "p90": 10.0}}, [["test-gate.yml", 1]], 1) \
                if previous else ({}, [], 0)
            self.assertEqual(waits, [expected, expected], previous)

    def test_a_push_before_the_window_is_not_shown(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            for day, minutes in ((14, 5), (15, 7), (16, 9)):
                push = _run("e2e-gate.yml" if day == 14 else "test-gate.yml", f"s{day}",
                            f"2026-12-{day}T10:00:00Z", f"2026-12-{day}T10:{minutes:02d}:00Z")
                BuildTests._store(BuildTests(), data, f"2026-12-{day}", [push], {})
            site.main(["build", "--data", str(data), "--out", str(out), "--days", "2"])
            waits = json.loads((out / "data.json").read_text(encoding="utf-8"))["waits"]
        self.assertEqual(sorted(waits["days"]), ["2026-12-15", "2026-12-16"])
        self.assertEqual(waits["last_gate"], [["test-gate.yml", 2]])
        self.assertEqual(waits["recent"]["pushes"], 3)

    def test_a_passed_e2e_run_of_unknown_plan_is_counted(self):
        runs = [_run("e2e-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z", kind="full"),
                _run("e2e-gate.yml", "b", "2026-12-16T11:00:00Z", "2026-12-16T11:30:00Z", kind=None)]
        self.assertEqual(site.e2e_plans({date(2026, 12, 16): runs})["2026-12-16"],
                         {"full": 1, "affected": 0, "docs-only": 0, "other": 0, "unknown": 1})

    def test_a_rerun_that_kept_the_plan_job_has_an_unknown_plan(self):
        def rerun(kind, plan_attempt):
            return _run("e2e-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z", attempt=2, kind=kind,
                        jobs=[{"name": site.PLAN_JOB, "attempt": plan_attempt, "seconds": 5},
                              {"name": "Full E2E gate", "attempt": 2, "seconds": 5}])
        runs = [rerun("full", 1), rerun("docs-only", 2),
                _run("e2e-gate.yml", "b", "2026-12-16T11:00:00Z", "2026-12-16T11:30:00Z", kind="docs-only",
                     jobs=[{"name": site.PLAN_JOB, "attempt": 1, "seconds": 5}])]
        self.assertEqual(site.e2e_plans({date(2026, 12, 16): runs})["2026-12-16"],
                         {"full": 0, "affected": 0, "docs-only": 2, "other": 0, "unknown": 1})

    def test_a_return_to_an_earlier_sha_is_another_push(self):
        runs = [_run("test-gate.yml", sha, f"2026-12-16T{hour}:00:00Z", f"2026-12-16T{hour}:05:00Z", prs=[7])
                for sha, hour in (("a", 10), ("b", 11), ("a", 12))]
        self.assertEqual(site.pushes_per_pr(runs), {"prs": 1, "p50": 3, "p90": 3})

    def test_the_queue_window_is_by_job_start(self):
        def gate(started, queue):
            return _run("test-gate.yml", "a", "2026-12-03T23:50:00Z", "2026-12-04T00:10:00Z",
                        jobs=[{"started": started, "queue_s": queue}])
        runs = [gate("2026-12-04T00:01:00Z", 300), gate("2026-12-04T00:02:00Z", 360),
                gate("2026-12-03T23:59:00Z", 999), gate("2026-12-18T00:00:00Z", 999)]
        hours = site.queue_by_hour(runs, date(2026, 12, 4), date(2026, 12, 17))
        self.assertEqual(hours[0], {"hour": 0, "jobs": 2, "p50": 300.0, "p90": 360.0})
        self.assertEqual(hours[23]["jobs"], 0)


if __name__ == "__main__":
    unittest.main()
