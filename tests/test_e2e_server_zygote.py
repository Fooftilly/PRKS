"""The E2E server zygote forks a fresh process per request (no Chromium, no PostgreSQL)."""

import contextlib
import errno
import io
import json
import os
import select
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, cast
from unittest import mock

from tests.e2e import server_zygote

CHILD = """
import json, os, random, sys, threading
def _open(fd):
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False
print(json.dumps({
    "argv": sys.argv[1:],
    "cwd": os.getcwd(),
    "env": os.environ.get("ZYGOTE_TEST_VALUE"),
    "other_env": "ZYGOTE_PARENT_ONLY" in os.environ,
    "stdin": sys.stdin.read(),
    "random": random.random(),
    "fds": sorted(os.readlink("/proc/self/fd/%d" % fd) for fd in range(3, 64) if _open(fd)),
    "threads": threading.active_count(),
}))
print("to stderr", file=sys.stderr)
mode = sys.argv[1]
if mode == "wait":
    threading.Event().wait()
if mode == "message":
    raise SystemExit("refused")
if mode == "ctypes":
    import ctypes, socket
    held = [socket.socket() for _ in range(4)]
    callbacks = [ctypes.CFUNCTYPE(ctypes.c_int)(lambda: 1) for _ in range(3000)]
    raise SystemExit(0 if all(cb() == 1 for cb in callbacks) else 5)
if mode == "pipe":
    r, w = os.pipe()
    os.close(r)
    try:
        os.write(w, b"x")
    except BrokenPipeError:
        raise SystemExit(0)
    raise SystemExit(6)
raise SystemExit(int(mode))
"""


FORK_FAILS_ONCE = """
import errno, os, sys
sys.path.insert(0, os.getcwd())
from tests.e2e import server_zygote
real_fork = os.fork
forks = []
def fork():
    forks.append(1)
    if len(forks) == 2:
        raise OSError(errno.EAGAIN, os.strerror(errno.EAGAIN))
    return real_fork()
os.fork = fork
server_zygote.serve()
"""


