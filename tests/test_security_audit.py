"""Regression corpus for scripts/security-audit.py.

Every test here pins a behavior that shipped wrong once, or a fail-closed
property the audit's own comments declare. Test names carry the issue the
behavior came from, so a future red test points at its history instead of
at archaeology. The receipts live in the issues and in tsanet-ops's
docs/CODER_DEFECT_PATTERNS.md.

Two conventions, both load-bearing:

1. FIXTURE STRINGS ARE ASSEMBLED, NEVER SPELLED. The audit scans every
   tracked .py file, including this one, for endpoint calls, audit markers,
   version-default shapes, and credential-shaped literals. A fixture spelled
   out verbatim would make the real repository audit flag this test file.
   Every string with audit significance is therefore concatenated from
   fragments split inside the matchable token, and the meta test at the
   bottom runs the real checks over this file's own bytes so a regression in
   the convention fails here, at pytest time, not at the next release run.

2. Assertions pin (status, check name, one discriminating token of detail).
   Detail prose has churned in every review round; full-string matches would
   make this suite a change detector rather than regression protection. The
   check names are centralized below so a rename is one deliberate edit.

xfail(strict=True) marks OPEN findings: the test asserts the CORRECT
behavior and is expected to fail until the issue is fixed, at which point
the strict XPASS turns the suite red and forces promotion to a plain test.
"""
from __future__ import annotations

import datetime
import importlib.util
import os
import pathlib
import re
import shutil
import subprocess
import sys

import pytest

GIT = shutil.which("git")

REPO = pathlib.Path(__file__).resolve().parents[1]
AUDIT_PATH = REPO / "scripts" / "security-audit.py"


def _load(path: pathlib.Path, name: str):
    """Load a script by path without leaving bytecode next to it."""
    prev = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        prev, sys.dont_write_bytecode = sys.dont_write_bytecode, prev


audit = _load(AUDIT_PATH, "security_audit")

# ── check names, centralized (assertion convention 2) ───────────────────
DEP_CHECK = "no unexcused calls to sunsetting endpoints"
READ_CHECK = "every file in deprecation scope was read"
ANCHOR_CHECK = "the v1-base anchor is readable in every bundle file"
STALE_CHECK = "every audit marker follows exactly one call it names"
DATED_CHECK = "every audit marker is complete for its kind"
DEGRADES_CHECK = "no calls that die at their sunset remain"
DELIBERATE_CHECK = "no sunsetting calls carry a current allow marker"
TREE_CHECK = "the scanned tree is exactly this tree"
DRIFT_CHECK = "duplicated bundle helpers stay identical"
SECRETS_CHECK = "no embedded credentials anywhere in the repository"

# ── assembled fragments (fixture convention 1) ───────────────────────────
V1 = "v" + "1"
V2 = "v" + "2"
OR2 = "|" + "|"                       # never spell the JS or-operator pair
BASEURL = "base" + "Url"
WH_REL = "/web" + "hooks"             # relative endpoint path
COLLAB = "/collaboration-" + "requests?"
ALLOW = "audit-" + "allow"
DEGRADES = "audit-" + "degrades"
HOST = "connect2.tsanet." + "org"


def baseurl_fn(default=V1):
    """function baseUrl(version) { ... (version || '<default>') ... }"""
    return ("function " + BASEURL + "(version) { return 'https://" + HOST
            + "' + '/' + (version " + OR2 + " '" + default + "'); }")


def baseurl_default_param(default=V1):
    return ("function " + BASEURL + "(version = '" + default
            + "') { return 'https://" + HOST + "' + '/' + version; }")


def marker(kind=None, key="v1-webhooks", until=None, tracker=None):
    s = "// " + (kind or ALLOW) + ": " + key
    if until:
        s += " until " + until
    if tracker:
        s += " tracked-by " + tracker
    return s


def rel_call(version=None):
    call = "tsanetGet('" + WH_REL + "'"
    if version:
        call += ", '" + version + "'"
    return call + ")"


JAN1 = datetime.date(2026, 1, 1)      # 365 days before the fixtures' 2027-01-01 sunset
OCT15 = datetime.date(2026, 10, 15)   # 78 days before it: inside the window
# The real table's sunset, for the tests that run the whole check.
# test_table_sunset_is_the_audits_and_the_rotation_scripts keeps it equal to
# the audit's webhook date and rotate-inbound-webhook.py's V1_SUNSET.
# PROVISIONAL(tsanetgit/Connect-API-Code#211): the February review may move it.
TABLE_SUNSET = datetime.date(2027, 7, 31)
TABLE_IN_WINDOW = TABLE_SUNSET - datetime.timedelta(days=78)


@pytest.fixture(autouse=True)
def _clean_results():
    audit.RESULTS.clear()
    yield
    audit.RESULTS.clear()


def by_check():
    return {r["check"]: r for r in audit.RESULTS}


def tree(tmp_path, files):
    """Write a fixture tree and hand back (root, Scan) the checks accept."""
    for rel, body in files.items():
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(body, bytes):
            p.write_bytes(body)
        else:
            p.write_text(body)
    paths = sorted(str(pathlib.PurePosixPath(r)).replace("/", os.sep)
                   for r in files)
    return str(tmp_path), audit.Scan(paths, "fixture", False)


# ── ALLOW_MARKER: the named-group representation (#162 → #168 → #170) ───

def test_marker_regex_uses_named_groups_170():
    """#162 renumbered positional groups and one consumer went stale (#168).
    Named groups delete the class; this pins the representation."""
    assert {"kind", "key", "date", "malformed", "tracker"} <= set(
        audit.ALLOW_MARKER.groupindex)


def test_marker_parses_every_field():
    m = audit.ALLOW_MARKER.search(
        marker(until="2027-01-01", tracker="#101"))
    assert m.group("kind") == "allow"
    assert m.group("key") == "v1-webhooks"
    assert m.group("date") == "2027-01-01"
    assert m.group("tracker") == "#101"
    assert m.group("malformed") is None


def test_marker_malformed_expiry_is_captured_not_dropped_159():
    m = audit.ALLOW_MARKER.search(marker(until="soon"))
    assert m.group("date") is None
    assert m.group("malformed") == "soon"


# ── _excuses: the six admission conditions (#151, #152) ──────────────────

def _mk(line):
    return audit.ALLOW_MARKER.search(line)


def test_degrades_never_excuses_152():
    m = _mk(marker(kind=DEGRADES, until="2026-12-31", tracker="#101"))
    assert audit._excuses(m, "v1-webhooks", "2027-01-01", today=JAN1) is False


def test_undated_marker_excuses_nothing_151():
    assert audit._excuses(_mk(marker()), "v1-webhooks", "2027-01-01",
                          today=JAN1) is False


def test_expired_marker_excuses_nothing_151():
    m = _mk(marker(until="2025-12-31"))
    assert audit._excuses(m, "v1-webhooks", "2027-01-01", today=JAN1) is False


def test_escalation_window_withdraws_the_excuse_151():
    """Condition 6: within SUNSET_FAIL_WITHIN_DAYS a marker stops excusing
    no matter what its expiry says, so the scheduled FAIL cannot be
    deferred by writing a later date."""
    m = _mk(marker(until="2099-01-01"))
    assert audit._excuses(m, "v1-webhooks", "2027-01-01", today=OCT15) is False
    assert audit._excuses(m, "v1-webhooks", "2027-01-01", today=JAN1) is True


