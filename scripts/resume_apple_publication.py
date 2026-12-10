"""Verify that data HEAD is the exact Apple release whose MySQL import failed."""

import argparse
import os
import re

from generate_sources_status import GitHub


def validate_resume(api, run_id, commit):
    if not re.fullmatch(r'[0-9]+', run_id) or not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('Invalid Apple run ID or data commit')
    run = api.get(f'actions/runs/{run_id}')
    if (run.get('path', '').split('@')[0] != '.github/workflows/refresh-apple.yml'
            or run.get('head_branch') != 'main'
            or run.get('event') not in ('schedule', 'workflow_dispatch')
            or run.get('conclusion') != 'failure'):
        raise ValueError('Recovery requires a failed main-branch Apple release')

    jobs = api.get(f'actions/runs/{run_id}/jobs?filter=latest&per_page=100')['jobs']
    if not any(job['name'] == 'collect' and job['conclusion'] == 'success' for job in jobs):
        raise ValueError('The original Apple collection did not succeed')
    for job in jobs:
        steps = {step['name']: step['conclusion'] for step in job.get('steps', [])}
        if (job['name'] == 'publish / publish'
                and steps.get('Push one complete release to data') == 'success'
                and steps.get('Import only changed records into the authoritative MySQL catalogue') == 'failure'):
            log = api.get(f"actions/jobs/{job['id']}/logs", raw=True).decode('utf-8', errors='replace')
            pushed = re.findall(r'\b[0-9a-f]{7,40}\.\.([0-9a-f]{7,40})\s+HEAD -> data\s*$', log, re.MULTILINE)
            if len(pushed) == 1 and commit.startswith(pushed[0]):
                return
    raise ValueError('Current data HEAD is not the verified interrupted Apple publication')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run_id')
    parser.add_argument('data_commit')
    args = parser.parse_args()
    validate_resume(GitHub(os.environ['GITHUB_REPOSITORY'], os.environ['GITHUB_TOKEN']), args.run_id, args.data_commit)
    print(f'Verified Apple publication {args.data_commit} from workflow run {args.run_id}')
