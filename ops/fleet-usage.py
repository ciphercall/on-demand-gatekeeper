#!/usr/bin/env python3
"""Write per-project image, volume, backup, and access-log usage for the dashboard."""

import argparse
import json
import os
import subprocess
import time


def run(cmd):
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            return ''
        return result.stdout
    except Exception:
        return ''


def du_bytes(path):
    if not path or not os.path.exists(path):
        return 0
    output = run(['du', '-sb', path]).strip()
    if not output:
        return 0
    try:
        return int(output.split()[0])
    except (IndexError, ValueError):
        return 0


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
            compose_name = (project.get('compose') or {}).get('projectName') or slug
            projects.append((slug, prefix, compose_name))
    return projects


def image_map():
    output = run(['docker', 'image', 'ls', '--format', '{{.ID}}|{{.Repository}}:{{.Tag}}'])
    mapping = {}
    for line in output.splitlines():
        if '|' not in line:
            continue
        image_id, image = line.split('|', 1)
        if not image_id or '<none>' in image:
            continue
        mapping.setdefault(image_id, []).append(image)
    return mapping


def image_size(image_id):
    output = run(['docker', 'image', 'inspect', '--format', '{{.Size}}', image_id]).strip()
    try:
        return int(output)
    except ValueError:
        return 0


def volume_usage(compose_name):
    output = run([
        'docker', 'volume', 'ls',
        '--filter', 'label=com.docker.compose.project={}'.format(compose_name),
        '--format', '{{.Name}}',
    ])
    total = 0
    volumes = []
    for name in output.splitlines():
        name = name.strip()
        if not name:
            continue
        mountpoint = run(['docker', 'volume', 'inspect', '--format', '{{.Mountpoint}}', name]).strip()
        size = du_bytes(mountpoint) if mountpoint else 0
        total += size
        volumes.append({'name': name, 'bytes': size})
    return total, volumes


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--registry', required=True)
    parser.add_argument('--state', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()

    projects = load_projects(args.registry)
    images = image_map()
    sizes = {image_id: image_size(image_id) for image_id in images}

    rows = []
    totals = {'imagesBytes': 0, 'volumesBytes': 0, 'backupsBytes': 0, 'logsBytes': 0, 'totalBytes': 0}
    for slug, prefix, compose_name in projects:
        image_ids = set()
        for image_id, names in images.items():
            for image in names:
                repo = image.rpartition(':')[0]
                if repo == prefix or repo.startswith(prefix + '/'):
                    image_ids.add(image_id)
                    break
        images_bytes = sum(sizes.get(image_id, 0) for image_id in image_ids)
        volumes_bytes, volumes = volume_usage(compose_name)
        backups_bytes = du_bytes('/opt/fleet/backups/{}'.format(slug))
        logs_bytes = du_bytes('/opt/fleet/logs/access/{}.log'.format(slug))
        total = images_bytes + volumes_bytes + backups_bytes + logs_bytes
        rows.append({
            'slug': slug,
            'imagesBytes': images_bytes,
            'volumesBytes': volumes_bytes,
            'backupsBytes': backups_bytes,
            'logsBytes': logs_bytes,
            'totalBytes': total,
            'volumes': volumes,
        })
        for key in totals:
            if key == 'totalBytes':
                totals[key] += total
            elif key == 'imagesBytes':
                totals[key] += images_bytes
            elif key == 'volumesBytes':
                totals[key] += volumes_bytes
            elif key == 'backupsBytes':
                totals[key] += backups_bytes
            elif key == 'logsBytes':
                totals[key] += logs_bytes

    data = {
        'available': True,
        'generatedAt': int(time.time() * 1000),
        'projects': rows,
        'totals': totals,
    }
    os.makedirs(os.path.dirname(args.output), exist_ok=True)
    with open(args.output, 'w', encoding='utf-8') as handle:
        json.dump(data, handle, indent=2)
    print('wrote {} ({} projects, {} bytes)'.format(args.output, len(rows), totals['totalBytes']))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
