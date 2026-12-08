"""Unit tests for the desktop agent tools. Run: python -m unittest discover -s desktop_agent/tests -t ."""

import os
import tempfile
import unittest

_DATA = tempfile.mkdtemp(prefix="puchu-test-")
os.environ["PUCHU_DATA_DIR"] = _DATA

from desktop_agent.registry import TOOLS, ToolError, load_all  # noqa: E402

load_all()


class NotesTests(unittest.TestCase):
    def test_add_list_complete_delete(self):
        note = TOOLS["addNote"]({"text": "buy milk", "todo": True})
        nid = note["id"]
        self.assertIn("buy milk", TOOLS["listNotes"]({"open_todos_only": True})["result"])
        TOOLS["completeNote"]({"id": nid})
        self.assertEqual(TOOLS["listNotes"]({"open_todos_only": True})["result"], "No notes found.")
        TOOLS["deleteNote"]({"id": nid})
        with self.assertRaises(ToolError):
            TOOLS["deleteNote"]({"id": nid})

    def test_empty_text_rejected(self):
        with self.assertRaises(ToolError):
            TOOLS["addNote"]({"text": "   "})


class RoutineTests(unittest.TestCase):
    def test_save_run_delete(self):
        TOOLS["saveRoutine"]({"name": "Check", "steps": [{"tool": "getCurrentTime", "args": {}}]})
        self.assertIn("finished", TOOLS["runRoutine"]({"name": "check"})["result"])
        TOOLS["deleteRoutine"]({"name": "check"})

    def test_dangerous_tools_blocked(self):
        for bad in ["requestPowerAction", "executePowerAction", "runPythonScript", "deleteFile", "runRoutine"]:
            with self.subTest(tool=bad), self.assertRaises(ToolError):
                TOOLS["saveRoutine"]({"name": "x", "steps": [{"tool": bad, "args": {}}]})

    def test_unknown_tool_rejected(self):
        with self.assertRaises(ToolError):
            TOOLS["saveRoutine"]({"name": "x", "steps": [{"tool": "noSuchTool"}]})


class ReminderTests(unittest.TestCase):
    def test_needs_a_time(self):
        with self.assertRaises(ToolError):
            TOOLS["setReminder"]({"message": "hi"})

    def test_set_and_cancel(self):
        r = TOOLS["setReminder"]({"message": "hi", "minutes": 5})
        TOOLS["cancelReminder"]({"id": r["id"]})
        with self.assertRaises(ToolError):
            TOOLS["cancelReminder"]({"id": r["id"]})

    def test_bad_clock_time(self):
        with self.assertRaises(ToolError):
            TOOLS["setReminder"]({"message": "hi", "at": "25:99"})


class FocusTests(unittest.TestCase):
    def test_start_and_stop(self):
        out = TOOLS["startFocus"]({"work_minutes": 1, "break_minutes": 1, "cycles": 2})
        self.assertIn("2 x 1 min work", out["result"])
        self.assertIn("stopped", TOOLS["stopFocus"]({})["result"])
        self.assertEqual(TOOLS["stopFocus"]({})["result"], "No focus session is running.")

    def test_restart_replaces_old_session(self):
        TOOLS["startFocus"]({"cycles": 1})
        TOOLS["startFocus"]({"cycles": 1})
        TOOLS["stopFocus"]({})
        self.assertEqual(TOOLS["listReminders"]({})["reminders"], [])


class MediaTests(unittest.TestCase):
    def test_non_windows_refuses(self):
        import platform
        if platform.system() == "Windows":
            self.skipTest("Windows runs the real media key")
        with self.assertRaises(ToolError):
            TOOLS["mediaPlayPause"]({})


class PermanentDeleteTests(unittest.TestCase):
    def test_two_step_confirmation(self):
        home = os.path.expanduser("~")
        folder = tempfile.mkdtemp(dir=home)
        path = os.path.join(folder, "f.txt")
        with open(path, "w") as fh:
            fh.write("x")
        try:
            first = TOOLS["deleteFile"]({"path": path, "permanent": True})
            self.assertTrue(first["requires_confirmation"])
            self.assertTrue(os.path.exists(path))
            with self.assertRaises(ToolError):
                TOOLS["deleteFile"]({"path": path, "permanent": True, "execute_token": "bogus"})
            TOOLS["deleteFile"]({"path": path, "permanent": True, "execute_token": first["token"]})
            self.assertFalse(os.path.exists(path))
        finally:
            if os.path.exists(path):
                os.remove(path)
            os.rmdir(folder)


if __name__ == "__main__":
    unittest.main()
