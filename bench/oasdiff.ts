import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Any } from './server.ts';

const IMAGE = 'tufin/oasdiff:v1.46.0@sha256:67581554d27e2ea46d16723da327be473d4d5480541f57dabb91fee8a7ae06cf';

export function reportedByOasdiff(before: Any, documents: Any[]): boolean[] {
  const folder = mkdtempSync(join(tmpdir(), 'who-breaks-oasdiff-'));
  writeFileSync(join(folder, 'before.json'), JSON.stringify(before));
  for (const [index, document] of documents.entries())
    writeFileSync(join(folder, `${index}.json`), JSON.stringify(document));
  const archive = spawnSync('tar', ['-C', folder, '-cf', '-', '.'], { maxBuffer: 2 ** 30 });
  rmSync(folder, { recursive: true });
  const script = `mkdir /specs && cd /specs && tar xf - && i=0
    while [ $i -lt ${documents.length} ]; do
      echo "$i $(oasdiff breaking before.json $i.json --format json | tr -d '\\n' | head -c 40)"; i=$((i + 1))
    done`;
  const { status, stdout, stderr } = spawnSync(
    'docker',
    ['run', '--rm', '-i', '--entrypoint', 'sh', IMAGE, '-c', script],
    {
      input: archive.stdout,
      maxBuffer: 2 ** 30,
      encoding: 'utf8',
    },
  );
  if (status !== 0) throw new Error(`oasdiff did not run: ${stderr}`);
  const lines = stdout.trim().split('\n');
  if (lines.length !== documents.length)
    throw new Error(`oasdiff answered for ${lines.length} of ${documents.length} documents`);
  return lines.map((line) => line.includes('"id"'));
}
