"""Read-only runtime data for binaries in an isolated VLab project."""
import hashlib
import os
from pathlib import Path
import re
import stat


def package_data(host=Path('/')):
    """Only complete public data trees owned by the system package of an installed program."""
    info = host / 'var/lib/dpkg/info'
    if not info.is_dir():
        return
    owner = host.stat().st_uid

    def valid(path, files):
        attrs = path.lstat()
        mode = attrs.st_mode
        if attrs.st_uid != owner or mode & 0o022 or not mode & 0o004:
            return False
        if stat.S_ISDIR(mode):
            return True
        if not stat.S_ISREG(mode) or mode & 0o111 or attrs.st_nlink != 1:
            return False
        expected = files.get(str(path.relative_to(host)))
        if not expected:
            return False
        # dpkg uses these local checksums to identify changed package files.
        with path.open('rb') as data:
            return hashlib.file_digest(data, lambda: hashlib.md5(usedforsecurity=False)).hexdigest() == expected

    for folder in sorted((host / 'usr/share').iterdir()):
        name = folder.name
        binary = host / 'usr/bin' / name
        if not re.fullmatch(r'[a-z0-9][a-z0-9.+-]*', name) or not folder.is_dir() or folder.is_symlink():
            continue
        if not binary.is_file() or not os.access(binary, os.X_OK) or not binary.resolve().is_relative_to(host / 'usr/bin'):
            continue
        try:
            files = {}
            for package in (name, name + '-data'):
                manifest = info / (package + '.md5sums')
                if manifest.is_file() and not manifest.is_symlink():
                    files.update((row[34:], row[:32]) for row in manifest.read_text().splitlines() if row[32:34] == '  ')
            if any(p.startswith('usr/share/' + name + '/') for p in files) and valid(folder, files) and all(valid(p, files) for p in folder.rglob('*')):
                yield folder
        except (OSError, UnicodeError):
            continue
