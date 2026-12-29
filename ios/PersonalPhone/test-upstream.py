"""Exercise local and fetched update checks without touching a real checkout or calling the network."""
from pathlib import Path
import importlib.util
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('upstream', Path(__file__).with_name('check-upstream.py'))
upstream = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upstream)


class VersionChecks(unittest.TestCase):
    def test_numeric_order_and_aliases(self):
        versions = ['app-0.5.10', 'app-0.5.9', 'app-0.5.10-alpha.4', 'app-0.5.10-beta.1',
                    'app-0.5.10-prealpha.88', 'app-latest', 'app-0.5.11-latest', 'desktop-1.0.8']
        self.assertEqual(upstream.find_latest(versions), {'stable': 'app-0.5.10', 'preview': 'app-0.5.10-beta.1'})
        self.assertEqual(upstream.find_latest(versions + ['app-0.6.0-prealpha.1'])['preview'], 'app-0.6.0-prealpha.1')
        with self.assertRaises(ValueError):
            upstream.find_latest(['app-latest', 'app-0.5.10'])

    def test_release_update_does_not_move_checkout_or_overwrite_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            origin, repo = base / 'origin', base / 'consumer'
            origin.mkdir()

            def git(root, *args):
                return subprocess.check_output(['git', '-c', 'user.name=fixture', '-c', 'user.email=test@example.com',
                                                '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
                                                '-C', str(root), *args], stderr=subprocess.PIPE, text=True).strip()

            def publish(tag):
                (origin / 'BRAND.md').write_text(tag)
                git(origin, 'add', 'BRAND.md')
                git(origin, 'commit', '-qm', 'release test')
                git(origin, 'tag', tag)
                return {'tag': tag, 'commit': git(origin, 'rev-parse', 'HEAD')}

            git(origin, 'init', '-q')
            pins = {'stable': publish('app-1.0.0'), 'preview': publish('app-1.0.1-alpha.1')}
            git(base, 'clone', '-q', str(origin), str(repo))
            (repo / 'BRAND.md').write_text('personal changes')
            git(origin, 'tag', 'app-preview-latest')
            # Match project.rb's recursive source glob, including future subfolders.
            embedded = [
                'native/ios-app/Poki/Voice/VoiceLink.swift',
                'native/ios-app/Poki/FutureService/Launch.m',
                'native/ios-gym/check/GymScorecard.swift',
            ]
            for relative in embedded + ['docs/unrelated.md']:
                path = origin / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('fixture')
                git(origin, 'add', relative)
            newest = publish('app-1.0.1-beta.2')
            self.assertFalse(upstream.check(repo, pins)['preview']['update'])
            result = upstream.check(repo, pins, refresh=True)
            self.assertFalse(result['stable']['update'])
            self.assertEqual(result['preview']['changed'], sorted(['BRAND.md', *embedded]))
            expected = git(origin, 'diff', '--shortstat', pins['preview']['commit'], newest['commit'],
                           '--', 'BRAND.md', *embedded)
            self.assertEqual(result['preview']['summary'], expected)
            self.assertEqual(result['preview']['target'], newest['commit'])
            self.assertEqual((repo / 'BRAND.md').read_text(), 'personal changes')
            self.assertEqual(git(repo, 'rev-parse', 'HEAD'), pins['preview']['commit'])
            self.assertNotIn('app-preview-latest', git(repo, 'tag').splitlines())
            git(origin, 'tag', '-f', pins['stable']['tag'], 'HEAD')
            with self.assertRaises((subprocess.CalledProcessError, ValueError)):
                upstream.check(repo, pins, refresh=True)
            self.assertEqual(git(repo, 'rev-parse', pins['stable']['tag']), pins['stable']['commit'])
            self.assertEqual((repo / 'BRAND.md').read_text(), 'personal changes')
            git(origin, 'tag', '-d', pins['stable']['tag'])
            with self.assertRaises(ValueError):
                upstream.check(repo, pins, refresh=True)
            wrong = dict(pins, preview={**pins['preview'], 'commit': '0' * 40})
            with self.assertRaises(ValueError):
                upstream.check(repo, wrong)
            bad_channel = dict(pins, stable=pins['preview'])
            with self.assertRaises(ValueError):
                upstream.check(repo, bad_channel)


if __name__ == '__main__':
    unittest.main()
