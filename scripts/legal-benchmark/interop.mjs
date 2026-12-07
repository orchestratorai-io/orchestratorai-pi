import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withSafePath } from './safe-path.mjs';

const harness = 'scripts/legal-benchmark';
export const fullRevision = /^[a-f0-9]{40}$/u;
// Node buffers at most 1 MiB of child output by default. Pinned files and
// installer logs can exceed that, so allow a generous bound instead.
export const maxBuffer = 256 * 1024 * 1024;
// git runs in `root`; a filtered PATH keeps a `./git` there from running.
export const git = (root, args) => execFileSync('git', args, { cwd: root, env: withSafePath(), maxBuffer });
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

const sectionOnlyProjection = 'exclude-source-excerpts-v1';
const referenceCopiesProjection = 'exclude-source-excerpts-v2';
export const currentReportProjection = 'exclude-source-excerpts-v3';

const contextHeading = /^## (?:Source excerpts \(mechanically attached\)|Verified source passages)[ \t]*(?:\r?\n|$)/iu;
const referencesHeading = /^## References[ \t]*(?:\r?\n|$)/iu;
const reviewHeading = /^## (Reviewer decisions|Change log)[ \t]*(?:\r?\n|$)/iu;
const checkpointComment = 'Approved by the synthetic benchmark runner. No substantive attorney direction.';
const partnerApproval = 'the partner decision was "approved" with no substantive attorney direction.';
const memoFinalization = 'no changes were made to the memo body; this version marks the document as final and ' +
  'appends the required review, reference, change log, and limitations sections.';

function sourceMetadata(text) {
  const match = /^(?:\*\*Source:\*\*|\*\*Source\*\*:|Source:)\s+(.+?) \(SHA-256 ([a-f0-9]{64})\)$/iu.exec(text);
  return match && [match[1].replace(/^`(.+)`$/u, '$1'), match[2].toLowerCase()].join('\n');
}

function attachedQuotes(sections) {
  const sources = new Map();
  for (const section of sections.filter(s => contextHeading.test(s))) {
    let source;
    for (const line of section.split(/\r?\n/u)) {
      const metadata = sourceMetadata(line);
      if (metadata) {
        source = metadata;
        if (!sources.has(source)) sources.set(source, new Set());
      } else if (source && line.startsWith('> ')) {
        sources.get(source).add(line.slice(2).trimEnd());
      } else if (line.trim()) {
        source = undefined;
      }
    }
  }
  return sources;
}

function isCopiedExcerpt(line, excerpts) {
  const labeled = /^(?:\*\*Excerpt:\*\*|\*\*Excerpt\*\*:|Excerpt:)\s+(.+)$/iu.exec(line);
  const value = labeled?.[1] ?? /^>\s+(.+)$/u.exec(line)?.[1];
  const quoted = /^(?:"(.*)"|“(.*)”|`(.*)`)$/u.exec(value ?? line);
  return (value !== undefined && excerpts.has(value)) ||
    (quoted && excerpts.has(quoted[1] ?? quoted[2] ?? quoted[3]));
}

// A matching provenance line starts a copied reference. Remove only exact
// attached quotations associated with it, leaving the next authored entry intact.
function removeReferenceCopies(section, sources) {
  if (!referencesHeading.test(section) || !sources.size) return section;
  const [heading, ...lines] = section.match(/[^\n]*\n|[^\n]+$/gu);
  let copiedSource;
  const kept = lines.filter(raw => {
    const line = raw.trim().replace(/^(?:[-+*]|\d+[.)])[ \t]+/u, '');
    if (!line) return true;
    const copied = sources.get(sourceMetadata(line));
    if (copied) {
      copiedSource = copied;
      return false;
    }
    if (copiedSource && isCopiedExcerpt(line, copiedSource)) return false;
    copiedSource = undefined;
    return true;
  });
  return kept.some(line => line.trim()) ? heading + kept.join('') : '';
}

function removeSyntheticCheckpoints(section) {
  const review = reviewHeading.exec(section);
  if (!review) return section;
  const isChangeLog = review[1].toLowerCase() === 'change log';
  const [heading, ...lines] = section.match(/[^\n]*\n|[^\n]+$/gu);
  const kept = lines.filter(raw => {
    const line = raw.trim().replace(/^(?:[-+*]|\d+[.)])[ \t]+/u, '');
    const normalized = line.toLowerCase();
    if (isChangeLog && (normalized === partnerApproval || normalized === `${partnerApproval} ${memoFinalization}`)) {
      return false;
    }
    const comment = line
      .replace(/^\*\*(Gate \d+ Decision:)\*\*/iu, '$1')
      .replace(/^Gate \d+ Decision:[ \t]+(?:Decision:[ \t]+)?approved\.[ \t]+comment:[ \t]+/iu, '');
    return comment.toLowerCase() !== checkpointComment.toLowerCase() &&
      !/^Transaction approved by synthetic benchmark runner with no substantive attorney direction\.$/iu.test(line);
  });
  if (kept.length === lines.length) return section;
  return kept.some(line => line.trim()) ? heading + kept.join('') : '';
}

export function deliverableForJudge(draft, projection) {
  if (projection !== undefined && ![sectionOnlyProjection, referenceCopiesProjection, currentReportProjection].includes(projection)) {
    throw new Error('Unknown report projection');
  }
  const sections = draft.split(/(?=^##[ \t])/mu);
  const sources = projection === referenceCopiesProjection || projection === currentReportProjection
    ? attachedQuotes(sections) : undefined;
  const deliverable = sections.filter(section => projection === undefined || !contextHeading.test(section))
    .map(section => sources ? removeReferenceCopies(section, sources) : section);
  // The earlier projections are part of the saved prompt digest.
  const reviews = projection === currentReportProjection
    ? deliverable.map(removeSyntheticCheckpoints)
    : deliverable.filter(section => !(reviewHeading.test(section) &&
      /(?:approved by the synthetic benchmark runner|no substantive attorney direction)/iu.test(section)));
  return reviews.join('').replaceAll(checkpointComment, 'No substantive attorney direction.');
}