@unittest.skipUnless(server_zygote.available(), "needs Linux pidfds")
class ServerZygoteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.script = os.path.join(self.tmp.name, "child.py")
        Path(self.script).write_text(CHILD, encoding="utf-8")
        os.environ["ZYGOTE_PARENT_ONLY"] = "1"
        self.addCleanup(os.environ.pop, "ZYGOTE_PARENT_ONLY", None)
        self.client = server_zygote.ZygoteClient(sys.executable)
        self.addCleanup(self.client.close)

    def spawn(self, mode, name):
        out = os.path.join(self.tmp.name, name + ".out")
        err = os.path.join(self.tmp.name, name + ".err")
        env = {"ZYGOTE_TEST_VALUE": name, "PATH": os.environ.get("PATH", "")}
        proc = self.client.spawn([self.script, mode], env, out, err, self.tmp.name)
        self.addCleanup(self.settle, proc)
        return proc, out, err

    def settle(self, proc):
        proc.kill()
        proc.wait(timeout=30)

    def owned_pidfd(self, pid):
        pidfd = os.pidfd_open(pid)
        self.addCleanup(os.close, pidfd)
        return pidfd

    def assert_ends(self, pidfd, message):
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        self.assertTrue(poller.poll(30000), message)

    def stopped(self, pid):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if Path("/proc/%d/stat" % pid).read_text(encoding="utf-8").rpartition(")")[2].split()[0] == "T":
                return
            time.sleep(0.01)
        self.fail("the child did not stop")

    def report(self, path):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            text = Path(path).read_text(encoding="utf-8") if os.path.exists(path) else ""
            if text.endswith("\n"):
                return json.loads(text.splitlines()[0])
            time.sleep(0.02)
        self.fail("the child wrote no report")

    def test_each_child_gets_its_own_process_environment_and_output(self):
        first, first_out, first_err = self.spawn("3", "first")
        second, second_out, _ = self.spawn("0", "second")
        self.assertEqual(first.wait(timeout=30), 3)
        self.assertEqual(second.wait(timeout=30), 0)
        self.assertNotEqual(first.pid, second.pid)
        one, two = self.report(first_out), self.report(second_out)
        self.assertEqual(one["argv"], ["3"])
        self.assertEqual(one["cwd"], os.path.realpath(self.tmp.name))
        self.assertEqual((one["env"], two["env"]), ("first", "second"))
        self.assertFalse(one["other_env"], "the child sees only the environment it was given")
        self.assertEqual(one["stdin"], "")
        self.assertEqual(
            [link for link in one["fds"] if link.startswith(("pipe:", "socket:", "anon_inode:"))], [],
            "no zygote pipe, socket or poller reaches the child",
        )
        self.assertEqual(one["threads"], 1)
        self.assertNotEqual(one["random"], two["random"])
        self.assertEqual(Path(first_err).read_text(encoding="utf-8"), "to stderr\n")
        self.assertEqual(first.poll(), 3)

    def test_a_child_keeps_the_descriptors_its_preloaded_libraries_hold(self):
        # libffi maps ctypes trampolines from a descriptor it opened at
        # preload; sockets that reuse a closed number make that fail.
        proc, _out, err = self.spawn("ctypes", "ctypes")
        self.assertEqual(proc.wait(timeout=60), 0, Path(err).read_text(encoding="utf-8"))

    def test_a_write_to_a_closed_peer_raises_like_in_a_fresh_interpreter(self):
        proc, _out, err = self.spawn("pipe", "pipe")
        self.assertEqual(proc.wait(timeout=60), 0, Path(err).read_text(encoding="utf-8"))

    def test_terminate_and_kill_reach_the_child_and_report_the_signal(self):
        proc, out, _ = self.spawn("wait", "term")
        self.report(out)
        self.assertIsNone(proc.poll())
        with self.assertRaises(subprocess.TimeoutExpired):
            proc.wait(timeout=0.2)
        proc.terminate()
        self.assertEqual(proc.wait(timeout=30), -signal.SIGTERM)
        proc.terminate()

        proc, out, _ = self.spawn("wait", "kill")
        self.report(out)
        proc.kill()
        self.assertEqual(proc.wait(timeout=30), -signal.SIGKILL)

    def test_a_child_seen_exited_by_poll_holds_no_descriptor(self):
        before = len(os.listdir("/proc/self/fd"))
        for index in range(20):
            proc, _, _ = self.spawn("0", "poll%d" % index)
            deadline = time.monotonic() + 30
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(proc.poll(), 0)
            proc.terminate()
        self.assertLess(len(os.listdir("/proc/self/fd")) - before, 5)

    def test_a_message_exit_is_status_one_with_the_message_on_stderr(self):
        proc, _, err = self.spawn("message", "message")
        self.assertEqual(proc.wait(timeout=30), 1)
        self.assertTrue(Path(err).read_text(encoding="utf-8").endswith("refused\n"))

    def test_a_child_that_ends_after_its_zygote_still_settles(self):
        proc, out, _ = self.spawn("wait", "lost")
        self.report(out)
        self.client._proc.kill()
        self.client._proc.wait()
        self.assertIsNone(proc.poll())
        with self.assertRaises(subprocess.TimeoutExpired):
            proc.wait(timeout=0.2)
        proc.terminate()
        self.assertEqual(proc.wait(timeout=30), server_zygote.LOST_EXIT)
        self.assertEqual(proc.poll(), server_zygote.LOST_EXIT)

    def test_a_signal_handler_that_stops_the_child_inside_a_signal_call_does_not_block(self):
        proc, out, _ = self.spawn("wait", "reentrant")
        self.report(out)
        real = signal.pidfd_send_signal
        entered = []

        def interrupted(pidfd, sig):
            if not entered:
                entered.append(sig)
                proc.poll()
                proc.terminate()
            real(pidfd, sig)

        with mock.patch.object(server_zygote.signal, "pidfd_send_signal", interrupted):
            worker = threading.Thread(target=proc.terminate, daemon=True)
            worker.start()
            worker.join(10)
        self.assertFalse(worker.is_alive(), "a reentrant stop blocked on the process lock")
        self.assertEqual(proc.wait(timeout=30), -signal.SIGTERM)

    def test_a_child_whose_setup_fails_leaves_its_siblings_alone(self):
        sibling, out, _ = self.spawn("wait", "sibling")
        self.report(out)
        missing = os.path.join(self.tmp.name, "missing", "child")
        failed = self.client.spawn([self.script, "0"], {}, missing + ".out", missing + ".err", self.tmp.name)
        self.assertEqual(failed.wait(timeout=30), 127)
        self.assertIsNone(sibling.poll())
        with self.assertRaises(subprocess.TimeoutExpired):
            sibling.wait(timeout=0.5)

    def test_a_reply_that_comes_after_its_spawn_gave_up_goes_to_no_later_spawn(self):
        zygote = self.client._proc.pid
        os.kill(zygote, signal.SIGSTOP)
        try:
            with mock.patch.object(self.client, "SPAWN_TIMEOUT", 0):
                with self.assertRaises(RuntimeError):
                    self.spawn("wait", "late")
        finally:
            os.kill(zygote, signal.SIGCONT)
        proc, out, _ = self.spawn("wait", "next")
        self.assertEqual(self.report(out)["env"], "next")
        with self.client._changed:
            self.assertTrue(self.client._changed.wait_for(lambda: 1 in self.client._exits, timeout=30))
        self.assertEqual(self.client._exits[1], 127)
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "late.out")))
        self.assertIsNone(proc.poll())

    def spawn_without_a_handle(self, name, zygote_action=None):
        real = os.pidfd_open
        calls = []

        def no_descriptors(pid, *args):
            calls.append(real(pid))
            if len(calls) == 1:
                self.addCleanup(os.close, calls[0])
            if len(calls) == 1:
                if zygote_action is not None:
                    zygote_action(self.client._proc)
                raise OSError(errno.EMFILE, "Too many open files")
            return calls[-1]

        with mock.patch.object(server_zygote.os, "pidfd_open", no_descriptors):
            with self.assertRaises(OSError):
                self.spawn("wait", name)
        return calls[0]

    def assert_ends_without_running(self, pidfd, out):
        self.assert_ends(pidfd, "a child without a handle kept running")
        self.assertFalse(os.path.exists(out), "a child without a handle ran its program")

    def test_a_child_whose_handle_cannot_be_built_ends_without_running(self):
        pid = self.spawn_without_a_handle("unhandled")
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "unhandled.out")))
        self.assertEqual(self.client.wait_exit(1, 30), 127)
        self.assert_ends_without_running(pid, os.path.join(self.tmp.name, "unhandled.out"))
        proc, out, _ = self.spawn("wait", "after")
        self.assertEqual(self.report(out)["env"], "after")
        self.assertIsNone(proc.poll())

    def test_a_child_without_a_handle_waits_for_a_stalled_zygote_without_running(self):
        zygote = []
        pid = self.spawn_without_a_handle("stalled", lambda proc: (zygote.append(proc), os.kill(proc.pid, signal.SIGSTOP)))
        self.addCleanup(os.kill, zygote[0].pid, signal.SIGCONT)
        time.sleep(0.5)
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "stalled.out")))
        os.kill(zygote[0].pid, signal.SIGCONT)
        self.assert_ends_without_running(pid, os.path.join(self.tmp.name, "stalled.out"))

    def test_a_child_without_a_handle_ends_without_running_when_its_zygote_is_killed(self):
        def kill(proc):
            proc.kill()
            proc.wait()

        pid = self.spawn_without_a_handle("orphaned", kill)
        self.assert_ends_without_running(pid, os.path.join(self.tmp.name, "orphaned.out"))

    def test_a_child_that_ends_before_its_start_leaves_its_siblings_alone(self):
        sibling, sibling_out, _ = self.spawn("wait", "sibling")
        self.report(sibling_out)
        real = os.pidfd_open

        def kill_before_watch(pid, *args):
            pidfd = real(pid, *args)
            signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            poller = select.poll()
            poller.register(pidfd, select.POLLIN)
            self.assertTrue(poller.poll(30000))
            return pidfd

        with mock.patch.object(server_zygote.os, "pidfd_open", kill_before_watch):
            ended, _, _ = self.spawn("wait", "ended")
        self.assertEqual(ended.wait(timeout=30), -signal.SIGKILL)
        self.assertTrue(self.client.alive())
        self.assertIsNone(sibling.poll())

    def test_a_wait_after_the_zygote_is_gone_does_not_delay_kill(self):
        proc, out, _ = self.spawn("wait", "stopped")
        self.report(out)
        os.kill(proc.pid, signal.SIGSTOP)
        self.stopped(proc.pid)
        self.client.close()
        outcome = []
        entered = threading.Event()
        waiting = proc._ended_without_report

        def ended_without_report(timeout):
            entered.set()
            return waiting(timeout)

        proc._ended_without_report = ended_without_report

        def wait():
            try:
                outcome.append(proc.wait(timeout=5))
            except BaseException as error:
                outcome.append(error)

        waiter = threading.Thread(target=wait)
        waiter.start()
        self.assertTrue(entered.wait(10))
        time.sleep(0.2)
        started = time.monotonic()
        proc.kill()
        self.assertLess(time.monotonic() - started, 1.0)
        waiter.join(10)
        self.assertEqual(outcome, [server_zygote.LOST_EXIT])

    def test_a_lost_zygote_leaves_poll_kill_and_wait_working_without_free_descriptors(self):
        import resource

        proc, out, _ = self.spawn("wait", "exhausted")
        self.report(out)
        os.kill(proc.pid, signal.SIGSTOP)
        # The lost zygote ends its children: one that has not stopped yet would take that signal first.
        self.stopped(proc.pid)
        self.client.close()
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        held = []
        self.addCleanup(resource.setrlimit, resource.RLIMIT_NOFILE, (soft, hard))
        self.addCleanup(lambda: [os.close(fd) for fd in held])
        resource.setrlimit(resource.RLIMIT_NOFILE, (len(os.listdir("/proc/self/fd")) + 8, hard))
        while True:
            try:
                held.append(os.open(os.devnull, os.O_RDONLY))
            except OSError as error:
                self.assertEqual(error.errno, errno.EMFILE)
                break
        self.assertIsNone(proc.poll())
        proc.kill()
        self.assertEqual(proc.wait(timeout=30), server_zygote.LOST_EXIT)

    def test_a_zygote_lost_late_in_a_wait_does_not_extend_its_timeout(self):
        proc, out, _ = self.spawn("wait", "late-loss")
        self.report(out)
        self.addCleanup(proc.kill)
        killer = threading.Timer(0.35, self.client._proc.kill)
        killer.start()
        self.addCleanup(killer.cancel)
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            proc.wait(timeout=0.5)
        self.assertLess(time.monotonic() - started, 0.75)

    def test_a_fork_that_fails_fails_only_its_own_spawn(self):
        launcher = os.path.join(self.tmp.name, "zygote-without-a-second-fork")
        Path(launcher).write_text(
            "#!/bin/sh\nexec %s -c %s\n" % (sys.executable, shlex.quote(FORK_FAILS_ONCE)), encoding="utf-8"
        )
        os.chmod(launcher, 0o700)
        self.client = server_zygote.ZygoteClient(launcher)
        self.addCleanup(self.client.close)
        first, first_out, _ = self.spawn("wait", "first")
        self.report(first_out)
        with self.assertRaisesRegex(RuntimeError, "could not start a server"):
            self.spawn("wait", "second")
        third, third_out, _ = self.spawn("wait", "third")
        self.assertEqual(self.report(third_out)["env"], "third")
        self.assertIsNone(first.poll())
        self.assertIsNone(third.poll())

    def test_closing_the_zygote_terminates_live_children(self):
        proc, out, _ = self.spawn("wait", "orphan")
        self.report(out)
        pidfd = self.owned_pidfd(proc.pid)
        self.client.close()
        self.assert_ends(pidfd, "a child outlived its zygote")


