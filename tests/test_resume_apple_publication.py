import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from resume_apple_publication import validate_resume


COMMIT = '6f4e935079ee356adad000a00d17bb9991d36ea4'


class GitHub:
    def __init__(self, branch='main', collection='success', push='success'):
        self.branch = branch
        self.collection = collection
        self.push = push

    def get(self, path, raw=False):
        if path.endswith('/logs'):
            assert raw
            return b'2026-12-10T12:01:40.4380708Z    312165a..6f4e935  HEAD -> data\n'
        if '/jobs?' in path:
            return {'jobs': [
                {'name': 'collect', 'conclusion': self.collection},
                {'id': 3, 'name': 'publish / publish', 'steps': [
                    {'name': 'Push one complete release to data', 'conclusion': self.push},
                    {'name': 'Import only changed records into the authoritative MySQL catalogue', 'conclusion': 'failure'},
                ]},
            ]}
        return dict(path='.github/workflows/refresh-apple.yml', head_branch=self.branch,
                    event='workflow_dispatch', conclusion='failure')


def test_recovery_requires_exact_published_commit():
    validate_resume(GitHub(), '42', COMMIT)
    with pytest.raises(ValueError, match='Current data HEAD'):
        validate_resume(GitHub(), '42', '0' * 40)


@pytest.mark.parametrize('api', [GitHub(branch='staging'), GitHub(collection='failure'), GitHub(push='failure')])
def test_recovery_requires_authenticated_collection_and_successful_data_push(api):
    with pytest.raises(ValueError):
        validate_resume(api, '42', COMMIT)
