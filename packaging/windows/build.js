'use strict';
// Build in a fresh directory outside the checkout; never copy a developer's
// working tree, .venv, generated reports, database or installed node_modules.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const repo = path.resolve(__dirname, '../..');
const inputs = {
  node: ['node-v22.24.0-win-x64.zip', 'https://nodejs.org/dist/v22.24.0/',
    '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'],
  python: ['python-3.13.17-embed-amd64.zip', 'https://www.python.org/ftp/python/3.13.17/',
    '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'],
  sqlite: ['better-sqlite3-v12.8.0-node-v127-win32-x64.tar.gz',
    'https://github.com/WiseLibs/better-sqlite3/releases/download/v12.8.0/',
    '0ec6e77054733797153b290689a313c5b22aae3ff876199e0ea2d202ef4e4784']
};
const mkdir = dir => fs.mkdirSync(dir, { recursive: true });
const run = (cwd, exe, args, env = process.env) =>
  execFileSync(exe, args, { cwd, stdio: 'inherit', env, windowsHide: true });
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();

function fetchInput(dir, key) {
  const [name, origin, digest] = inputs[key];
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    const temp = file + '.' + process.pid + '.part';
    run(dir, 'curl.exe', ['-q', '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '2', '--max-time', '300', '--output', temp, origin + name]);
    if (sha(temp) !== digest) throw Error('Download hash mismatch: ' + name);
    fs.renameSync(temp, file);
  }
  if (!fs.lstatSync(file).isFile() || sha(file) !== digest) throw Error('Invalid input: ' + name);
  return file;
}

function installPython(root, cache, stage) {
  const py = path.join(root, 'runtime/python');
  const wheels = path.join(stage, 'python-libs');
  mkdir(py);
  run(py, 'tar.exe', ['-xf', fetchInput(cache, 'python')]);
  run(root, 'uv', ['--no-config', 'pip', 'install', '--require-hashes', '--only-binary', ':all:',
    '--no-compile-bytecode', '--default-index', 'https://pypi.org/simple', '--python-version', '3.13',
    '--python-platform', 'x86_64-pc-windows-msvc', '--target', wheels, '-r', 'packaging/windows/requirements.txt']);
  fs.cpSync(wheels, path.join(py, 'Lib/site-packages'), {
    recursive: true, filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) throw Error('Unexpected wheel link');
      const rel = path.relative(wheels, file);
      return !/^(?:\.lock|bin|Scripts|PyWin32\.chm)$/i.test(rel) &&
        !/^(?:__pycache__|direct_url\.json)$|\.(?:pyc|pdb|pth)$/i.test(path.basename(file));
    }
  });
  // Embedded Python runs in isolated mode. Do not use site, user packages or PYTHONPATH.
  fs.writeFileSync(path.join(py, 'python313._pth'), [
    'python313.zip', '.', '../../src', 'Lib/site-packages', 'Lib/site-packages/win32',
    'Lib/site-packages/win32/lib', 'Lib/site-packages/pywin32_system32', ''
  ].join('\r\n'));
}

function installNode(root, cache) {
  const node = path.join(root, 'runtime/node');
  const dash = path.join(root, 'dashboard');
  const sqlite = path.join(dash, 'node_modules/better-sqlite3');
  mkdir(node);
  const prefix = inputs.node[0].replace(/\.zip$/, '/');
  run(node, 'tar.exe', ['-xf', fetchInput(cache, 'node'), '--strip-components', '1',
    prefix + 'node.exe', prefix + 'LICENSE']);
  // Use fixed arguments. Do not run lifecycle hooks or use a prebuild from this PC.
  run(dash, path.join(process.env.SystemRoot, 'System32/cmd.exe'), ['/d', '/c', 'npm.cmd', 'ci',
    '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline',
    '--registry=https://registry.npmjs.org/']);
  if (require(path.join(sqlite, 'package.json')).version !== '12.8.0') throw Error('Check SQLite ABI');
  run(sqlite, 'tar.exe', ['-xf', fetchInput(cache, 'sqlite'), 'build/Release/better_sqlite3.node']);
  run(dash, path.join(node, 'node.exe'), ['-e',
    "const db=new (require('better-sqlite3'))(':memory:'); db.prepare('SELECT 1').get(); db.close()"]);
}

function build(destination, downloads) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !destination || !downloads)
    throw Error('Usage on Windows x64: node packaging/windows/build.js <new-output-dir> <download-cache>');
  const out = path.resolve(destination);
  const cache = path.resolve(downloads);
  if ([out, cache].some(dir => !path.relative(repo, dir).startsWith('..') &&
      !path.isAbsolute(path.relative(repo, dir)))) throw Error('Choose paths outside this checkout');
  if (fs.existsSync(out)) throw Error('Use a new output directory; existing builds are never overwritten');
  if (git('status', '--porcelain')) throw Error('A clean checkout is required');
  const commit = git('rev-parse', '--verify', 'HEAD');
  const version = require('../../dashboard/package.json').version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Use a release version');
  const stem = 'Haiyu-APAC-' + version;
  const stage = fs.mkdtempSync(path.join(path.dirname(out), 'haiyu-build-'));
  const root = path.join(stage, stem);
  const files = [stem + '-source.zip', stem + '-offline.html', stem + '-windows-x64.zip'];
  const archive = path.join(stage, files[0]);
  run(repo, 'git', ['archive', '--format=zip', '--prefix=' + stem + '/', '--output=' + archive, commit]);
  run(stage, 'tar.exe', ['-xf', archive]);
  run(root, process.execPath, ['dashboard/scripts/check-community.js']);
  const expected = require(path.join(root, 'public-files.json'));
  const actual = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(item => !item.isDirectory())
    .map(item => path.relative(root, path.join(item.parentPath, item.name)).split(path.sep).join('/'));
  if (JSON.stringify(expected.toSorted()) !== JSON.stringify(actual.sort())) throw Error('Source inventory mismatch');
  mkdir(cache);
  installNode(root, cache);
  installPython(root, cache, stage);
  for (const name of ['Start-Haiyu.cmd', 'Start-Paper.cmd', 'START-HERE.md'])
    fs.copyFileSync(path.join(root, 'packaging/windows', name), path.join(root, name));
  fs.copyFileSync(path.join(root, 'dashboard/public/fusion-offline.html'), path.join(stage, files[1]));
  fs.writeFileSync(path.join(root, 'VERSION.txt'), version + '\r\n' + commit + '\r\n');
  run(stage, 'tar.exe', ['-a', '-cf', files[2], stem]);
  fs.mkdirSync(out);
  for (const name of files) fs.copyFileSync(path.join(stage, name), path.join(out, name), fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'),
    files.map(name => sha(path.join(out, name)) + '  ' + name + '\n').join(''), {flag: 'wx'});
  console.log('Build complete: ' + commit + '\nStaging directory: ' + stage + '\nArtifacts: ' + out);
}
if (require.main === module) build(...process.argv.slice(2));
