"""Thin Python CLI shim delegating CLI statusLine lifecycle to manage.mjs."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / 'manage.mjs'
SUBCOMMAND_MAP = {
    'install': 'install-cli',
    'uninstall': 'uninstall-cli',
    'status': 'status-cli',
}


def _find_node_runtime():
    node = shutil.which('node')
    if node:
        return node, False
    if sys.platform == 'win32':
        local = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
        prog = os.environ.get('ProgramFiles') or r'C:\Program Files'
        candidates = [
            Path(local) / 'Programs' / 'Antigravity' / 'Antigravity.exe',
            Path(local) / 'Programs' / 'antigravity' / 'Antigravity.exe',
            Path(prog) / 'Antigravity' / 'Antigravity.exe',
        ]
    elif sys.platform == 'darwin':
        candidates = [
            Path('/Applications/Antigravity.app/Contents/MacOS/Antigravity'),
            Path.home() / 'Applications' / 'Antigravity.app' / 'Contents' / 'MacOS' / 'Antigravity',
        ]
    else:
        candidates = [
            Path('/usr/lib/antigravity/antigravity'),
            Path('/usr/share/antigravity/antigravity'),
            Path('/opt/Antigravity/antigravity'),
            Path('/opt/antigravity/antigravity'),
            Path.home() / '.local' / 'share' / 'antigravity' / 'antigravity',
        ]
    for path in candidates:
        if path.is_file():
            return str(path), True
    return None, False


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if args and args[0] in SUBCOMMAND_MAP:
        args = [SUBCOMMAND_MAP[args[0]], *args[1:]]
    if not TARGET.is_file():
        print(f'Antigrative Dashboard: missing runtime script: {TARGET}', file=sys.stderr)
        return 1
    runtime, is_electron = _find_node_runtime()
    if not runtime:
        print('Antigrative Dashboard: Node.js 20+ (or Antigravity desktop runtime) is required.', file=sys.stderr)
        return 1
    env = dict(os.environ)
    if is_electron:
        env['ELECTRON_RUN_AS_NODE'] = '1'
    return subprocess.run([runtime, str(TARGET), *args], env=env).returncode


if __name__ == '__main__':
    raise SystemExit(main())
