"""Run with python3 -B tests/voice_vlab_toolchain_test.py."""
import hashlib
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts/candidate'))
from vlab_toolchain import package_data


class TestToolchain(unittest.TestCase):
    def test_data_packages(self):
        with TemporaryDirectory() as tmp:
            host = Path(tmp).resolve()
            info = host / 'var/lib/dpkg/info'
            info.mkdir(parents=True)
            (host / 'usr/bin').mkdir(parents=True)
            folders = {}
            for name in ('render', 'editor', 'unknown', 'extra', 'private', 'writable', 'changed', 'alias', 'script', 'link', 'outside'):
                folder = folders[name] = host / 'usr/share' / name
                folder.mkdir(parents=True)
                folder.chmod(0o755)
                file = folder / 'defaults'
                file.write_text('templates')
                file.chmod(0o644)
                binary = host / 'usr/bin' / name
                if name == 'outside':
                    binary.symlink_to(sys.executable)
                elif name != 'unknown':
                    binary.touch(mode=0o755)
                    binary.chmod(0o755)
                digest = hashlib.md5(file.read_bytes(), usedforsecurity=False).hexdigest()
                manifest = info / (name + ('-data' if name == 'editor' else '') + '.md5sums')
                manifest.write_text(f'{digest}  usr/share/{name}/defaults\n')
            (folders['extra'] / 'private.conf').write_text('not installed')
            (folders['private'] / 'defaults').chmod(0o600)
            folders['writable'].chmod(0o777)
            (folders['changed'] / 'defaults').write_text('changed')
            (folders['alias'] / 'symlink').symlink_to(folders['render'] / 'defaults')
            (folders['script'] / 'defaults').chmod(0o755)
            (host / 'second').hardlink_to(folders['link'] / 'defaults')
            self.assertEqual([p.name for p in package_data(host)], ['editor', 'render'])


if __name__ == '__main__':
    unittest.main()
