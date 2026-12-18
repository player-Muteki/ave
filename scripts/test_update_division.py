"""Regression coverage for DIVISION's source attribution and reference exclusions."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

SCRIPT = Path(__file__).with_name('update_division.py')


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()


def initialize(repo, author):
    repo.mkdir(exist_ok=True)
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.name', author)
    git(repo, 'config', 'user.email', 'fixture@example.invalid')


class DivisionTest(unittest.TestCase):
    def test_local_author_gets_only_their_own_source_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            initialize(root, 'upstream')
            src = root / 'services/daemon/src'
            src.mkdir(parents=True)
            (src / 'editor.ts').write_text('original();\nbefore();\n')
            git(root, 'add', 'services')
            git(root, 'commit', '-qm', 'base')
            git(root, 'config', 'user.name', 'luochuhao')
            (src / 'editor.ts').write_text('original();\nafter();\n')
            (src / 'pi').mkdir()
            (src / 'pi/tools.ts').write_text('// comment\nadded();\n')
            for name in ('pi', 'paseo', 'filmcraft', 'references', 'third_party/pi', 'vendor', 'research/sources',
                         'downstream/paseo', 'services/daemon/dist'):
                directory = root / name
                directory.mkdir(parents=True)
                (directory / 'ignored.ts').write_text('excluded();\n')
            git(root, 'add', '.')
            git(root, 'commit', '-qm', 'feat: editor')
            output = root / 'division.svg'
            command = [sys.executable, str(SCRIPT), '--repo', str(root), '--output', str(output)]
            subprocess.run(command, check=True)
            subprocess.run([*command, '--check'], check=True)
            labels = [e.text for e in ET.parse(output).getroot().iter('{http://www.w3.org/2000/svg}text')]
            member = labels[labels.index('L'):labels.index('J')]
            self.assertIn('提交 1', member)
            self.assertIn('有效代码 2 行', member)


if __name__ == '__main__':
    unittest.main()