# ── _credit_calls: grant mechanics (per key since #230) ──────────────────

PAT_REL = r"""['"`]/webhooks['"`](?!\s*,\s*['"`]v2['"`])"""
PAT_ABS = r"(?<!\s)/" + V1 + WH_REL + r"(?!/(?:\d|\$?\{[^}]*id\b[^}]*\}))"  # fixture convention 1
REL_ENTRY = audit._Deprecated(
    pattern=PAT_REL, needs_v1_base=True, key="v1-webhooks",
    label="v1 webhook registration/list", sunset="2027-01-01", repl="/v2/webhooks")
ABS_ENTRY = REL_ENTRY._replace(pattern=PAT_ABS, needs_v1_base=False)


def credit(lines, entries=(REL_ENTRY,)):
    """(calls, credited), with each call reduced to its credited marker."""
    calls, credited = audit._credit_calls(lines, list(entries))
    return [mk for _, _, mk in calls], credited


def test_wrapped_migrated_call_is_not_flagged():
    """The two-line window exists so a call that wraps its version argument
    is not misread as the deprecated form (whose predictable 'fix' is a
    marker asserting something false)."""
    lines = [rel_call()[:-1] + ",", "          '" + V2 + "')"]
    assert credit(lines) == ([], set())


def test_marker_on_the_previous_line_is_not_a_grant():
    lines = [marker(until="2026-12-31"), rel_call()]
    assert credit(lines) == ([None], set())


def test_marker_ahead_of_the_call_on_the_same_line_is_not_a_grant():
    lines = ["/* " + ALLOW + ": v1-webhooks until 2026-12-31 */ " + rel_call()]
    assert credit(lines) == ([None], set())


def test_two_calls_one_marker_flags_the_line():
    lines = [rel_call() + "; " + rel_call() + " " + marker(until="2026-12-31")]
    assert credit(lines) == ([None, None], set())


def test_non_excusing_marker_is_still_credited_as_used():
    """An expired marker must be reported as expired, not additionally as
    'excused nothing' — two contradictory findings for one edit."""
    lines = [rel_call() + " " + marker(until="2025-01-01")]
    marks, credited = credit(lines)
    assert len(marks) == 1 and marks[0] is not None and len(credited) == 1
    assert not audit._excuses(marks[0], "v1-webhooks", "2027-01-01", JAN1)


def test_a_lone_call_in_either_spelling_is_credited_230():
    """The positive half of per-key crediting: one call in either spelling
    with its marker is credited, so the test below cannot pass by never
    crediting when two entries share a key."""
    for call in (rel_call(), "x('" + "/" + V1 + WH_REL + "')"):
        marks, credited = credit([call + " " + marker(until="2026-12-31")],
                                 (REL_ENTRY, ABS_ENTRY))
        assert len(marks) == 1 and marks[0] is not None and len(credited) == 1


def test_one_marker_never_credits_two_spellings_230():
    """#230 item 1: one call in each webhooks spelling plus one marker. Per
    spelling, each saw one call and the same marker was credited twice,
    excusing both. Per key the line holds two calls, so neither is credited,
    exactly as for two calls in the same spelling."""
    lines = [rel_call() + "; x('" + "/" + V1 + WH_REL + "') "
             + marker(until="2026-12-31")]
    assert credit(lines, (REL_ENTRY, ABS_ENTRY)) == ([None, None], set())


# ── baseUrl parsing: the anchor (#148 → #158 → #163, #164 open) ─────────

def test_decl_shapes_are_all_seen_163():
    arrow = BASEURL + " = (version) => 'x/' + (version " + OR2 + " '" + V1 + "')"
    bare_arrow = BASEURL + " = version => 'x/' + version"
    fn_expr = BASEURL + " = function (version) { return version; }"
    for body in (baseurl_fn(), arrow, bare_arrow, fn_expr):
        assert audit._has_baseurl(body), body
    assert not audit._has_baseurl("function otherHelper(v) { return v; }")


@pytest.mark.parametrize("body,want", [
    (baseurl_fn(V1), V1),
    (baseurl_fn(V2), V2),
    (baseurl_default_param(V1), V1),   # the spelling #163's review missed
    ("function " + BASEURL + "(v) { return h + '/' + (v ? v : '" + V1 + "'); }", V1),
    ("function " + BASEURL + "(v) { return h + '/' + (v ?? '" + V1 + "'); }", V1),
    ("function helper() {}", None),    # no declaration at all
])
def test_default_is_read_from_the_declaration_not_one_spelling_158(body, want):
    assert audit._baseurl_default(body) == want


# ── the anchor declaration (#164, fixed): promoted from the strict xfail ─
#
# The heuristic's comment-shadowing stays flawed BY DESIGN as the backstop
# for anchor-less non-bundle files — no test re-pins its internals, or the
# eternal-xfail problem is recreated. What the fix guarantees, and what
# these pin, is that anchored files never consult the heuristic at all and
# bundle files cannot silently lack an anchor.

ANCHOR_KW = "audit-" + "anchor"
DAPIV = "DEFAULT_API_VERSION"


def anchor_block(version=V1, var_version=None, var_name=None, opener="//"):
    tail = " -->" if opener == "<!--" else ""
    return (opener + " " + ANCHOR_KW + ": default-api-version " + version
            + tail + "\nvar " + (var_name or DAPIV) + " = '"
            + (var_version or version) + "';")


def shorthand_api(default=V1):
    """The declaration form #164 proved invisible to BASEURL_DECL."""
    return ("var api = { " + BASEURL + "(version) { return 'https://" + HOST
            + "/' + (version ?? '" + default + "'); } };")


def test_anchor_beats_span_comment_shadowing_164():
    """Promoted from the strict xfail: with an anchor, the span heuristic
    (whose first-quoted-token flaw remains, by design, in the fallback) is
    never consulted, so the shadowing comment cannot misgrade the file."""
    body = (anchor_block(V1) + "\nfunction " + BASEURL
            + "(version) { /* move to '" + V2 + "' in Q3 */ return 'https://"
            + HOST + "' + '/' + (version " + OR2 + " " + DAPIV + "); }")
    assert audit._anchor_status(body) == (V1, None)


def test_anchor_status_reads_version_and_coherence():
    assert audit._anchor_status(anchor_block(V1)) == (V1, None)
    assert audit._anchor_status("no anchor here") == (None, None)
    v, problem = audit._anchor_status(anchor_block(V1, var_version=V2))
    assert v is None and "assignment" in problem
    v, problem = audit._anchor_status(
        anchor_block(V1) + "\n" + anchor_block(V2))
    assert v is None and "disagree" in problem


def test_anchor_html_comment_form_works():
    assert audit._anchor_status(anchor_block(V1, opener="<!--")) == (V1, None)


