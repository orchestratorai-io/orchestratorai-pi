import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const harness = 'scripts/legal-benchmark';
export const fullRevision = /^[a-f0-9]{40}$/u;
export const git = (root, args) => execFileSync('git', args, { cwd: root });
export const text = (root, args) => git(root, args).toString().trim();
export const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
export const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });

export async function loadHarness(root, { fixtureRevision, scorerRevision = fixtureRevision }, staging) {
  for (const rev of [fixtureRevision, scorerRevision]) {
    if (!fullRevision.test(rev) || text(root, ['rev-parse', '--verify', `${rev}^{commit}`]) !== rev) {
      throw new Error('Supply full commit hashes for fixtures and scoring');
    }
  }
  const readAt = (rev, file) => git(root, ['show', `${rev}:${file}`]);
  const pinned = (file) => readAt(fixtureRevision, file);

  // Import only the selected source adapter and grader. The upstream CLI
  // handles other workflows, including outbound judgment, so it stays unloaded.
  const syntheticBytes = pinned(`${harness}/synthetic.mjs`);
  const scoreBytes = readAt(scorerRevision, `${harness}/score.mjs`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  await writeFile(path.join(staging, 'synthetic.mjs'), syntheticBytes);
  await writeFile(path.join(staging, 'score.mjs'), scoreBytes);
  const load = (file) => import(pathToFileURL(path.join(staging, file)).href);
  const [synthetic, { grade }] = await Promise.all([load('synthetic.mjs'), load('score.mjs')]);
  const { sha256, assertNoCredentialMarkers } = synthetic;
  const packBytes = pinned(`${harness}/pack.json`);
  const pack = JSON.parse(packBytes);
  if (pack.classification !== 'repository-authored synthetic showcases' || !Array.isArray(pack.cases)) {
    throw new Error('Expected a trusted repository-authored synthetic fixture pack');
  }
  const rule = pinned(`${harness}/rubric.md`).toString('utf8');
  const schema = pinned(`${harness}/judge-schema.json`);
  const sources = Object.create(null);
  for (const fixture of pack.cases) {
    if (!['contract-review', 'due-diligence', 'deal-memo'].includes(fixture.workflow) || sources[fixture.workflow]) {
      throw new Error('Expected at most one case for each supported workflow');
    }
    for (const { path: file, sha256: hash } of fixture.documents) {
      if (path.isAbsolute(file) || /\p{C}/u.test(file) || file.split('/').some((part) =>
        part === '..' || part === '.' || part.startsWith('.')) || sha256(pinned(file)) !== hash) {
        throw new Error('Source bytes differ from the synthetic fixture pin');
      }
    }
    sources[fixture.workflow] = await synthetic.loadSources(path.resolve(root), fixture);
  }

  function buildPrompt({ fixture, sources, report }) {
    const documents = sources.map(({ id, name, parts }) => ({ id, name, parts }));
    const prompt = [
      rule,
      `Workflow kind: ${fixture.workflow}`,
      'Source documents and planted answer key:',
      JSON.stringify({ documents, planted_issues: fixture.issues }, null, 2),
      '<report>',
      report,
      '</report>',
    ].join('\n\n');
    assertNoCredentialMarkers(prompt);
    return prompt;
  }

  return { ...synthetic, grade, buildPrompt, pack, packBytes, rule, schema, sources,
    scoringSha: sha256(scoreBytes), sourceAdapterSha: sha256(syntheticBytes) };
}

export function markdownPacket(sources) {
  return sources.map(({ name, content }) => `# Source document: ${name}\n\n${content}`).join('\n\n---\n\n');
}

export function roomFile({ name }, index) {
  const order = String(index + 1).padStart(2, '0');
  return `${order}-${name}${name.endsWith('.pdf') ? '.md' : ''}`;
}

export function diligenceRecord(report) {
  return '# Completed diligence report\n\n' + report;
}

export const stageName = (workflow) => workflow === 'deal-memo' ? 'memo-parent' : workflow;

export const currentReportProjection = 'exclude-source-excerpts-v1';

// These authored sections contain the synthetic checkpoint transcript. Keep
// substantive findings and any genuinely substantive change log as written.
export function deliverableForJudge(draft, projection) {
  if (projection !== undefined && projection !== currentReportProjection) throw new Error('Unknown report projection');
  return draft.split(/(?=^##[ \t])/mu).filter((section) =>
    (projection === undefined || !/^## (?:Source excerpts \(mechanically attached\)|Verified source passages)[ \t]*(?:\r?\n|$)/iu.test(section)) &&
    !(/^## (?:Reviewer decisions|Change log)[ \t]*(?:\r?\n|$)/iu.test(section) &&
      /(?:approved by the synthetic benchmark runner|no substantive attorney direction)/iu.test(section))
  ).join('').replace(/Approved by the synthetic benchmark runner\. No substantive attorney direction\./gu,
    'No substantive attorney direction.');
}
