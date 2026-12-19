"""Synthetic objects and FastAPI's in-process client only. Never publish to a live server."""
import dataclasses
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

from fastapi.testclient import TestClient

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"server"/"update-server"))
import app
import release
import update_config


def fixture(folder, version, build):
    def item(name, content):
        (folder/name).write_bytes(content)
        return dict(fileName=name, size=len(content), sha256=hashlib.sha256(content).hexdigest())
    record = dict(version=version, channel='internet', platform='win10', schemaVersion=2,
                  id=hashlib.sha256(version.encode()).hexdigest(), components={})
    record['setup'] = dict(item(f'Delepi-Setup-{version}.exe', b'full installer'), signature='test-only')
    record['update'] = dict(item(f'Delepi-Update-{version}.exe', b'delta'), signature='test-only', sources=[build])
    for name in ('python','git'):
        key = hashlib.sha256(name.encode()).hexdigest()
        record['components'][name] = dict(item(f'{name}-{key}.zip', name.encode()), id=key)
    manifest=folder/'release.json'
    manifest.write_text(json.dumps(record),encoding='utf8')
    return manifest


def run(folder):
    key = 'x'*32
    settings = dataclasses.replace(app.SETTINGS, access_keys=(key,), package_dir=folder, platform_package_dirs={})
    with patch.object(app,'SETTINGS',settings), patch.object(update_config,'get_settings',return_value=settings), TestClient(app.app) as client:
        manifest = fixture(folder,'1.0.2','a'*64)
        prepared=release.prepare(settings,manifest)
        assert release.current(settings) is None
        release.activate(settings,'1.0.2')
        query = '/check?platform=win10&version=1.0.1'
        assert client.get(query).status_code==404
        client.headers.update({'X-Delepi-Update-Key':key})
        assert set(client.get(query).json()['package'])=={'fileName','size','sha256'}
        download='/download?platform=win10&version=1.0.2'
        assert client.get(download).content==b'full installer'
        assert client.get(query+'&buildId='+'b'*64).json()['package']['fileName'].startswith('Delepi-Setup-')
        patch_info=client.get(query+'&buildId='+'a'*64).json()['package']
        assert patch_info['signature']=='test-only'
        assert client.get(download+'&artifactId='+patch_info['sha256']).content==b'delta'
        for name, info in prepared['components'].items():
            assert client.get(download+'&artifactId='+info['sha256']).content==name.encode()
        for bad in ['../bad', '0'*64]:
            assert client.get(download+'&artifactId='+bad).content==b''
        manifest = fixture(folder,'1.0.3',prepared['id'])
        version = release.prepare(settings,manifest)
        assert release.current(settings)['version']=='1.0.2'
        release.activate(settings,'1.0.3')
        assert client.get(download).content==b''
        release.activate(settings,'1.0.2','1.0.3')
        assert release.current(settings)['version']=='1.0.2'
        record = json.loads(fixture(folder,'1.0.4',version['id']).read_text())
        record['setup']['sha256']='1'*64
        manifest.write_text(json.dumps(record))
        try:
            release.prepare(settings,manifest)
        except ValueError:
            pass
        else:
            raise AssertionError("corrupt upload was accepted")
        assert release.current(settings)['version']=='1.0.2'
    print('PASS legacy, exact source, components, invalid object, prepare, activate, withdraw, corrupt upload')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
        run(Path(tmp))
