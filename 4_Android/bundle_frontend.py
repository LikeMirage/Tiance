"""Copy the public, immutable workspace assets from a verified desktop build."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys


def bundle(dist, destination):
    html = (dist / 'index.html').read_bytes()
    manifest = (dist / 'frontend-manifest.json').read_bytes()
    checksum = hashlib.sha256(manifest).hexdigest()
    if html.count(f'<meta name="tiance-assets" content="{checksum}">'.encode()) != 1:
        raise ValueError('Entry page and frontend manifest do not match')
    files = json.loads(manifest)
    build = hashlib.sha256(html).hexdigest()
    destination.mkdir(parents=True, exist_ok=True)
    for name, digest in files.items():
        if not re.fullmatch(r'[a-zA-Z0-9_@.+/-]+', name) or any(
                part in ('', '.', '..') for part in name.split('/')):
            raise ValueError('Invalid public asset name')
        source = dist / name
        if not source.resolve().is_relative_to(dist.resolve()) or hashlib.sha256(source.read_bytes()).hexdigest() != digest:
            raise ValueError(f'Invalid public asset: {name}')
        target = destination / 'workspace' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    for item in (destination / 'workspace').rglob('*'):
        if item.is_file() and item.relative_to(destination / 'workspace').as_posix() not in files:
            item.unlink()
    (destination / 'workspace-build.txt').write_text(build, encoding='ascii')
    print(f'Bundled {len(files)} public assets for {build[:12]}')


if __name__ == '__main__':
    bundle(Path(sys.argv[1]), Path(sys.argv[2]))
