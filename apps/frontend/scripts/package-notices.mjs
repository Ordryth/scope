import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const dashboard = fileURLToPath(new URL('../', import.meta.url));
const root = join(dashboard, '../..');
const output = join(dashboard, 'public/licenses');
const read = path => readFileSync(path, 'utf8');
const licenseName = /^(?:licen[cs]es?|copying|copyright|notices?)(?:$|[. _-])|\.LICENSE\.txt$/i;

// Include notices for vendored code (for example, next/dist/compiled) as well
// as package-root licenses. pnpm lists linked dependencies separately.
function collect(directory, base = directory) {
  const notices = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      notices.push(...collect(path, base));
    } else if (entry.isFile() && licenseName.test(entry.name)) {
      notices.push(relative(base, path).split(sep).join('/'));
    }
  }
  return notices;
}

function noticeFor(pkg) {
  const files = collect(pkg.path).sort();
  const parts = [pkg.name + '@' + pkg.version + ' — ' + pkg.license,
    'https://www.npmjs.com/package/' + pkg.name + '/v/' + pkg.version];
  for (const file of files) parts.push(file, read(join(pkg.path, file)).trim());
  if (!files.length) {
    // Some npm packages put their license in the readme or source header.
    for (const entry of readdirSync(pkg.path, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (/^readme(?:\.md)?$/i.test(entry.name)) {
        const content = read(join(pkg.path, entry.name));
        const heading = content.search(/^#{1,3}[ \t]+licen[cs]e\b/im);
        if (heading !== -1) parts.push(content.slice(heading).split(/\n#{1,3} /, 1)[0].trim());
      } else if (/\.(?:c?js|mjs)$/.test(entry.name)) {
        const header = read(join(pkg.path, entry.name)).match(/^\s*(\/\*[\s\S]*?\*\/)/);
        if (header && /copyright|redistribution|permission is hereby/i.test(header[1])) parts.push(header[1]);
      }
    }
  }
  return parts.join('\n\n');
}

const listing = execFileSync(process.execPath, [
  process.env.npm_execpath, '--filter', '@scope/dashboard', 'licenses', 'list', '--prod', '--long', '--json',
], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const packages = Object.values(JSON.parse(listing)).flat();
if (!packages.some(pkg => pkg.name === 'next')) throw new Error('Missing dashboard production dependency inventory');
packages.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
const project = ['NOTICE', 'LICENSE', 'BRAND-LICENSE.md'].map(file => read(join(root, file)).trim());
const thirdParty = packages.map(noticeFor);
// Lucide's npm notice identifies icons derived from Feather under MIT.
thirdParty.push('Feather icons\nhttps://www.npmjs.com/package/feather-icons/v/4.29.2\n\n' +
  read(join(dashboard, 'licenses/Feather.txt')).trim());
mkdirSync(output, { recursive: true });
for (const [name, sections] of [['scope.txt', project], ['third-party.txt', thirdParty]]) {
  const file = join(output, name);
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temporary, sections.join('\n\n' + '='.repeat(72) + '\n\n') + '\n');
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