def test_brace_in_string_cannot_move_the_anchor_reading_164(tmp_path):
    """Acceptance 3: the version comes from the anchor line, so a brace
    inside a string literal in the body has nothing to unbalance."""
    body = (anchor_block(V2) + "\nfunction " + BASEURL
            + "(v) { var sep = '{'; return 'https://" + HOST
            + "/' + (v ?? " + DAPIV + "); }\n" + rel_call())
    root, scan = tree(tmp_path, {"zaf-build/assets/main.js": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[ANCHOR_CHECK]["status"] == "PASS"
    assert r[DEP_CHECK]["status"] == "PASS"      # v2 base: migrated


def test_shorthand_with_anchor_is_detected_164(tmp_path):
    """Acceptance 1, detected half: object-method shorthand + ?? default,
    invisible to every heuristic, and the v1 call still surfaces because
    the anchor declares the base."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            anchor_block(V1) + "\n" + shorthand_api(V1) + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[ANCHOR_CHECK]["status"] == "PASS"
    assert r[DEP_CHECK]["status"] == "WARN"


def test_shorthand_without_anchor_fails_closed_164(tmp_path):
    """Acceptance 1, FAIL half: same file minus the anchor cannot reach a
    clean PASS — the missing anchor is the finding, and scanning is forced
    on so the call surfaces too."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": shorthand_api(V1) + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[ANCHOR_CHECK]["status"] == "FAIL"
    assert "no anchor" in r[ANCHOR_CHECK]["detail"]
    assert r[DEP_CHECK]["status"] == "WARN"


def test_incoherent_anchor_fails_and_still_scans(tmp_path):
    """Marker v1 / code v2 drift: the silent direction is scanning OFF
    while v1 ships, so incoherence FAILs and forces the scan on."""
    body = (anchor_block(V2, var_version=V1) + "\n" + shorthand_api(V1)
            + "\n" + rel_call())
    root, scan = tree(tmp_path, {"zaf-build/assets/main.js": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[ANCHOR_CHECK]["status"] == "FAIL"
    assert r[DEP_CHECK]["status"] == "WARN"


def test_non_api_bundle_file_needs_no_anchor(tmp_path):
    """deploy.js-shaped: talks to GitHub, never to TSANet — no baseUrl,
    no host literal, no relative deprecated tokens, so the anchor
    requirement does not fire and nothing is flagged."""
    body = ("function fetchLatest() { return client.request({url: "
            "'https://api.github.com/repos/x/releases/latest', cors: true}); }")
    root, scan = tree(tmp_path, {"zaf-build/assets/deploy.js": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[ANCHOR_CHECK]["status"] == "PASS"
    assert r[DEP_CHECK]["status"] == "PASS"


def test_bundle_json_is_exempt_from_the_anchor_but_not_the_scan(tmp_path):
    """JSON has no comment syntax, so it cannot carry an anchor — same
    constraint the marker doc records for audit-allow. The shipped ZIS
    bundle json keeps heuristic resolution and stays fully scanned."""
    body = '{"url": "https://' + HOST.replace("org", "net") + "/" + V1 + '/x"}'
    root, scan = tree(tmp_path, {"zaf-build/assets/bundle.json": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[ANCHOR_CHECK]["status"] == "PASS"


def test_real_bundle_files_carry_identical_coherent_anchors():
    """Byte-parity of the anchor+constant region across the two shipped
    bundle files, asserted against the REAL tree — a check, not a comment
    (defect pattern 7)."""
    bodies = {}
    for rel in ("zaf-build/assets/main.js", "zaf-build/assets/background.html"):
        body = (REPO / rel).read_text()
        assert audit._anchor_status(body) == (V1, None), rel
        m = audit.ANCHOR_DECL.search(body)
        line_start = body.rfind("\n", 0, m.start()) + 1
        end = body.find("\n", body.find("\n", m.end()) + 1)
        # Per-line strip: background.html's script block indents the same
        # two lines; indentation is presentation, the text is the contract.
        bodies[rel] = [ln.strip() for ln in body[line_start:end].splitlines()]
    vals = list(bodies.values())
    assert vals[0] == vals[1]


def test_sunset_urgency_math():
    assert audit._sunset_urgency([], today=JAN1) is None
    assert audit._sunset_urgency(["2027-01-01", "2026-02-01"],
                                 today=JAN1) == 31


# ── shared-helper machinery (#161, #165, #167 → Pattern 7) ───────────────

def test_norm_js_does_not_read_url_slashes_as_a_comment():
    """Probed blindness: stripping '//' without the (?<!:) guard normalised
    two different hosts to the same string, on the one helper the v1-base
    anchor is read from."""
    src = "return 'https:" + "//" + HOST + "'; " + "//" + " trailing"
    out = audit._norm_js(src)
    assert HOST in out
    assert "trailing" not in out
    assert "gone" not in audit._norm_js("a = 1; /* gone */ b = 2;")


def test_js_functions_brace_matching_captures_nested_bodies():
    src = ("function a(x) { if (x) { return { k: 1 }; } } "
           "function b() {}")
    fns = audit._js_functions(src)
    assert set(fns) == {"a", "b"}
    assert "k: 1" in fns["a"]


ADD_TAG = "function addTicketTag(id, tag) { return client.request(id, tag); }"


def test_undecodable_page_does_not_abort_the_sri_check_197(tmp_path):
    """The other pre-#197 abort site. check_sdk_sri reads .html, which is in
    SCANNED_SUFFIXES, and runs at main():1589 — before the deprecation scan."""
    tree(tmp_path, {"zaf-build/assets/background.html": b"\xff\xfe\x00broken"})
    audit.check_sdk_sri(str(tmp_path), network=False)
    hits = [r for r in audit.RESULTS if r["check"].startswith("SDK integrity")]
    assert hits, "the check recorded nothing, so it did not run"
    assert all(h["status"] == "FAIL" for h in hits)
    assert any("background.html" in h["check"] for h in hits)


def _bundle(tmp_path, main_extra="", bg_extra="", main_base=None, bg_base=None):
    return tree(tmp_path, {
        "zaf-build/assets/main.js":
            ADD_TAG + "\n" + (main_base or baseurl_fn()) + "\n" + main_extra,
        "zaf-build/assets/background.html":
            ADD_TAG + "\n" + (bg_base or baseurl_fn()) + "\n" + bg_extra,
    })


def test_identical_required_helpers_pass(tmp_path):
    root, _ = _bundle(tmp_path)
    audit.check_shared_helper_drift(root)
    assert by_check()[DRIFT_CHECK]["status"] == "PASS"


def test_drifted_required_helper_fails_165(tmp_path):
    other = baseurl_fn().replace(HOST, "connect2.tsanet." + "net")
    root, _ = _bundle(tmp_path, bg_base=other)
    audit.check_shared_helper_drift(root)
    r = by_check()
    assert r[DRIFT_CHECK]["status"] == "FAIL"
    assert "drifted" in r[DRIFT_CHECK]["detail"]


def test_undecodable_bundle_js_does_not_abort_the_drift_check_197(tmp_path):
    """#197 as it reaches THIS check. main() runs the drift check two checks
    before the deprecation scan, so an undecodable main.js aborted the whole
    audit here and the #197 fix downstream never got a chance to run."""
    root, _ = tree(tmp_path, {
        "zaf-build/assets/main.js": b"\xff\xfe\x00broken",
        "zaf-build/assets/background.html": ADD_TAG + "\n" + baseurl_fn(),
    })
    audit.check_shared_helper_drift(root)
    r = by_check()[DRIFT_CHECK]
    assert r["status"] == "FAIL"
    # The file, not just a byte offset: the comprehension this replaced
    # reported str(e) alone, which names a position in nothing.
    assert "main.js" in r["detail"]


def test_new_shared_helper_must_be_classified(tmp_path):
    extra = "function newThing() { return 1; }"
    root, _ = _bundle(tmp_path, main_extra=extra, bg_extra=extra)
    audit.check_shared_helper_drift(root)
    r = by_check()[DRIFT_CHECK]
    assert r["status"] == "FAIL" and "newThing" in r["detail"]


def test_missing_sentinel_is_vacuity_not_a_pass_160(tmp_path):
    root, _ = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn(),
        "zaf-build/assets/background.html": baseurl_fn(),
    })
    audit.check_shared_helper_drift(root)
    r = by_check()[DRIFT_CHECK]
    assert r["status"] == "FAIL" and "vacuous" in r["detail"]


def test_required_helper_leaving_one_file_is_drift_not_silence(tmp_path):
    arrow = BASEURL + " = (v) => 'https://" + HOST + "/' + (v " + OR2 + " '" + V1 + "');"
    root, _ = _bundle(tmp_path, bg_base=arrow)
    audit.check_shared_helper_drift(root)
    r = by_check()[DRIFT_CHECK]
    assert r["status"] == "FAIL" and "no longer found in both" in r["detail"]


# ── check_deprecated_endpoints end-to-end (#144, #145, #151, #152) ──────

def test_unmarked_relative_call_on_v1_base_is_a_finding_144(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[DEP_CHECK]
    assert r["status"] == "WARN" and "webhook" in r["detail"]


def test_migrating_the_default_clears_relative_calls_148(tmp_path):
    """The design premise: a relative path counts only against a v1 base,
    so migrating the base clears the finding instead of flagging forever.
    Post-#164 the migrated base is declared by the anchor — a bundle file
    without one cannot clear anything (see the fail-closed test)."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            anchor_block(V2) + "\n" + baseurl_fn(V2) + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[ANCHOR_CHECK]["status"] == "PASS"


def test_absolute_v1_call_needs_no_base_context_144(tmp_path):
    root, scan = tree(tmp_path, {
        "sync.py": "requests.get(f'{ts}" + "/" + V1 + WH_REL + "')"})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == "WARN"


ABS = "/" + V1 + WH_REL


@pytest.mark.parametrize("call, status", [
    # Not deprecated in the spec (Connect-API-Code 3.2.5), and the only
    # delete, so they survive the sunset: an id written inline is not flagged.
    ("requests.delete(f'{ts}" + ABS + "/{sid}')", "PASS"),
    ("requests.get(f'{ts}" + ABS + "/{sid}/deliveries')", "PASS"),
    ("fetch(`${base}" + ABS + "/${id}/secret`)", "PASS"),
    ("requests.delete('https://h" + ABS + "/55')", "PASS"),
    ("requests.delete(f'{ts}" + ABS + "/{sub[\"id\"]}')", "PASS"),
    # The deprecated list and create, however spelled, and an id the
    # pattern can't see (joined on with + or %s) are still flagged. So is
    # a placeholder not named as an id, or a literal sub-path.
    ("requests.get(f'{ts}" + ABS + "/{suffix}')", "WARN"),
    ("fetch(`${base}" + ABS + "/${path}`)", "WARN"),
    ("requests.post('https://h" + ABS + "/batch')", "WARN"),
    ("requests.get(f'{ts}" + ABS + "')", "WARN"),
    ("requests.get(f'{ts}" + ABS + "/')", "WARN"),
    ("fetch('https://h" + ABS + "/' + id)", "WARN"),
    ("requests.get(ts + '" + ABS + "/%s' % sid)", "WARN"),
    ("requests.get(f'{ts}" + ABS + "?page=0')", "WARN"),
])
def test_absolute_id_paths_survive_the_sunset_101(tmp_path, call, status):
    root, scan = tree(tmp_path, {"sync.py": call})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == status


def test_html_call_sites_are_scanned_145(tmp_path):
    """#144 read as a single-site problem for four releases because .html
    was not scanned; background.html held three of the four call sites."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/background.html":
            "<script>" + baseurl_fn() + "\n" + rel_call() + "</script>"})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == "WARN"


def test_unscanned_suffix_stays_out_of_scope(tmp_path):
    root, scan = tree(tmp_path, {
        "notes.md": baseurl_fn() + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == "PASS"


def test_the_audit_script_itself_is_excluded(tmp_path):
    """The audit's own pattern definitions must not read as call sites."""
    root, scan = tree(tmp_path, {
        audit.AUDIT_SCRIPT: baseurl_fn() + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == "PASS"


def test_marked_call_is_cleared_but_still_reported_151(tmp_path):
    """#151's exact hole: a valid marker cleared the finding AND the
    report, so the suite said all-clear with a live v1 call shipping."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  " + marker(until="2026-12-31")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[DELIBERATE_CHECK]["status"] == "WARN"
    assert "v1-webhooks" not in r[STALE_CHECK]["detail"]


def test_table_sunset_is_the_audits_and_the_rotation_scripts(tmp_path):
    """The webhook sunset lives in three places: the audit's table,
    rotate-inbound-webhook.py's V1_SUNSET and TABLE_SUNSET above. Moving one
    without the others must fail here, not pass quietly (#254 review)."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    detail = by_check()[DEP_CHECK]["detail"]
    assert f"(sunset {TABLE_SUNSET.isoformat()}, use /v2/webhooks)" in detail
    rotate = _load(REPO / "scripts" / "rotate-inbound-webhook.py", "rotate_sunset")
    assert rotate.V1_SUNSET == TABLE_SUNSET.isoformat()


def test_escalation_supersedes_the_marker_and_fails_151(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  " + marker(until="2099-01-01")})
    audit.check_deprecated_endpoints(root, scan, today=TABLE_IN_WINDOW)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "FAIL"
    assert "threshold" in r[DEP_CHECK]["detail"]
    warn = r[DELIBERATE_CHECK]["detail"]
    assert "no longer excusing" in warn
    # #159's double-report shape: one call must not be listed as deliberate
    # AND as a finding in the same run.
    assert "still in the tree" not in warn


def test_degrades_is_annotated_and_stays_a_finding_152(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  "
            + marker(kind=DEGRADES, tracker="#101")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEGRADES_CHECK]["status"] == "WARN"
    assert "#101" in r[DEGRADES_CHECK]["detail"]
    assert r[DEP_CHECK]["status"] == "WARN"


def test_degrades_without_a_tracker_fails_153(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  " + marker(kind=DEGRADES)})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[DATED_CHECK]
    assert r["status"] == "FAIL" and "tracked-by" in r["detail"]


def test_undated_tracked_degrades_passes_the_completeness_check_168(tmp_path):
    """A degrades marker needs a tracker and never an expiry, so an undated,
    tracked one is complete. The check was named "dated and current" until
    #168's second round, which made this PASS read as false; pinning it keeps
    the name and the rule it enforces from drifting apart again."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  "
            + marker(kind=DEGRADES, tracker="#101")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DATED_CHECK]["status"] == "PASS"


def test_stale_marker_warn_names_the_key_168(tmp_path):
    """The #168 regression: the WARN printed the marker's KIND where it
    meant its KEY, on the check whose whole job is naming a typo'd key."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + marker(key="v1-typo-key", until="2026-12-31")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[STALE_CHECK]
    assert r["status"] == "WARN" and "v1-typo-key" in r["detail"]


@pytest.mark.parametrize("line,cause,call_status", [
    (lambda: rel_call() + "; " + rel_call() + "  " + marker(until="2026-12-31"),
     "a second call on the line", "WARN"),
    (lambda: "/* " + ALLOW + ": v1-webhooks until 2026-12-31 */ " + rel_call(),
     "a marker placed before its call", "WARN"),
    (lambda: rel_call(version=V2) + "  " + marker(until="2026-12-31"),
     "a moved, migrated or deleted call", "PASS"),
], ids=["two-calls", "marker-before-call", "migrated-call"])
def test_uncredited_marker_warn_states_the_rule_168(tmp_path, line, cause,
                                                    call_status):
    """#168 round 3: a correctly keyed marker on a two-call line, or ahead of
    its call, is uncredited, and the WARN blamed a typo or a moved call. The
    detail now states the crediting rule itself, so it is true whatever the
    cause, and names each of these so the author knows whether to fix the
    line, delete the marker, or hunt for a typo."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + line()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[STALE_CHECK]["status"] == "WARN"
    assert "follows exactly one call to its endpoint" in r[STALE_CHECK]["detail"]
    assert cause in r[STALE_CHECK]["detail"]
    # A call still on v1 flags whatever its marker says; a migrated one is clear.
    assert r[DEP_CHECK]["status"] == call_status


@pytest.mark.parametrize("until,token", [
    (None, "no `until"),
    ("soon", "malformed expiry"),
    ("2026-02-30", "not a real date"),
    ("2025-06-01", "expired"),
])
def test_bad_markers_fail_with_the_right_message_159(tmp_path, until, token):
    """Three different mistakes, three different messages — and the
    shape-valid impossible date must be a finding, not an audit abort."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            baseurl_fn() + "\n" + rel_call() + "  " + marker(until=until)})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DATED_CHECK]["status"] == "FAIL"
    assert token in r[DATED_CHECK]["detail"]
    assert r[DEP_CHECK]["status"] == "WARN"   # the call itself still flags


def test_unreadable_anchor_in_the_bundle_fails_158(tmp_path):
    body = ("function " + BASEURL
            + "(version) { return HOSTS[env] + '/' + version; }")
    root, scan = tree(tmp_path, {"zaf-build/assets/main.js": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[ANCHOR_CHECK]["status"] == "FAIL"


def test_unreadable_anchor_outside_the_bundle_is_ordinary(tmp_path):
    body = ("function " + BASEURL
            + "(version) { return HOSTS[env] + '/' + version; }")
    root, scan = tree(tmp_path, {"scripts/tool.py": body})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[ANCHOR_CHECK]["status"] == "PASS"


def test_one_undecodable_file_does_not_abort_the_scan_197(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call(),
        "zaf-build/assets/bad.js": b"\xff\xfe\x00broken",
    })
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[DEP_CHECK]["status"] == "WARN"


def test_undecodable_file_is_named_and_fails_its_own_check_197(tmp_path):
    """The abort is gone, but the file is still unscanned. Silence there
    would trade a loud wrong answer for a quiet one: exit 3 flags coverage
    in release.yml today, so anything short of FAIL opens that gate."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call(),
        "zaf-build/assets/bad.js": b"\xff\xfe\x00broken",
    })
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[READ_CHECK]
    assert r["status"] == "FAIL"
    assert "bad.js" in r["detail"]          # named, not just counted
    assert "1 read" in r["detail"]          # and the buckets reconcile
    assert "of 2 in scope" in r["detail"]


def test_every_file_readable_passes_with_a_tally_197(tmp_path):
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    assert by_check()[READ_CHECK]["status"] == "PASS"


def test_the_read_record_survives_the_no_findings_return_197(tmp_path):
    """The record sits BEFORE `if not found: return`. Behind it, a tree with
    nothing deprecated in it reports no record at all and the run exits 0 —
    the loosened gate the severity choice exists to prevent. Every other test
    in this group uses a fixture that HAS a finding, so none of them would
    notice the block being moved."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/clean.js": "let x = 1;",
        "zaf-build/assets/bad.js": b"\xff\xfe\x00broken",
    })
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"       # nothing deprecated found
    assert r[READ_CHECK]["status"] == "FAIL"      # and the skip still reports
    assert "bad.js" in r[READ_CHECK]["detail"]


def test_both_buckets_are_named_not_just_counted_197(tmp_path):
    """Reported as if/elif, the undecodable FAIL swallowed the unreadable
    list: the tally said 1 unreadable and nothing said which file."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call(),
        "zaf-build/assets/bad.js": b"\xff\xfe\x00broken",
    })
    scan = audit.Scan(scan.paths + ["zaf-build/assets/gone.js"],
                      scan.source, scan.degraded)
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[READ_CHECK]
    assert r["status"] == "FAIL"            # undecodable still sets severity
    assert "bad.js" in r["detail"]
    assert "gone.js" in r["detail"]         # and the WARN bucket is not lost
    assert "of 3 in scope" in r["detail"]


def test_unopenable_file_warns_rather_than_passing_197(tmp_path):
    """The pre-existing `except OSError: continue` dropped these silently.
    WARN is the tightening; FAIL would move the release gate for a dirty
    working tree rather than for a defect in the code under review."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": baseurl_fn() + "\n" + rel_call()})
    scan = audit.Scan(scan.paths + ["zaf-build/assets/gone.js"],
                      scan.source, scan.degraded)
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()[READ_CHECK]
    assert r["status"] == "WARN"
    assert "gone.js" in r["detail"]


def test_undecodable_bundle_file_yields_exactly_one_finding_197(tmp_path):
    """Interplay with #200's anchor requirement: the undecodable `continue`
    fires before phase-1 anchor resolution, so a bundle file that will not
    decode is named once, by the read-coverage FAIL — never a second time
    by the anchor check, about bytes nothing could read."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": b"\xff\xfe\x00broken"})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[READ_CHECK]["status"] == "FAIL"
    assert "main.js" in r[READ_CHECK]["detail"]
    assert r[ANCHOR_CHECK]["status"] == "PASS"
    assert "main.js" not in r[ANCHOR_CHECK]["detail"]


# ── enumeration: _tree_files / check_scanned_tree (#184, #185, #193-195) ─

def test_plain_directory_takes_the_walk_route_184(tmp_path):
    (tmp_path / "a.js").write_text("let x = 1;")
    scan = audit._tree_files(str(tmp_path))
    assert "not a git repository" in scan.source
    assert scan.degraded is False
    assert scan.paths == ["a.js"]


def test_walk_prunes_a_nested_checkout_by_its_git_entry_184(tmp_path):
    (tmp_path / "a.js").write_text("x")
    nested = tmp_path / "vendor"
    nested.mkdir()
    (nested / ".git").write_text("gitdir: elsewhere")   # worktrees use a FILE
    (nested / "b.js").write_text("y")
    scan = audit._tree_files(str(tmp_path))
    assert scan.paths == ["a.js"]


@pytest.mark.skipif(GIT is None, reason="git not on PATH")
def test_git_route_reads_the_index_not_the_directory_185(tmp_path):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "tracked.js").write_text("x")
    (tmp_path / "untracked.js").write_text("y")
    subprocess.run(["git", "-C", str(tmp_path), "add", "tracked.js"],
                   check=True)
    scan = audit._tree_files(str(tmp_path))
    assert scan.source == "git ls-files"
    assert "tracked.js" in scan.paths
    assert "untracked.js" not in scan.paths     # #185's whole point


@pytest.mark.skipif(GIT is None, reason="git not on PATH")
def test_export_inside_an_ignoring_ancestor_is_fully_enumerated(tmp_path):
    """The ancestor-repo gate: git SUCCEEDS for an export unpacked inside
    some other checkout and silently applies that repo's ignore rules. The
    .git-exists gate routes the export to the walk instead."""
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / ".gitignore").write_text("*.json\n")
    export = tmp_path / "export"
    export.mkdir()
    (export / "manifest.json").write_text("{}")
    scan = audit._tree_files(str(export))
    assert "not a git repository" in scan.source
    assert "manifest.json" in scan.paths


def test_conflicted_index_duplicates_are_deduplicated_194(tmp_path, monkeypatch):
    """--cached emits an unmerged path once per stage; the raw list made
    the sentinel guard report a second checkout that did not exist and let
    counts disagree with their own detail lines."""
    (tmp_path / ".git").mkdir()
    sentinel = audit.AUDIT_SCRIPT.replace(os.sep, "/").encode()
    out = b"\0".join([sentinel, sentinel, sentinel, b"a.js"]) + b"\0"

    def fake_run(cmd, **kw):
        return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr=b"")

    monkeypatch.setattr(audit.subprocess, "run", fake_run)
    scan = audit._tree_files(str(tmp_path))
    assert scan.paths.count(audit.AUDIT_SCRIPT) == 1
    audit.check_scanned_tree(str(tmp_path), scan)
    assert by_check()[TREE_CHECK]["status"] == "PASS"


def test_degraded_enumeration_says_why_without_crashing(tmp_path, monkeypatch):
    """git's stderr is a message, not a path: a non-UTF-8 byte in it must
    render as U+FFFD instead of raising when the report prints."""
    (tmp_path / ".git").mkdir()
    (tmp_path / "a.js").write_text("x")

    def fake_run(cmd, **kw):
        raise subprocess.CalledProcessError(128, cmd,
                                            stderr=b"\xfffatal: boom")

    monkeypatch.setattr(audit.subprocess, "run", fake_run)
    scan = audit._tree_files(str(tmp_path))
    assert scan.degraded is True
    assert "fatal: boom" in scan.source
    scan.source.encode("utf-8")     # printable, no surrogates


def test_missing_sentinel_fails_the_tree_check(tmp_path):
    audit.check_scanned_tree(str(tmp_path),
                             audit.Scan(["a.js"], "fixture", False))
    r = by_check()[TREE_CHECK]
    assert r["status"] == "FAIL" and "not listing" in r["detail"]


def test_duplicate_sentinel_fails_as_a_second_checkout_193(tmp_path):
    twin = os.path.join(".claude", "worktrees", "x", audit.AUDIT_SCRIPT)
    audit.check_scanned_tree(
        str(tmp_path),
        audit.Scan([audit.AUDIT_SCRIPT, twin], "fixture", False))
    r = by_check()[TREE_CHECK]
    assert r["status"] == "FAIL" and "second checkout" in r["detail"]


def test_paths_inside_a_nested_checkout_fail_184(tmp_path):
    nested = tmp_path / "other"
    nested.mkdir()
    (nested / ".git").mkdir()
    (nested / "x.js").write_text("x")
    audit.check_scanned_tree(
        str(tmp_path),
        audit.Scan([audit.AUDIT_SCRIPT, os.path.join("other", "x.js")],
                   "fixture", False))
    r = by_check()[TREE_CHECK]
    assert r["status"] == "FAIL" and "nested checkout" in r["detail"]


def test_directory_entries_fail_as_unscanned_content(tmp_path):
    (tmp_path / "subdir").mkdir()
    audit.check_scanned_tree(
        str(tmp_path),
        audit.Scan([audit.AUDIT_SCRIPT, "subdir"], "fixture", False))
    r = by_check()[TREE_CHECK]
    assert r["status"] == "FAIL" and "unscanned" in r["detail"]


def test_degraded_scan_warns_instead_of_passing_quietly(tmp_path):
    audit.check_scanned_tree(
        str(tmp_path),
        audit.Scan([audit.AUDIT_SCRIPT], "filesystem walk (degraded)", True))
    assert by_check()[TREE_CHECK]["status"] == "WARN"


# ── check_no_embedded_secrets (#196) ─────────────────────────────────────

GHP = "ghp" + "_" + "A" * 24
SECRET_ASSIGN = "client_" + 'secret: "supersecret' + "value12345" + '"'


def test_token_literal_fails_wherever_it_sits_196(tmp_path):
    """#196's control probe: the same literal PASSed in scripts/ while the
    scan only read zaf-build/. The whole enumeration is in scope now."""
    root, scan = tree(tmp_path, {"scripts/rotate.py": "t = '" + GHP + "'"})
    audit.check_no_embedded_secrets(root, scan)
    r = by_check()[SECRETS_CHECK]
    assert r["status"] == "FAIL" and "GitHub PAT" in r["detail"]


def test_assignment_hit_teaches_the_dollar_name_convention(tmp_path):
    root, scan = tree(tmp_path, {"docs.js": SECRET_ASSIGN})
    audit.check_no_embedded_secrets(root, scan)
    r = by_check()[SECRETS_CHECK]
    assert r["status"] == "FAIL" and "$NAME" in r["detail"]


def test_prefix_token_hit_skips_the_remedy_it_cannot_use(tmp_path):
    root, scan = tree(tmp_path, {"scripts/rotate.py": "t = '" + GHP + "'"})
    audit.check_no_embedded_secrets(root, scan)
    assert "$NAME" not in by_check()[SECRETS_CHECK]["detail"]


def test_tally_buckets_add_up_to_the_enumeration(tmp_path):
    root, scan = tree(tmp_path, {
        "ok.js": "let x = 1;",
        "image.png": b"\x89PNG\xff\xfe",
    })
    scan = audit.Scan(scan.paths + ["ghost.js"], "fixture", False)
    audit.check_no_embedded_secrets(root, scan)
    r = by_check()[SECRETS_CHECK]
    assert r["status"] == "WARN"                      # unreadable ≠ clean
    assert "could not be opened" in r["detail"]
    assert "1 read" in r["detail"]
    assert "of 3 enumerated" in r["detail"]


def test_nothing_readable_is_a_fail_not_a_pass(tmp_path):
    root, scan = tree(tmp_path, {"image.png": b"\x89PNG\xff\xfe"})
    audit.check_no_embedded_secrets(root, scan)
    r = by_check()[SECRETS_CHECK]
    assert r["status"] == "FAIL" and "could not run" in r["detail"]


def test_clean_tree_passes_with_a_reconciling_tally(tmp_path):
    root, scan = tree(tmp_path, {"ok.js": "let x = 1;"})
    audit.check_no_embedded_secrets(root, scan)
    r = by_check()[SECRETS_CHECK]
    assert r["status"] == "PASS" and "of 1 enumerated" in r["detail"]


# ── workflow readers survive what they read (#201) ──────────────────────
#
# Four checks read .github/workflows/* and three caught nothing at all, so
# one undecodable byte in any workflow raised out of the FIRST check main()
# runs and exited 3 with an EMPTY report. These pin: no abort, the file
# NAMED (not silently skipped, never a pass), an ordinary OSError survived
# at the two sites that caught nothing, and — the one that would regress
# quietly — the naming FAIL not being swallowed by the vacuity FAIL.

WF_PERMS_CHECK = "every workflow declares its token scope"
WF_INJECT_CHECK = "no Actions expressions inside run: scripts"
WF_PIN_CHECK = "third-party actions SHA-pinned"
WF_RELEASE_CHECK = "release token least-privilege"

# A minimal well-formed workflow. Assembled like every other fixture: the
# audit reads this .py file too, and a spelled-out `uses: owner/repo@ref`
# would read as an unpinned action in the tree.
GOOD_WF = ("name: ok\n" + "permissions:\n  contents: read\n"
           + "on: push\njobs:\n  a:\n    steps:\n      - " + "run" + ": echo hi\n")
BAD_BYTES = b"name: broken\n# \xff\n"


def _wf_tree(tmp_path, files):
    for name, body in files.items():
        p = tmp_path / ".github" / "workflows" / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(body) if isinstance(body, bytes) else p.write_text(body)
    return str(tmp_path)


def test_undecodable_workflow_does_not_abort_any_reader_201(tmp_path):
    """All four sites, run against one poisoned tree — the acceptance
    criterion says verify by poisoning, not by patching one and re-testing."""
    root = _wf_tree(tmp_path, {"good.yml": GOOD_WF, "bad.yml": BAD_BYTES,
                               "release.yml": GOOD_WF})
    audit.check_all_workflows_declare_permissions(root)
    audit.check_workflow_permissions(root)
    audit.check_workflow_expression_injection(root)
    audit.check_action_pinning(root)
    r = by_check()
    for check in (WF_PERMS_CHECK, WF_INJECT_CHECK, WF_PIN_CHECK):
        assert check in r, f"{check} recorded nothing, so it did not run"
        assert r[check]["status"] == "FAIL", check
        assert "bad.yml" in r[check]["detail"], check   # named, not counted
    # The single-file reader shares the tree but not the poisoned file, so it
    # must still reach a verdict rather than being taken down by a sibling.
    assert WF_RELEASE_CHECK in r, "the release check did not run"


def test_undecodable_release_yml_fails_without_aborting_201(tmp_path):
    """The one single-file reader. Its `except OSError` never covered a
    decode error, because UnicodeDecodeError is a ValueError."""
    root = _wf_tree(tmp_path, {"release.yml": BAD_BYTES})
    audit.check_workflow_permissions(root)
    hits = [x for x in audit.RESULTS if x["check"] == "release workflow present"]
    assert hits and hits[0]["status"] == "FAIL"


def test_unopenable_workflow_survives_an_ordinary_oserror_201(tmp_path):
    """`:433` and `:471` caught NOTHING before, so a plain OSError aborted
    them too. A directory named like a workflow raises IsADirectoryError —
    a real OSError, unlike chmod, which does not fail when run as root."""
    root = _wf_tree(tmp_path, {"good.yml": GOOD_WF})
    (tmp_path / ".github" / "workflows" / "trap.yml").mkdir()
    audit.check_workflow_expression_injection(root)
    audit.check_action_pinning(root)
    r = by_check()
    assert r[WF_INJECT_CHECK]["status"] == "FAIL"
    assert "trap.yml" in r[WF_INJECT_CHECK]["detail"]
    assert r[WF_PIN_CHECK]["status"] == "FAIL"


def test_only_workflow_undecodable_names_it_rather_than_reporting_vacuity_201(tmp_path):
    """The regression that would be silent: `checked` counts BEFORE the read,
    so a directory whose only workflow will not decode reports the naming
    FAIL. Counting after would report 'no workflow files found', which names
    no file and describes a different tree ('0 read of 1' is not '0 of 0')."""
    root = _wf_tree(tmp_path, {"bad.yml": BAD_BYTES})
    audit.check_all_workflows_declare_permissions(root)
    r = by_check()[WF_PERMS_CHECK]
    assert r["status"] == "FAIL"
    assert "bad.yml" in r["detail"]
    assert "no workflow files found" not in r["detail"]


def test_readable_workflows_still_pass_201(tmp_path):
    """The guards must not turn a clean tree into a finding."""
    root = _wf_tree(tmp_path, {"good.yml": GOOD_WF})
    audit.check_all_workflows_declare_permissions(root)
    audit.check_workflow_expression_injection(root)
    audit.check_action_pinning(root)
    r = by_check()
    assert r[WF_PERMS_CHECK]["status"] == "PASS"
    assert r[WF_INJECT_CHECK]["status"] == "PASS"
    assert r[WF_PIN_CHECK]["status"] == "PASS"


@pytest.mark.parametrize("line_marker,completeness", [
    (lambda: marker(kind=DEGRADES, tracker="#101"), "PASS"),
    (lambda: marker(until="soon"), "FAIL"),
    (lambda: marker(until="2025-06-01"), "FAIL"),
    (lambda: marker(), "FAIL"),
], ids=["degrades", "malformed-allow", "expired-allow", "undated-allow"])
def test_allow_marker_check_passes_without_a_current_allow_marker_160(
        tmp_path, line_marker, completeness):
    """#160 review: the check was named "no deliberate sunsetting calls
    remain" and PASSed beside the degrades WARN on "1 deliberate call(s)",
    two opposite readings of one call, live in the shipped tree. It lists
    calls under a CURRENT allow marker, so it is named for that. A degrades
    marker is not an allow marker, and an expired or malformed allow marker
    is not current, so each of these PASSes and the name is true. The call
    itself stays a finding in every case, and an allow marker that is not
    current is reported by the completeness check instead."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            anchor_block(V1) + "\n" + rel_call() + "  " + line_marker()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DELIBERATE_CHECK]["status"] == "PASS"
    assert r[DELIBERATE_CHECK]["detail"] == "no call carries a current allow marker"
    assert r[DEP_CHECK]["status"] == "WARN"
    assert r[DATED_CHECK]["status"] == completeness


def test_sunset_pass_does_not_deny_an_excused_call_160(tmp_path):
    """#160: with every remaining call excused by a current allow marker,
    the sunset check PASSed with "no known-deprecated endpoint usage found"
    beside the WARN listing that very call. The PASS stays a PASS, so the
    exit code does not move, but it now says what is true: nothing
    unexcused, and where the excused call is reported."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js":
            anchor_block(V1) + "\n" + rel_call() + "  "
            + marker(until="2026-12-31")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[DEP_CHECK]["detail"].startswith(
        "no unexcused calls; 1 call(s) excused by a current allow marker")
    assert DELIBERATE_CHECK in r[DEP_CHECK]["detail"]
    assert r[DELIBERATE_CHECK]["status"] == "WARN"
    assert not [c for c, rec in r.items()
                if "no known-deprecated endpoint usage found" in rec["detail"]]
    assert "FAIL" not in {rec["status"] for rec in r.values()}


def test_sunset_pass_is_plain_with_no_calls_at_all_160(tmp_path):
    """#160 acceptance: with nothing marked and nothing unmarked, the
    sunset check still reads as a plain PASS."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": anchor_block(V1) + "\nvar x = 1;"})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[DEP_CHECK]["detail"] == "no known-deprecated endpoint usage found"
    assert r[DELIBERATE_CHECK]["status"] == "PASS"


def test_mixed_spelling_line_reads_like_a_same_spelling_line_230(tmp_path):
    """#230 item 1, end to end: a marker on a line with one call in each
    webhooks spelling produces exactly the results of a line with two calls
    in one spelling. Both calls are findings and the marker is stale."""
    runs = []
    for name, second in (("same", rel_call()),
                         ("mixed", "x('" + "/" + V1 + WH_REL + "')")):
        d = tmp_path / name
        d.mkdir()
        root, scan = tree(d, {"zaf-build/assets/main.js":
                              anchor_block(V1) + "\n" + rel_call() + "; "
                              + second + "  " + marker(until="2026-12-31")})
        audit.RESULTS.clear()
        audit.check_deprecated_endpoints(root, scan, today=JAN1)
        runs.append(by_check())
    same, mixed = runs
    assert mixed == same
    assert mixed[DEP_CHECK]["status"] == "WARN"
    assert mixed[STALE_CHECK]["status"] == "WARN"
    assert mixed[DELIBERATE_CHECK]["status"] == "PASS"


@pytest.mark.parametrize("line,token", [
    (lambda: rel_call() + "  " + marker(key="v1-typo-key"), "no `until"),
    (lambda: rel_call() + "; " + rel_call() + "  " + marker(until="2025-06-01"),
     "expired"),
], ids=["undated-misspelled", "expired-on-two-call-line"])
def test_uncredited_incomplete_marker_fails_completeness_230(
        tmp_path, line, token):
    """#230 item 2: completeness was asked only of markers credited to a
    call, so these PASSed "no undated, malformed or expired allow markers"
    while one sat in the tree. It is a property of the marker, so it FAILs
    here, and the marker is still reported as crediting nothing."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": anchor_block(V1) + "\n" + line()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DATED_CHECK]["status"] == "FAIL"
    assert token in r[DATED_CHECK]["detail"]
    assert r[STALE_CHECK]["status"] == "WARN"


def test_incomplete_marker_with_no_call_fails_completeness_230(tmp_path):
    """#230 item 2 where the call has moved away entirely: no call is found,
    so the sunset check takes its early return, and the completeness and
    stale records must already have been written before it."""
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": anchor_block(V1) + "\n" + marker()})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[DATED_CHECK]["status"] == "FAIL"
    assert "no `until" in r[DATED_CHECK]["detail"]
    assert r[STALE_CHECK]["status"] == "WARN"


def test_second_marker_for_one_call_is_named_a_duplicate_230(tmp_path):
    """#230 item 4: the first marker after the call is credited and excuses
    it; the second credits nothing, and its report says it is a duplicate
    rather than leaving the author to hunt for a typo."""
    second = " /* " + ALLOW + ": v1-webhooks until 2026-12-31 */"
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": anchor_block(V1) + "\n" + rel_call() + "  "
        + marker(until="2026-12-31") + second})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[STALE_CHECK]["status"] == "WARN"
    assert "a second marker on a line whose call already has one" in r[STALE_CHECK]["detail"]
    assert "a second marker on the line" in r[STALE_CHECK]["detail"]
    assert r[DEP_CHECK]["status"] == "PASS"
    assert r[DELIBERATE_CHECK]["status"] == "WARN"
    assert r[DATED_CHECK]["status"] == "PASS"


def test_marker_ahead_of_a_marked_call_is_not_called_a_duplicate_230(tmp_path):
    """A marker ahead of its call, on a line where a second marker after the
    call is credited, is uncredited for being ahead of the call. Calling it
    a duplicate would name the wrong cause (#230 gate review)."""
    ahead = "/* " + ALLOW + ": v1-webhooks until 2026-12-31 */ "
    root, scan = tree(tmp_path, {
        "zaf-build/assets/main.js": anchor_block(V1) + "\n" + ahead + rel_call()
        + "  " + marker(until="2026-12-31")})
    audit.check_deprecated_endpoints(root, scan, today=JAN1)
    r = by_check()
    assert r[STALE_CHECK]["status"] == "WARN"
    assert "a second marker on a line whose call already has one" not in r[STALE_CHECK]["detail"]
    assert r[DEP_CHECK]["status"] == "PASS"


# ── counts and their detail lines read the same list (#194) ─────────────

@pytest.mark.parametrize("kind,today,check,label", [
    (DEGRADES, JAN1, DEGRADES_CHECK,
     "deliberate call(s) that do NOT survive their sunset"),
    (None, JAN1, DELIBERATE_CHECK, "deliberate call(s) still in the tree"),
    (None, TABLE_SUNSET - datetime.timedelta(days=90), DELIBERATE_CHECK,
     "marker(s) no longer excusing"),
], ids=["degrading", "still-marked", "superseded"])
def test_every_count_matches_its_list_on_a_duplicated_scan_194(
        tmp_path, kind, today, check, label):
    """#194 named two of these three counts and the fix (#202) covered all
    three, but only the first was pinned: restoring the original shape
    (count the raw list, render its deduped copy) at either of the other two
    left the suite green.

    The duplicate comes from the enumeration, as in #194's own receipt,
    which repeated each path three times: here the same path is handed
    over twice, so the same call is scanned twice. This input replaced a
    line with both webhooks spellings under one marker, which duplicated
    only because one marker was credited once per spelling. #230 credits
    per key, so that line no longer produces a duplicate, and a test whose
    input stops producing a duplicate passes on the defect it exists to
    catch.
    The same limit applies here: if check_deprecated_endpoints ever
    dedupes scan.paths itself, this input stops duplicating and this test
    goes vacuous."""
    body = (anchor_block(V1) + "\n" + rel_call() + "  "
            + marker(kind=kind, until=None if kind else
                     (TABLE_SUNSET - datetime.timedelta(days=1)).isoformat(),
                     tracker="#101" if kind else None))
    root, scan = tree(tmp_path, {"zaf-build/assets/main.js": body})
    scan = scan._replace(paths=scan.paths * 2)
    audit.check_deprecated_endpoints(root, scan, today=today)
    r = by_check()[check]
    assert r["status"] == "WARN"
    part = [p for p in r["detail"].split(" | ") if label in p]
    assert len(part) == 1, r["detail"]
    m = re.match(r"(\d+) " + re.escape(label), part[0])
    assert m, part[0]
    stated = int(m.group(1))
    listed = part[0].count("zaf-build/assets/main.js:")
    assert stated == listed == 1, f"count says {stated}, list shows {listed}"


# ── meta: this file is invisible to the audit it tests ──────────────────

def test_meta_this_file_trips_none_of_the_audit_patterns():
    """Enforces fixture convention 1 at pytest time. If an assembled
    fragment is ever 'simplified' back into a spelled-out literal, the
    real checks running over this file's own bytes catch it here, not in
    the next release run."""
    rel = os.path.relpath(__file__, REPO)
    scan = audit.Scan([rel], "meta", False)
    audit.check_deprecated_endpoints(str(REPO), scan, today=JAN1)
    bad = [r for r in audit.RESULTS if r["status"] != "PASS"]
    assert not bad, bad
    audit.RESULTS.clear()
    audit.check_no_embedded_secrets(str(REPO), scan)
    bad = [r for r in audit.RESULTS if r["status"] != "PASS"]
    assert not bad, bad
