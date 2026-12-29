'use strict';

// ZIP entry point. Only the two credential-free, isolated previews are allowed.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { cleanEnvironment, previewOptions } = require('../../dashboard/scripts/preview-fusion');
const { paperOptions } = require('../../dashboard/scripts/preview-autopilot');

function select(mode, root) {
  if (mode === 'research') return {
    options: previewOptions(['3188'], root),
    url: 'http://127.0.0.1:3188/#desk?view=overview'
  };
  if (mode === 'paper') return {
    options: paperOptions('3191', root),
    url: 'http://127.0.0.1:3191/autopilot.html'
  };
  throw Error('Unknown preview');
}

async function launch(args) {
  cleanEnvironment();
  const root = path.resolve(__dirname, '../..');
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      args.length > 2 || (args.length === 2 && args[1] !== '--no-browser')) throw Error();
  const windows = process.env.SystemRoot;
  const python = path.join(root, 'runtime/python/python.exe');
  if (!fs.statSync(python).isFile()) throw Error();
  process.env.PYTHON_EXE = python;
  process.env.PATH = [path.join(windows, 'System32'), windows].join(path.delimiter);
  process.chdir(path.join(root, 'dashboard'));
  const { options, url } = select(args[0], root);
  const system = await require('../../dashboard/server').start(options);
  const stop = () => system.stop().catch(() => {
    console.error('The local session could not close cleanly.');
    process.exitCode = 1;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log('Haiyu APAC | Synthetic data | No model or brokerage connection');
  console.log('Open ' + url);
  console.log('Keep this window open. Press Ctrl+C here to stop.');
  if (args[1] !== '--no-browser') {
    const child = spawn(path.join(windows, 'explorer.exe'), [url], { windowsHide: true, stdio: 'ignore' });
    child.once('error', () => console.warn('Please open the local URL above in a browser.'));
    child.unref();
  }
}

if (require.main === module) launch(process.argv.slice(2)).catch(err => {
  console.error(err.code === 'EADDRINUSE' ? 'This preview port is already in use. Check your existing session.'
    : 'Startup failed. Check the port, write access and complete ZIP extraction. See START-HERE.md.');
  process.exitCode = 1;
});
module.exports = { select };