PLATFORM_WITHOUT_PIDFDS = """
import os, signal, sys, unittest
sys.modules["resource"] = None
for module, name in ((os, "pidfd_open"), (signal, "pidfd_send_signal")):
    if hasattr(module, name):
        delattr(module, name)
names = ["tests.test_e2e_server_zygote." + case for case in sys.argv[1:]]
program = unittest.main(module=None, argv=["portable"] + names, exit=False)
sys.exit(0 if program.result.wasSuccessful() else 1)
"""


class PortabilityTests(unittest.TestCase):
    def test_the_tests_run_on_a_platform_without_resource_or_pidfds(self):
        cases = ["ServerZygoteTests", "AvailabilityTests", "SpawnIdentityTests", "EarlyExitReportTests"]
        result = subprocess.run(
            [sys.executable, "-c", PLATFORM_WITHOUT_PIDFDS, *cases],
            cwd=str(server_zygote.REPO),
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)


class AvailabilityTests(unittest.TestCase):
    def failing_pidfd_open(self, code):
        def pidfd_open(pid, *args):
            raise OSError(code, os.strerror(code))

        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(server_zygote.os, "pidfd_open", pidfd_open, create=True))
        stack.enter_context(mock.patch.object(server_zygote.signal, "pidfd_send_signal", mock.Mock(), create=True))
        return stack

    def test_a_kernel_without_pidfds_selects_plain_processes(self):
        with self.failing_pidfd_open(errno.ENOSYS):
            self.assertFalse(server_zygote.available())

    def test_a_resource_failure_is_not_taken_for_missing_support(self):
        with self.failing_pidfd_open(errno.EMFILE):
            with self.assertRaises(OSError):
                server_zygote.available()


