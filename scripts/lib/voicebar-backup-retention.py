"""Best-effort retention for the two layouts written by dedupe. No extraction."""
import hashlib
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import zipfile
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path

IDENTITY = Path(__file__).resolve().with_name("voicebar-bundle-identity.sh")
STAMP = "%Y%m%d-%H%M%S"


def digest(stream):
    sha = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(block)
    return sha.digest()


def manifest(app, compare):
    # Reject links even in Contents (in particular a borrowed Info.plist).
    entries = {}

    def visit(path):
        mode = path.lstat().st_mode
        key = str(path.relative_to(app))
        if stat.S_ISDIR(mode):
            entries[key] = (mode, None)
            for child in path.iterdir():
                visit(child)
        elif stat.S_ISREG(mode):
            if compare:
                with path.open("rb") as stream:
                    entries[key] = (mode, digest(stream))
        else:
            raise ValueError("unsupported bundle entry")

    visit(app)
    return entries


def zip_manifest(stream):
    entries = {}
    with zipfile.ZipFile(stream) as archive:
        names = {name.rstrip("/") for name in archive.namelist()}
        for item in archive.infolist():
            if item.filename.startswith("__MACOSX/"):
                continue
            if not item.filename.startswith("VoiceBar.app/") or item.create_system != 3:
                return None
            key = item.filename[len("VoiceBar.app/"):].rstrip("/") or "."
            # ditto --keepParent can store AppleDouble metadata beside its
            # paired entry. It is consumed on extraction, not an extra file.
            path = Path(item.filename)
            if path.name.startswith("._") and str(path.parent / path.name[2:]) in names:
                with archive.open(item) as data:
                    if data.read(8) == bytes.fromhex("0005160700020000"):
                        continue
            if key in entries:
                return None
            mode = item.external_attr >> 16
            if item.is_dir() and stat.S_ISDIR(mode):
                entries[key] = (mode, None)
            elif stat.S_ISREG(mode):
                with archive.open(item) as data:
                    entries[key] = (mode, digest(data))
            else:
                return None
    return entries


@lru_cache(maxsize=1)
def published():
    brew = sys.argv[2]
    if not brew:
        return None

    def location(flag):
        out = subprocess.check_output([brew, flag], timeout=2, text=True,
                                      env=dict(os.environ, HOMEBREW_NO_AUTO_UPDATE="1",
                                               HOMEBREW_NO_ANALYTICS="1"))
        path = Path(out.strip())
        if not path.is_absolute():
            raise ValueError("invalid Homebrew path")
        return path

    try:
        cask = location("--repository") / "Library/Taps/etanhey/homebrew-layers/Casks/voicebar.rb"
        hashes = re.findall(r'^\s*sha256\s+"([0-9a-f]{64})"\s*$', cask.read_text(), re.M)
        if len(hashes) != 1:
            return None
        downloads = location("--cache") / "downloads"
        for path in downloads.glob("*--VoiceBar.zip"):
            if stat.S_ISREG(path.lstat().st_mode):
                with path.open("rb") as stream:
                    if digest(stream).hex() == hashes[0]:
                        return zip_manifest(stream)
    except FileNotFoundError:
        pass
    except (OSError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        print(f"Warning: cannot verify cached VoiceBar release: {error}", file=sys.stderr)
    return None


def real_dir(path):
    return not path.is_symlink() and path.is_dir()


def eligible(app, expired):
    if not real_dir(app) or not real_dir(app / "Contents"):
        return False
    info = app / "Contents/Info.plist"
    if info.is_symlink() or not info.is_file():
        return False
    result = subprocess.run(["/bin/bash", "-c", 'source "$1" && voicebar_bundle_identity "$2"',
                             "identity", IDENTITY, app], timeout=2)
    if result.returncode == 1:
        return False
    result.check_returncode()
    release = None if expired else published()
    if not expired and not release:
        return False
    try:
        contents = manifest(app, compare=not expired)
    except ValueError:
        return False
    return expired or contents == release


def prune():
    apply = sys.argv[1] == "1"
    if not apply:
        # Planned moves have no timestamp directory yet. These arguments
        # are read only and never enter the removal loop.
        for source in sys.argv[3:]:
            if source and eligible(Path(source), expired=False):
                print(f"Would remove {source} after backup (published release match)")
    root = Path(os.environ["HOME"]) / ".voicelayer/voicebar-dedupe-backup"
    if not root.is_absolute() or root.resolve() != root or not real_dir(root):
        return
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("safe directory removal unavailable")
    now = datetime.now()
    restore = os.environ.get("VOICELAYER_GATE_RESTORE_APP")
    for folder in sorted(root.iterdir()):
        if not re.fullmatch(r"[0-9]{8}-[0-9]{6}", folder.name) or not real_dir(folder):
            continue
        try:
            moved = datetime.strptime(folder.name, STAMP)
        except ValueError:
            continue
        if moved > now:
            continue
        expired = now - moved >= timedelta(days=7)
        removed = False
        for group in ("Applications", "bundles"):
            parent = folder / group
            if not real_dir(parent):
                continue
            for app in parent.iterdir():
                if group == "Applications":
                    if app.name != "VoiceBar.app.was-" + folder.name:
                        continue
                elif not re.fullmatch(r"_.+_VoiceBar\.app", app.name):
                    continue
                if not real_dir(app) or (restore and app.samefile(restore)):
                    continue
                before = app.lstat()
                if not eligible(app, expired):
                    continue
                reason = "at least 7 days old" if expired else "published release match"
                print(f"{'Removing' if apply else 'Would remove'} {app} ({reason})", flush=True)
                if apply:
                    # Pin the parent across removal. Never recurse on a timestamp or group.
                    if app.resolve(strict=True) != app:
                        raise RuntimeError("backup path changed")
                    os.chdir(parent)
                    if Path.cwd() != parent or not os.path.samestat(before, Path(app.name).lstat()):
                        raise RuntimeError("backup parent changed")
                    shutil.rmtree(app.name)
                    removed = True
                    os.chdir(root)
                    if not any(parent.iterdir()):
                        parent.rmdir()
        if removed and not any(folder.iterdir()):
            folder.rmdir()


if __name__ == "__main__":
    signal.alarm(10)
    try:
        prune()
    except Exception as error:
        sys.exit(f"Warning: VoiceBar backup cleanup failed: {error}")
