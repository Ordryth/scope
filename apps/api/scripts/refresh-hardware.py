"""Refresh the release hardware index: python -m pip install requests beautifulsoup4"""
import json
import re
from pathlib import Path

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parents[1]
AWS = 'https://docs.aws.amazon.com/ec2/latest/instancetypes/'
SOURCES = {
    'aws': AWS + 'ac.html',
    'gcp': 'https://docs.cloud.google.com/compute/docs/gpus',
    'azure': 'https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/overview',
    'coreweave': 'https://docs.coreweave.com/platform/instances/gpu-instances',
    'lambda': 'https://lambda.com/pricing',
}


def page(url):
    response = requests.get(url, timeout=30)
    response.raise_for_status()
    return BeautifulSoup(response.content, 'html.parser')


def text(node):
    return ' '.join(node.stripped_strings)


def slug(model):
    return re.sub('[^a-z0-9]+', '-', model.lower()).strip('-')


def aws():
    for url in (SOURCES['aws'], AWS + 'pg.html'):
        for row in page(url).select('table tr'):
            cells = [text(cell) for cell in row.select('td')]
            if len(cells) != 8 or '.' not in cells[0]:
                continue
            match = re.fullmatch(r'([\d.]+) x (NVIDIA|AMD) (.+?) GPU', cells[6])
            if not match:
                continue
            count, vendor, model = match.groups()
            series = cells[0].split('.')[0]
            memory = re.search(r'\(.*?x ([\d.,]+) (?:GiB|GB)\)', cells[7])
            vram = float(memory[1].replace(',', '')) if memory else None
            if float(count) < 1:
                series += ' (fractional)'
            if url.endswith('pg.html'):
                series += ' (previous generation)'
            if vendor == 'AMD':
                model = 'AMD ' + model
            if model == 'RTX PRO Server 6000':
                model = 'RTX PRO 6000'
            if series == 'p6e-gb200':
                model = 'GB200'
            yield model, series, vram, ('GiB' if 'GiB' in cells[7] else 'GB')


def gcp():
    memory = {'P4': 8, 'T4': 16, 'V100': 16, 'L4': 24, 'RTX PRO 6000': 96,
              'A100 40GB': 40, 'A100 80GB': 80, 'H100': 80, 'H200': 141,
              'B200': 180, 'GB200': 186, 'GB300': 279, 'VR200': 288}
    for item in page(SOURCES['gcp']).select('table li'):
        if not item.select_one('code') or 'nvidia-' not in text(item):
            continue
        name = text(item).split(' ( nvidia-')[0]
        match = re.match(r'(.+?) \(NVIDIA (.+?)\)', name)
        if match:
            series, model = match.groups()
            model = model.removesuffix(' superchips').removesuffix(' Ultra')
            if model == 'Vera Rubin':
                model = 'VR200'
        elif name.startswith('NVIDIA '):
            series, model = 'N1', name[6:].split(' (')[0].strip()
        else:
            raise ValueError('Review new Google accelerator entry: ' + name)
        yield model, series, memory.get(model)


# Microsoft's family overview identifies the series, while linked specifications identify
# the physical GPU. Fail on new series so maintainers verify the model before publishing.
AZURE = {
    'nc_rtxpro6000bse_v6-series': ('RTX PRO 6000', 96),
    'ncads_h100_v5-series': ('H100 NVL', 94), 'nccads_h100_v5-series': ('H100 NVL', 94),
    'ncv3-series': ('V100', 16), 'ncast4_v3-series': ('T4', 16),
    'nc_a100_v4-series': ('A100', 80), 'nd gb300-v6-series': ('GB300', 288),
    'nd gb200-v6-series': ('GB200', 192), 'nd_mi300x_v5-series': ('AMD Instinct MI300X', 192),
    'nd-h200-v5-series': ('H200', 141), 'nd-h100-v5-series': ('H100', 80),
    'ndm_a100_v4-series': ('A100', 80), 'nd_a100_v4-series': ('A100', 40),
    'ngads v620-series': ('AMD Radeon Pro V620', 32), 'nv-series': ('M60', 8),
    'nvv3-series': ('M60', 8), 'nvv4-series': ('AMD Instinct MI25', 16),
    'nvadsa10_v5-series': ('A10', 24), 'nvads v710 v5-series': ('AMD Radeon Pro V710', 24),
}


def azure():
    for link in page(SOURCES['azure']).select('main a[href^="gpu-accelerated/"]'):
        series = text(link)
        if 'series' not in series.lower():
            continue
        model, vram = AZURE[series.lower()]
        if series.lower() in {'nv-series', 'nvv3-series', 'nvv4-series'}:
            series += ' (retired)'
        yield model, series, vram


def coreweave():
    for row in page(SOURCES['coreweave']).select('table tr'):
        cells = [text(cell) for cell in row.select('td')]
        if len(cells) < 7 or not cells[1].isdigit():
            continue
        series = cells[0]
        model = re.split(r' [(]| NVL72| Blackwell Server Edition', series)[0]
        memory = re.search(r'(\d+) GB', cells[2])
        yield model, series, int(memory[1]) if memory else None


def lambda_models():
    doc = page(SOURCES['lambda'])
    for row in doc.select('tr[data-plan]'):
        memory = row.select_one('[data-label="VRAM/GPU"]')
        if not memory:
            continue
        panel = row.find_parent(attrs={'role': 'tabpanel'})
        series = text(doc.find(id=panel['aria-labelledby'])) + ' GPU'
        name = row['data-plan'].removeprefix('NVIDIA ').removeprefix('HGX ').removeprefix('Tesla ')
        yield name, series, int(text(memory).split()[0])


def main():
    groups = []
    for provider, read in [('aws', aws), ('gcp', gcp), ('azure', azure),
                           ('coreweave', coreweave), ('lambda', lambda_models)]:
        models = {}
        for model, series, vram, *units in read():
            models.setdefault((model, vram, units[0] if units else 'GB'), set()).add(series)
        if not models:
            raise ValueError('Empty ' + provider + ' catalog')
        rows = []
        for (model, vram, unit), series in sorted(models.items(), key=lambda x: (x[0][0], x[0][1] or 0)):
            kind = slug(model)
            if kind in ('a100', 'v100') and vram:
                kind += '-' + str(int(vram)) + 'gb'
            rows.append(dict(type=kind, model=model, series=', '.join(sorted(series)), vram=vram, unit=unit))
        groups.append(dict(provider=provider, source=SOURCES[provider], models=rows))
    target = ROOT / 'src/market/hardware-data.ts'
    target.write_text('// Generated by scripts/refresh-hardware.py from provider specifications.\n'
                      + 'export const publishedHardware = ' + json.dumps(groups, indent=2)
                      + ';\n', encoding='utf8')
    print(', '.join(f"{g['provider']}: {len(g['models'])}" for g in groups))


if __name__ == '__main__':
    main()