class SpawnIdentityTests(unittest.TestCase):
    def test_an_exit_of_an_earlier_spawn_with_the_same_pid_is_not_this_spawns(self):
        client = server_zygote.ZygoteClient.__new__(server_zygote.ZygoteClient)
        client._changed = threading.Condition()
        client._spawned = {}
        client._abandoned = set()
        client._failed = {}
        client._exits = {}
        client._closed = False
        replies = [{"pid": 50, "id": 1}, {"exit": 1, "code": 0}, {"pid": 50, "id": 2}]
        client._proc = mock.Mock(stdout=io.StringIO("".join(json.dumps(r) + "\n" for r in replies)))
        client._read()
        self.assertEqual(client._spawned, {1: 50, 2: 50})
        self.assertEqual(client.exit_code(1), 0)
        self.assertIsNone(client.exit_code(2))

    def test_the_reader_publishes_closure_when_an_abandon_write_fails(self):
        client = server_zygote.ZygoteClient.__new__(server_zygote.ZygoteClient)
        client._changed = threading.Condition()
        client._send_lock = threading.Lock()
        client._spawned = {}
        client._abandoned = {1}
        client._failed = {}
        client._exits = {}
        client._closed = False
        stdin = mock.Mock()
        stdin.write.side_effect = BrokenPipeError()
        stdout = io.StringIO(json.dumps({"pid": 50, "id": 1}) + "\n" + json.dumps({"pid": 51, "id": 2}) + "\n")
        client._proc = mock.Mock(stdin=stdin, stdout=stdout)
        client._read()
        self.assertTrue(client.closed)
        self.assertEqual(client._spawned, {2: 51})
        self.assertIsNone(client.wait_exit(2, timeout=5))

    def reader_client(self, stdin, replies):
        client = server_zygote.ZygoteClient.__new__(server_zygote.ZygoteClient)
        client._changed = threading.Condition()
        client._send_lock = threading.Lock()
        client._spawned = {}
        client._abandoned = {1}
        client._failed = {}
        client._exits = {}
        client._closed = False
        stdout = io.StringIO("".join(json.dumps(r) + "\n" for r in replies))
        client._proc = mock.Mock(stdin=stdin, stdout=stdout)
        return client

    def test_the_reader_sends_an_abandon_without_holding_the_condition(self):
        held = []
        stdin = mock.Mock(closed=False)
        client = self.reader_client(stdin, [{"pid": 50, "id": 1}])
        stdin.write.side_effect = lambda text: held.append(cast(Any, client._changed)._is_owned())
        client._read()
        self.assertEqual(held, [False])

    def test_the_reader_keeps_reading_after_close_closed_the_command_stream(self):
        stdin = mock.Mock(closed=True)
        stdin.write.side_effect = ValueError("I/O operation on closed file.")
        client = self.reader_client(stdin, [{"pid": 50, "id": 1}, {"exit": 2, "code": 4}])
        client._read()
        self.assertEqual(client._exits, {2: 4})

    def test_the_reader_does_not_hide_a_value_error_of_an_open_stream(self):
        stdin = mock.Mock(closed=False)
        stdin.write.side_effect = ValueError("unrelated")
        client = self.reader_client(stdin, [{"pid": 50, "id": 1}])
        with self.assertRaisesRegex(ValueError, "unrelated"):
            client._read()

    def ended_process(self, client):
        ended = subprocess.Popen([sys.executable, "-c", "pass"])
        pidfd = os.pidfd_open(ended.pid)
        ended.wait()
        with mock.patch.object(server_zygote.os, "pidfd_open", return_value=pidfd):
            proc = server_zygote.ZygoteProcess(client, ended.pid, 1)
        self.addCleanup(lambda: proc._settled(0))
        return proc

    def early_exit_report(self, proc):
        from tests.e2e import harness

        server = harness.AppServer.__new__(harness.AppServer)
        setattr(server, "proc", proc)
        server.origin = "http://127.0.0.1:1"
        with tempfile.TemporaryDirectory() as folder:
            server._stderr_path = os.path.join(folder, "server.stderr")
            Path(server._stderr_path).write_text("Traceback: boom\n", encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stderr(output):
                server._report_early_exit()
        return output.getvalue().splitlines()

    @unittest.skipUnless(server_zygote.available(), "needs Linux pidfds")
    def test_poll_and_signals_do_not_wait_for_a_missing_report(self):
        client = mock.Mock(closed=False)
        client.exit_code.return_value = None
        proc = self.ended_process(client)
        self.assertIsNone(proc.poll())
        proc.terminate()
        proc.kill()
        client.wait_exit.assert_not_called()

    @unittest.skipUnless(server_zygote.available(), "needs Linux pidfds")
    def test_the_early_exit_report_waits_for_a_report_in_transit(self):
        exits = {}

        class InTransitClient:
            closed = False

            def send(self, message):
                pass

            def exit_code(self, spawn_id):
                return exits.get(spawn_id)

            def wait_exit(self, spawn_id, timeout):
                exits[spawn_id] = 3
                return 3

        proc = self.ended_process(cast(Any, InTransitClient()))
        self.assertIsNone(proc.poll())
        self.assertEqual(self.early_exit_report(proc)[0], (
            "[e2e-server-exit] http://127.0.0.1:1 (pid %d) exited with 3 before it was stopped; stderr:" % proc.pid
        ))
        self.assertEqual(proc.poll(), 3)

    @unittest.skipUnless(server_zygote.available(), "needs Linux pidfds")
    def test_an_ended_child_whose_report_never_arrives_is_reported(self):
        client = mock.Mock(closed=False)
        client.exit_code.return_value = None
        client.wait_exit.return_value = None
        proc = self.ended_process(client)
        self.assertEqual(self.early_exit_report(proc), [
            "[e2e-server-exit] http://127.0.0.1:1 (pid %d) exited with an unknown status before it was stopped; stderr:" % proc.pid,
            "[e2e-server-exit] Traceback: boom",
        ])
        client.wait_exit.assert_called_once_with(1, server_zygote.REPORT_TIMEOUT)

    def test_a_settled_process_keeps_its_own_exit_code(self):
        client = mock.Mock(closed=False)
        client.exit_code.return_value = 3
        with mock.patch.object(server_zygote.os, "pidfd_open", return_value=-1, create=True):
            proc = server_zygote.ZygoteProcess(client, 50, 1)
        self.assertEqual(proc.poll(), 3)
        client.exit_code.return_value = None
        self.assertEqual(proc.poll(), 3)
        self.assertEqual(proc.wait(timeout=0), 3)

    @unittest.skipUnless(server_zygote.available(), "needs Linux pidfds")
    def test_a_report_stored_while_the_channel_closes_is_not_taken_for_a_lost_exit(self):
        ended = subprocess.Popen([sys.executable, "-c", "pass"])
        pidfd = os.pidfd_open(ended.pid)
        self.addCleanup(os.close, pidfd)
        ended.wait()
        exits = {}

        class ClosingClient:
            def send(self, message):
                pass

            def exit_code(self, spawn_id):
                return exits.get(spawn_id)

            def wait_exit(self, spawn_id, timeout):
                return exits.get(spawn_id)

            @property
            def closed(self):
                exits[1] = 3
                return True

        for read in ("poll", "wait"):
            with self.subTest(read):
                exits.clear()
                with mock.patch.object(server_zygote.os, "pidfd_open", return_value=os.dup(pidfd)):
                    proc = server_zygote.ZygoteProcess(cast(Any, ClosingClient()), ended.pid, 1)
                self.assertEqual(proc.poll() if read == "poll" else proc.wait(timeout=0), 3)


class EarlyExitReportTests(unittest.TestCase):
    def test_a_server_that_exited_on_its_own_reaches_the_worker_failure_output(self):
        import io

        from tests.e2e import harness, run

        class Exited:
            pid = 42

            def poll(self):
                return 3

        server = harness.AppServer.__new__(harness.AppServer)
        setattr(server, "proc", Exited())
        server.origin = "http://127.0.0.1:1"
        with tempfile.TemporaryDirectory() as folder:
            server._stderr_path = os.path.join(folder, "server.stderr")
            Path(server._stderr_path).write_text("Traceback: boom\n", encoding="utf-8")
            log = os.path.join(folder, "worker.log")
            with open(log, "w", encoding="utf-8") as handle, contextlib.redirect_stderr(handle):
                print("unrelated worker output", file=sys.stderr)
                server._report_early_exit()
                server.proc = None
                server._report_early_exit()
            lines = run._server_exit_lines(log)
        self.assertEqual(lines, [
            "[e2e-server-exit] http://127.0.0.1:1 (pid 42) exited with 3 before it was stopped; stderr:",
            "[e2e-server-exit] Traceback: boom",
        ])


if __name__ == "__main__":
    unittest.main()
