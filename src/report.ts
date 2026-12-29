import type { Finding, Report } from './check.ts';

export const FORMATS: Record<string, (report: Report) => string> = { text: asText, markdown: asMarkdown, json: asJson };

const isNoticed = ({ hits, isPublic }: Finding): boolean => hits.length > 0 || isPublic;

const count = (many: number, what: string): string => `${many} ${what}${many === 1 ? '' : 's'}`;

function headline({ breaking }: Report, name = (consumer: string) => consumer): string {
  if (!breaking.length) return 'No breaking changes';
  const consumers = new Set(breaking.flatMap(({ hits }) => hits.map(({ consumer }) => name(consumer))));
  const noticed = breaking.filter(({ hits }) => hits.length).length;
  const unknown = breaking.filter(({ isPublic }) => isPublic).length;
  const who = noticed
    ? `${noticed} noticed by ${[...consumers].sort().join(', ')}`
    : 'none noticed by a known consumer';
  return `${count(breaking.length, 'breaking change')}: ${who}${unknown ? `, ${unknown} in public operations` : ''}`;
}

const placeOf = ({ operation, side }: Finding): string =>
  side === 'request' ? operation.name : `${operation.name}, response ${side}`;

const changeOf = ({ path, detail }: Finding): string => (path ? `${path} ${detail}` : detail);

const UNKNOWN = 'public: whoever calls it is not known';

function asText(report: Report): string {
  const lines = [headline(report)];
  const list = (title: string, findings: Finding[]): void => {
    if (findings.length) lines.push('', title);
    for (const [place, changes = []] of Object.entries(Object.groupBy(findings, placeOf))) {
      lines.push(`  ${place}`);
      for (const change of changes) {
        lines.push(`    ${changeOf(change)}`);
        for (const { consumer, how, test } of change.hits) lines.push(`      ${consumer} ${how} in "${test}"`);
        if (change.isPublic) lines.push(`      ${UNKNOWN}`);
      }
    }
  };
  list('Noticed', report.breaking.filter(isNoticed));
  list(
    'Not noticed by any known consumer',
    report.breaking.filter((finding) => !isNoticed(finding)),
  );
  list('Added, and will show up in what a consumer reads', report.additions);
  if (report.notes.length) lines.push('', 'Not checked', ...report.notes.map((note) => `  ${note}`));
  return lines.join('\n');
}

/** as code, so that names cannot mention anyone or add markup */
const code = (text: string): string =>
  `\`${text.replaceAll('`', "'").replaceAll('|', '\\|').replaceAll(/\s+/g, ' ')}\``;

function asMarkdown(report: Report): string {
  const table = (findings: Finding[]): string[] => [
    '| Operation | Change | Who notices |',
    '| --- | --- | --- |',
    ...findings.map((finding) => {
      const who = finding.hits.map(({ consumer, how, test }) => `${code(consumer)} ${how} in ${code(test)}`);
      if (finding.isPublic) who.push(UNKNOWN);
      return `| ${code(placeOf(finding))} | ${code(changeOf(finding))} | ${who.join('<br>') || 'nobody known'} |`;
    }),
  ];
  const folded = (title: string, findings: Finding[]): string[] =>
    findings.length ? ['', `<details><summary>${title}</summary>`, '', ...table(findings), '', '</details>'] : [];
  const noticed = report.breaking.filter(isNoticed);
  const quiet = report.breaking.filter((finding) => !isNoticed(finding));
  return [
    `### ${headline(report, code)}`,
    ...(noticed.length ? ['', ...table(noticed)] : []),
    ...folded(`${count(quiet.length, 'breaking change')} that no known consumer notices`, quiet),
    ...folded(`${count(report.additions.length, 'addition')} that a consumer will see`, report.additions),
    ...(report.notes.length ? ['', 'Not checked:', '', ...report.notes.map((note) => `- ${code(note)}`)] : []),
  ].join('\n');
}

function asJson({ breaking, additions, notes }: Report): string {
  const plain = ({ operation, side, path, kind, detail, isPublic, hits }: Finding) => ({
    ...{ operation: operation.name, side, path, kind, detail, public: isPublic, consumers: hits },
  });
  return JSON.stringify({ breaking: breaking.map(plain), additions: additions.map(plain), notes }, null, 2);
}
