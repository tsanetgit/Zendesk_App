"""The ZIS note action sends a Connect Note Type, and each caller picks one.

tsanetgit/Zendesk_App#258: action_ts_note posts type: {code} from its noteType
parameter. ForwardNote (a forwarded public Zendesk reply) sends `public`;
NoteCase (the field-driven Add Note, partner-only) sends `partner`. A caller
that omitted noteType would send {"code": ""}, which the Connect API rejects,
and on the forward path that rejection is silent (Catch -> NoOp). So every
caller is checked, not only the two known ones.
"""
from __future__ import annotations

import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
BUNDLE = ROOT / "zis" / "tsanet_connect_bundle.json"
NOTE_ACTION = "zis:tsanet_connect:action:action_ts_note"
EXPECTED = {
    ("flow_field_action", "NoteCase"): "partner",
    ("flow_forward_comment", "ForwardNote"): "public",
}


def _resources():
    return json.loads(BUNDLE.read_text())["resources"]


def _note_callers():
    found = {}
    for name, res in _resources().items():
        states = (res.get("properties", {}).get("definition", {}) or {}).get("States", {})
        for state, body in states.items():
            if body.get("ActionName") == NOTE_ACTION:
                found[(name, state)] = body.get("Parameters", {})
    return found


def test_note_action_sends_type_code_from_its_parameter():
    body = _resources()["action_ts_note"]["properties"]["definition"]["requestBody"]
    assert body.get("type") == {"code": "{{$.noteType}}"}
    assert body.get("summary") == "{{$.text}}"


def test_each_note_caller_sends_its_type():
    callers = _note_callers()
    assert set(callers) == set(EXPECTED), "a new action_ts_note caller needs a noteType and an entry here"
    for key, code in EXPECTED.items():
        assert callers[key].get("noteType") == code, key
