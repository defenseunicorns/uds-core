#!/usr/bin/env python3
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

"""Replay pinned Pepr unit tests and capture fixtures outside the production checkout."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[3]
FROZEN = '129d6e4a1928ce2b10ba6c5c8b5a0e7350f4053c'
RELEASE_118 = '28bc4221ff6add733ae666196ef949124b727bd6'
RELEASE_120 = '6294c5fdc1bdd9f9e20488d4a2a51a3d447cfa8c'
PACKAGE_CASES = 'internal/admission/resources/testdata/package-parity.json'
# Commit, original Pepr unit test count, and adapter test count.
BASELINES = {'frozen': (FROZEN, 1117, 372), '1.18.0': (RELEASE_118, 1132, 376),
             '1.20.0': (RELEASE_120, 1273, 395)}
POLICY_CASES = 'internal/admission/policies/testdata/core-policy-parity.json'
RELEASE_DELTA = 'internal/admission/policies/testdata/core-1.18-istio-delta.json'
CORPORA = {
    POLICY_CASES: 182,
    'internal/admission/policies/testdata/core-diagnostic-parity.json': 40,
    'internal/admission/resources/testdata/custom-resource-parity.json': 17,
    PACKAGE_CASES: 140,
    'webhook/testdata/exemption-name-parity.json': 21,
    'webhook/testdata/core-waypoint-parity.json': 10,
}


def run(command, cwd, log):
    with log.open('w') as stream:
        subprocess.run(command, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', choices=BASELINES, default='frozen')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    revision, unit_count, capture_count = BASELINES[args.baseline]
    if not args.output.is_absolute() or args.output.exists():
        raise ValueError('Use a new absolute evidence directory outside the source tree')
    args.output = args.output.resolve()
    if args.output.is_relative_to(ROOT):
        raise ValueError('The legacy oracle must stay outside the production checkout')
    args.output.mkdir(parents=True)
    source = args.output / 'reference'
    source.mkdir()
    archive = args.output / 'reference.tar'
    with archive.open('wb') as stream:
        subprocess.run(['git', 'archive', revision], cwd=ROOT, stdout=stream, check=True)
    with tarfile.open(archive) as bundle:
        bundle.extractall(source, filter='data')
    archive.unlink()
    run(['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], source, args.output / 'npm.log')
    vitest = str(source / 'node_modules/vitest/vitest.mjs')
    run(['node', vitest, 'run', 'src/pepr', '--reporter=json', '--outputFile=' + str(args.output / 'unit.json')], source, args.output / 'unit.log')
    report = json.loads((args.output / 'unit.json').read_text())
    if not report.get('success') or report['numTotalTests'] != unit_count or report['numPassedTests'] != unit_count:
        raise ValueError('The unchanged reference suite did not execute every expected test')
    capture = source / 'src/go-controller/native-admission/reference'
    capture.mkdir(parents=True)
    for adapter in (ROOT / 'src/go-controller/native-admission/reference').glob('capture-*'):
        # Only the output provenance changes in this copy. Run the same assertions.
        marker = f'sourceRevision: "{FROZEN}"'
        adapter_source = adapter.read_text()
        if adapter_source.count(marker) != 1:
            raise ValueError('Unexpected capture provenance marker: ' + adapter.name)
        (capture / adapter.name).write_text(adapter_source.replace(marker, f'sourceRevision: "{revision}"'))
    module = source / 'src/go-controller'
    for relative in CORPORA:
        (module / relative).parent.mkdir(parents=True, exist_ok=True)
    run(['node', vitest, 'run', str(capture), '--reporter=json', '--outputFile=' + str(args.output / 'capture.json')], source, args.output / 'capture.log')
    captured = json.loads((args.output / 'capture.json').read_text())
    if not captured.get('success') or captured['numTotalTests'] != capture_count or captured['numPassedTests'] != capture_count:
        raise ValueError('Incomplete source differential capture')
    release_count = 0
    matched = 0
    for relative, count in CORPORA.items():
        actual = json.loads((module / relative).read_text())
        expected = json.loads((ROOT / 'src/go-controller' / relative).read_text())
        if set(actual) != set(expected) or expected['sourceRevision'] != FROZEN or actual['sourceRevision'] != revision:
            raise ValueError('Incorrect source provenance: ' + relative)
        cases = actual['cases']
        if revision == RELEASE_120 and relative == PACKAGE_CASES:
            # The 1.20 Package corpus includes live Service inputs, metadata-only
            # updates and a changed SSO attribute list. Replay all decisions.
            if len(cases) != 161 or not any(case.get('services') for case in cases):
                raise ValueError('Incomplete Core 1.20 Package reference')
            with (args.output / 'package-parity.log').open('w') as log:
                subprocess.run(['go', 'test', '-mod=readonly', '-count=1', '-v',
                                '-run', '^TestCore120PackageValidatorParity$', './internal/admission/resources'],
                               cwd=ROOT / 'src/go-controller', check=True, stdout=log, stderr=subprocess.STDOUT,
                               env={**os.environ, 'UDS_CORE_120_PACKAGES': str(module / relative)})
            matched += len(cases)
            continue
        if revision in (RELEASE_118, RELEASE_120) and relative == POLICY_CASES:
            delta = json.loads((ROOT / 'src/go-controller' / RELEASE_DELTA).read_text())
            if delta['sourceRevision'] != RELEASE_118 or len(delta['cases']) != 4:
                raise ValueError('Incomplete Core 1.18 Istio reference')
            added = [case for case in cases if case in delta['cases']]
            if added != delta['cases']:
                raise ValueError('Core 1.18 Istio cases differ from the pinned release')
            release_count = len(added)
            cases = [case for case in cases if case not in delta['cases']]
        if cases != expected['cases'] or len(cases) != count:
            raise ValueError('Differential corpus differs from pinned source: ' + relative)
        matched += len(cases)
    node = subprocess.check_output(['node', '--version'], text=True).strip()
    receipt = {'reference': revision, 'node': node, 'originalTestsPassed': unit_count, 'captureTestsPassed': capture_count,
               'differentialCasesMatched': matched, 'releaseCasesCaptured': release_count,
               'productionDependency': False}
    (args.output / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps(receipt))


if __name__ == '__main__':
    main()
