"""Exercise only isolated setup decisions. No installer or system tool is invoked."""
import json
import plistlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def section(name, start, stop):
    source = (SCRIPTS / (name + ".sh")).read_text()
    first = source.index(start)
    return source[first:source.index(stop, first)] + "\n"


class SetupAudit(unittest.TestCase):
    def setUp(self):
        scratch = SCRIPTS.parent / ".build.noindex"
        scratch.mkdir(exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def invoke(self, code, *args, python=False):
        command = ([sys.executable, "-I", "-B", "-c", code] if python else
                   ["/bin/bash", "--noprofile", "--norc", "-c", "set -euo pipefail\n" + code, "fixture"])
        return subprocess.run([*command, *args], cwd=self.home, capture_output=True,
                              text=True, timeout=2, env={"HOME": str(self.home),
                              "TMPDIR": str(self.home), "PATH": str(self.home / "empty-bin")})

    def bridge(self, name, server):
        # Keep the caller's per-server update loop. Stop before backup or disk migration.
        loop = section("migrate-to-daemon", "        changed = False", "        if changed:")
        config = self.home / ".mcp.json"
        original = json.dumps({"mcpServers": {name: server}}) + "\n"
        config.write_text(original)
        result = self.invoke("""
import json, pathlib
file = pathlib.Path.home() / '.mcp.json'
command = bun = str(file.parent / 'bun')
bridge = str(file.parent / 'voicelayer-mcp-bridge')
args = [bridge]
for file in [file]:
    if file.is_file():
        data = json.loads(file.read_text())
""" + loop + """
        print(json.dumps(data, indent=2) if changed else file.read_text().rstrip('\\n'))
""", python=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return original, result.stdout

    def test_notes_bridge_keeps_exact_config(self):
        original, proposed = self.bridge("notes", {"command": "bun", "args": [
            str(self.home / "projects/notes/src/mcp-bridge.ts")]})
        self.assertEqual(proposed, original)

    def test_voice_bridge_is_updated(self):
        _, proposed = self.bridge("voice", {"command": "voicelayer-mcp", "args": []})
        self.assertEqual(json.loads(proposed)["mcpServers"]["voice"], {
            "command": str(self.home / "bun"), "args": [str(self.home / "voicelayer-mcp-bridge")]})

    def mapping(self, failure, boot_output=None):
        name = "apply-voicebar-f5-hidutil"
        read = section(name, "readonly F5_SRC_DEC", "merge_with_osascript()")
        write = section(name, 'case "${VOICELAYER_HIDUTIL_JS_RUNTIME', '\n/usr/bin/hidutil property --set')
        # Include the actual final call, but bind every absolute tool to a shell fake.
        source = (SCRIPTS / (name + ".sh")).read_text()
        final = next(line for line in source.splitlines() if line.startswith("/usr/bin/hidutil property --set"))
        body = (read + write + final).replace("/usr/bin/hidutil", "fake_hid").replace("/usr/bin/plutil", "fake_convert")
        self.assertNotIn("/usr/bin/hidutil", body)
        caps = [{"HIDKeyboardModifierMappingSrc": 0x700000039, "HIDKeyboardModifierMappingDst": 0x700000029}]
        (self.home / "keys").write_text(json.dumps(caps) if boot_output is None else boot_output)
        result = self.invoke(r"""
fault=$1
VOICELAYER_HIDUTIL_JS_RUNTIME=node
fake_hid() {
  case "$2" in
    --get)
      echo get >> trace
      [[ $fault != read ]] || return 5
      IFS= read -r -d '' line < keys || :
      printf '%s' "$line" ;;
    --set) printf '%s\n' "$3" > written ;;
    *) exit 90 ;;
  esac
}
fake_convert() {
  IFS= read -r -d '' input || :
  echo convert >> trace
  [[ $fault != convert && $fault != boot ]] || return 5
  echo "$input"
}
merge_with_node() { printf '{"UserKeyMapping":%s}' "$current_mapping_json"; }
""" + body, "boot" if boot_output is not None else failure)
        trace = (self.home / "trace").read_text().splitlines()
        self.assertIn("get", trace)
        self.assertEqual(trace, ["get"] if failure == "read" or boot_output is not None else ["get", "convert"])
        written = self.home / "written"
        if failure:
            self.assertFalse(written.exists(), "attempted --set after " + failure + " failure")
            self.assertEqual(result.returncode, 1)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(written.read_text())["UserKeyMapping"], caps if boot_output is None else [])

    def test_mapping_empty_boot_skips_converter(self):
        self.mapping("", "")

    def test_mapping_blank_boot_skips_converter(self):
        self.mapping("", " \t\n ")

    def test_mapping_null_boot_skips_converter(self):
        self.mapping("", " \t(null) \r\n")

    def test_mapping_read_failure(self):
        self.mapping("read")

    def test_mapping_conversion_failure(self):
        self.mapping("convert")

    def test_mapping_read_success_reaches_set(self):
        self.mapping("")

    def refresh(self, fail):
        name = "install-voicebar-autostart"
        functions = section(name, "str_replace_all() {", "# These files are VoiceBar")
        functions += section(name, "write_plist() {", "unload_launch_agent() {")
        loaded = section(name, 'if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then\n  plist_changed=0',
                         "# Fresh install:")
        dst = self.home / "old.plist"
        old = plistlib.dumps({"Label": "fixture", "ProgramArguments": ["old"]})
        dst.write_bytes(old)
        new = {"Label": "fixture", "ProgramArguments": ["new"]}
        (self.home / "template").write_bytes(plistlib.dumps(new))
        result = self.invoke(r"""
fault=$1
DOMAIN=fixture LABEL=fixture NO_START=0 RELOAD=0
PLIST_SRC=template PLIST_DST=old.plist LOG_DIR=logs LOG_DIR_PLACEHOLDER=__LOG__
launchctl() { [[ $1 == print ]]; }
plutil() { [[ $1 == -lint && -s $2 ]]; }
mktemp() { : > staged; echo staged; }
rm() { [[ $1 == -f && $2 == staged ]]; }
mv() {
  [[ $1 == -f && $2 == staged && $3 == old.plist ]] || return 90
  cat "$2" > "$3"
}
cat() {
  if [[ $1 == template ]]; then
    if [[ -f compared && $fault == fail ]]; then echo failed > faulted; return 5; fi
    echo compared > compared
  fi
  while IFS= read -r line; do printf '%s\n' "$line"; done < "$1"
}
""" + functions + loaded, "fail" if fail else "ok")
        if fail:
            self.assertTrue((self.home / "faulted").exists(), result.stderr)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(dst.read_bytes(), old)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(plistlib.loads(dst.read_bytes()), new)

    def test_failed_refresh_preserves_loaded_plist(self):
        self.refresh(True)

    def test_changed_template_refreshes_loaded_plist(self):
        self.refresh(False)

    def test_lint_failure_retains_only_complete_first_install(self):
        write = section("install-voicebar-autostart", "write_plist() {", "plist_is_current() {")
        for name, fault, initial, expected in [
            ("missing", "lint", None, "rendered"),
            ("existing", "lint", "original", "original"),
            ("partial", "render", None, None),
        ]:
            with self.subTest(name=name):
                dst = self.home / name
                if initial:
                    dst.write_text(initial)
                result = self.invoke(r"""
PLIST_DST=$1 fault=$2
mktemp() { : > staged; echo staged; }
rm() { [[ $1 == -f && $2 == staged ]]; }
rendered_plist() { printf rendered; [[ $fault != render ]]; }
plutil() { echo lint > "$PLIST_DST.lint"; return 7; }
mv() {
  [[ $1 == -n && $2 == staged && $3 == "$PLIST_DST" ]] || return 90
  printf '%s' "$(<staged)" > "$3"
}
""" + write + "write_plist\n", name, fault)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertEqual((self.home / (name + ".lint")).exists(), fault == "lint")
                self.assertEqual(dst.read_text() if dst.exists() else None, expected)

    def doctor(self, duplicate):
        name = "voicelayer-dedupe-voicebar"
        discovery = section(name, "declare -a AGENT_FILES=()", "# --- 4.")
        prune = section(name, "# 6b.", "# 6c.")
        label = "com.voicelayer.voicebar.plist"
        user = self.home / "Library/LaunchAgents" / label
        system = self.home / "system/Library/LaunchAgents" / label
        for path in ([user, system] if duplicate else [user]):
            path.parent.mkdir(parents=True)
            path.write_text("fixture")
        discovery = discovery.replace(" /Library/Launch", ' "$HOME/system"/Library/Launch')
        result = self.invoke(r"""
HOME_DIR=$HOME LABEL=com.voicelayer.voicebar CANONICAL_APP="$HOME/VoiceBar.app"
DEST_BACKUP="$HOME/backup" APPLY=1
grep() {
  shift 2
  for dir in "$@"; do
    if [[ -f "$dir/$LABEL.plist" ]]; then echo "$dir/$LABEL.plist"; fi
  done
}
sort() { while read -r line; do echo "$line"; done; }
log() { echo "$*"; }
basename() { echo "${1##*/}"; }
id() { echo 501; }
agent_target() { echo "$CANONICAL_APP/Contents/MacOS/VoiceBar"; }
is_voicebar_agent() { return 0; }
run() { if [[ $1 == mv ]]; then echo "$2" >> moved; fi; }
""" + discovery + prune)
        output = result.stdout + result.stderr
        self.assertIn(str(user), output)
        moved = self.home / "moved"
        actions = moved.read_text().splitlines() if moved.exists() else []
        self.assertNotIn(str(user), actions)
        if duplicate:
            self.assertIn(str(system), output)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(f"sudo rm {system}", output)
            self.assertRegex(output, r"(?i)(unresolved|cannot|failed|conflict).*?(duplicate|agent|plist)")
            self.assertEqual(actions, [])
        else:
            self.assertEqual(result.returncode, 0, output)
            self.assertEqual(actions, [])

    def test_doctor_duplicate_across_domains(self):
        self.doctor(True)

    def test_doctor_keeps_single_user_agent(self):
        self.doctor(False)

    def scan(self, status):
        binary = self.home / "fixture"
        binary.write_bytes(b"synthetic")
        body = (SCRIPTS / "check-voicebar-qa-free.sh").read_text()
        result = self.invoke(r"""
status=$1
shift
grep() {
  echo "$2" >> scanned
  if [[ $2 == UIE2EGate2245 ]]; then return "$status"; fi
  return 1
}
""" + body, str(status), str(binary))
        self.assertIn("UIE2EGate2245", (self.home / "scanned").read_text().splitlines())
        if status == 1:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("carries no QA probes", result.stdout)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("carries no QA probes", result.stdout + result.stderr)

    def test_scan_reports_read_error(self):
        self.scan(2)

    def test_scan_accepts_clean_binary(self):
        self.scan(1)

    def test_scan_rejects_marker(self):
        self.scan(0)
