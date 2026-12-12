"""CLI smoke tests verifying the 6 thin Python shims delegate cleanly to Node .mjs targets."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def _run_py(rel_script, *args, env=None):
    merged_env = {**os.environ, 'PYTHONDONTWRITEBYTECODE': '1', **(env or {})}
    return subprocess.run(
        [sys.executable, '-B', str(ROOT / rel_script), *args],
        cwd=ROOT,
        env=merged_env,
        capture_output=True,
        text=True,
    )


def _isolated_env(home: Path) -> dict[str, str]:
    return {
        'HOME': str(home),
        'USERPROFILE': str(home),
        'APPDATA': str(home / 'AppData' / 'Roaming'),
        'LOCALAPPDATA': str(home / 'AppData' / 'Local'),
        'XDG_CONFIG_HOME': str(home / '.config'),
        'XDG_DATA_HOME': str(home / '.local' / 'share'),
    }


class PythonShimTests(unittest.TestCase):
    def test_manage_py_delegates_dual_instance_lifecycle_and_forwards_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = _isolated_env(home)
            (home / '.antigravity-vertex' / 'home' / '.gemini' / 'config' / 'plugins').mkdir(parents=True)

            res = _run_py('manage.py', 'install', '--panel-only', '--home', str(home), env=env)
            self.assertEqual(res.returncode, 0, res.stderr or res.stdout)
            self.assertTrue((home / '.gemini' / 'config' / 'plugins' / 'antigravity-pulse' / 'plugin.json').is_file())
            self.assertTrue(
                (home / '.antigravity-vertex' / 'home' / '.gemini' / 'config' / 'plugins' / 'antigravity-pulse' / 'plugin.json').is_file()
            )

            st = _run_py('manage.py', 'status', '--home', str(home), env=env)
            self.assertEqual(st.returncode, 0, st.stderr)
            payload = json.loads(st.stdout)
            self.assertTrue(payload['installed'])
            self.assertTrue(payload['enabled'])
            self.assertTrue(payload['vertex']['installed'])

            dis = _run_py('manage.py', 'disable', '--home', str(home), env=env)
            self.assertEqual(dis.returncode, 0, dis.stderr)
            self.assertFalse(json.loads(_run_py('manage.py', 'status', '--home', str(home), env=env).stdout)['enabled'])

            un = _run_py('manage.py', 'uninstall', '--home', str(home), env=env)
            self.assertEqual(un.returncode, 0, un.stderr)
            self.assertFalse((home / '.gemini' / 'config' / 'plugins' / 'antigravity-pulse').exists())

            bad = _run_py('manage.py', '--unknown-shim-flag', env=env)
            self.assertNotEqual(bad.returncode, 0)

    def test_cli_lifecycle_py_maps_short_and_long_subcommands(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = _isolated_env(home)
            res = _run_py('cli/lifecycle.py', 'status', '--home', str(home), env=env)
            self.assertEqual(res.returncode, 0, res.stderr or res.stdout)
            payload = json.loads(res.stdout)
            self.assertEqual(payload['installed'], False)
            self.assertEqual(payload['configured'], False)

    def test_ide_package_py_and_ide_manage_py_delegate_to_mjs(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_vsix = Path(tmp) / 'shim-test.vsix'
            pkg = _run_py('ide/package.py', '--output', str(out_vsix))
            self.assertEqual(pkg.returncode, 0, pkg.stderr or pkg.stdout)
            self.assertTrue(out_vsix.is_file())
            self.assertTrue(out_vsix.with_suffix('.vsix.sha256').is_file())
            with zipfile.ZipFile(out_vsix) as zf:
                names = set(zf.namelist())
                self.assertIn('extension/ide/manage.mjs', names)
                self.assertIn('extension/ide/manage.py', names)
                self.assertIn('extension/compat/native-bridge.mjs', names)
                self.assertIn('extension/compat/atomic-fs.mjs', names)

            missing_exe = _run_py('ide/manage.py', 'install')
            self.assertNotEqual(missing_exe.returncode, 0)
            self.assertIn('--exe', (missing_exe.stderr or '') + (missing_exe.stdout or ''))

    def test_publish_release_py_and_export_opensource_py_delegate_to_mjs(self):
        pub = _run_py('tools/publish-release.py', '--tag', 'v0.0.0-mismatch', '--check-only')
        self.assertNotEqual(pub.returncode, 0)
        self.assertIn('does not match manifest version', (pub.stderr or '') + (pub.stdout or ''))

        exporter = ROOT / 'tools' / 'export-opensource.py'
        if exporter.is_file():
            chk = _run_py('tools/export-opensource.py', '--check')
            self.assertEqual(chk.returncode, 0, chk.stderr or chk.stdout)
            self.assertIn('Privacy check passed', chk.stdout)

    def test_manage_py_falls_back_to_host_electron_when_node_missing(self):
        spec = importlib.util.spec_from_file_location('manage_shim', ROOT / 'manage.py')
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with tempfile.TemporaryDirectory() as tmp:
            fake_local = Path(tmp) / 'Local'
            fake_exe = fake_local / 'Programs' / 'Antigravity' / 'Antigravity.exe'
            fake_exe.parent.mkdir(parents=True)
            fake_exe.write_bytes(b'stub')
            with patch.object(mod.shutil, 'which', return_value=None), \
                 patch.object(mod.sys, 'platform', 'win32'), \
                 patch.dict(mod.os.environ, {'LOCALAPPDATA': str(fake_local)}, clear=False):
                runtime, is_electron = mod._find_node_runtime()
                self.assertEqual(Path(runtime), fake_exe)
                self.assertTrue(is_electron)


if __name__ == '__main__':
    unittest.main()
