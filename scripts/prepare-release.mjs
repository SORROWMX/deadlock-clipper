import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { newer } from '../src/updates.js';

const repo = 'SORROWMX/deadlock-clipper';
const api = (endpoint, filter = '.') => JSON.parse(execFileSync('gh',
  ['api', 'repos/' + repo + '/' + endpoint, '--jq', filter], { encoding: 'utf8' }));
const head = process.argv[2];
if (!/^[0-9a-f]{40}$/.test(head)) throw Error('Expected commit SHA');
const last = api('releases/latest');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (!last.tag_name.startsWith('v')) throw Error('Expected stable release tag');
const previous = last.tag_name.slice(1);
const parts = previous.split('.');
const version = newer(pkg.version, previous) ? pkg.version :
  [parts[0], parts[1], Number(parts[2]) + 1].join('.');
if (!newer(version, previous)) throw Error('Invalid release version');
// Exclude patch bodies so large pushes cannot overflow the child process buffer.
const changes = api('compare/' + last.tag_name + '...' + head,
  '{status, files: [.files[] | {filename}], commits: [.commits[-20:][] | {commit: {message: .commit.message[:300]}}]}');
if (changes.status === 'identical' || api('commits/main').sha !== head) {
  console.log('Already released or superseded by a newer push.');
  process.exit(0);
}
if (changes.status !== 'ahead') throw Error('Release must descend from the previous tag');
const notes = changes.files?.some(file => file.filename === 'RELEASE.md')
  ? readFileSync('RELEASE.md', 'utf8').trim() : '';
const summary = changes.commits.slice(-20).reverse()
  .map(commit => '- ' + commit.commit.message.split(/\r?\n/)[0].slice(0, 300)).join('\n');
writeFileSync('RELEASE.md', (notes || summary || 'Deadlock Clipper ' + version) + '\n');
writeFileSync('package.json', JSON.stringify({ ...pkg, version }, null, 2) + '\n');
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'tag=v' + version + '\n');
console.log('v' + version);
