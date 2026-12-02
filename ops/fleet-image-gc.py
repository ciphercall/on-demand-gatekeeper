#!/usr/bin/env python3
"""Report or remove old fleet image tags without touching active cold-start images."""

import argparse
import json
import os
import subprocess
import sys


def load_projects(directory):
    projects = []
    if not os.path.isdir(directory):
        return projects
    for name in sorted(os.listdir(directory)):
        if not name.endswith('.json'):
            continue
        try:
            with open(os.path.join(directory, name), 'r', encoding='utf-8') as handle:
                raw = json.load(handle)
        except Exception:
            continue
        if isinstance(raw, list):
            items = raw
        elif isinstance(raw, dict) and isinstance(raw.get('projects'), list):
            items = raw['projects']
        else:
            items = [raw]
        for project in items:
            if not isinstance(project, dict) or not project.get('enabled'):
                continue
            slug = project.get('slug')
            if not slug:
                continue
            prefix = (project.get('build') or {}).get('imagePrefix') or slug
            projects.append((slug, prefix))
    return projects


def load_state(path):
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
        return data.get('projects') or {}
    except Exception:
        return {}


def list_images():
    result = subprocess.run(
        ['docker', 'image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'],
        capture_output=True,
        text=True,
    )
    images = []
    for line in result.stdout.splitlines():
        image = line.strip()
        if not image or '<none>' in image:
            continue
        images.append(image)
    return images


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--registry', required=True)
    parser.add_argument('--state', required=True)
    parser.add_argument('--report', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()

    projects = load_projects(args.registry)
    state = load_state(args.state)
    keep = {}
    for slug, prefix in projects:
        record = state.get(slug) or {}
        tags = {record.get('currentImageTag'), record.get('previousImageTag'), 'latest'}
        keep[prefix] = {tag for tag in tags if tag}

    candidates = []
    for image in list_images():
        repo, _, tag = image.rpartition(':')
        if not repo:
            continue
        best = None
        for prefix in keep:
            if repo == prefix or repo.startswith(prefix + '/'):
                if best is None or len(prefix) > len(best):
                    best = prefix
        if best is None or tag in keep[best]:
            continue
        candidates.append(image)

    if args.report:
        for prefix in sorted(keep):
            print('KEEP {} {}'.format(prefix, ','.join(sorted(keep[prefix]))))
        for image in candidates:
            print('CANDIDATE {}'.format(image))
        return 0

    if args.dry_run or not args.apply:
        for image in candidates:
            print('CANDIDATE {}'.format(image))
        return 0

    for image in candidates:
        result = subprocess.run(['docker', 'rmi', image], capture_output=True, text=True)
        if result.returncode == 0:
            print('REMOVED {}'.format(image))
        else:
            detail = (result.stderr or result.stdout or '').strip()
            print('SKIP {}: {}'.format(image, detail))
    return 0


if __name__ == '__main__':
    sys.exit(main())
