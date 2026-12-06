const fs = require('fs');
const path = require('path');
const { execFileSync, execSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const cacheDir = path.join(projectRoot, '.cache', 'puppeteer');

function ensureWorldReadable(dir) {
  try {
    execSync(`chmod -R a+rX "${dir}"`, { stdio: 'ignore' });
  } catch (_) {}
}

function canLaunchBinary(binPath) {
  if (!binPath || !fs.existsSync(binPath)) {
    return false;
  }
  try {
    execFileSync(binPath, ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch (_) {
    return false;
  }
}

function main() {
  if (process.env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD === 'true') {
    console.log('PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true; skipping bundled Chrome check.');
    return;
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  process.env.PUPPETEER_CACHE_DIR = cacheDir;

  if (
    process.env.PUPPETEER_EXECUTABLE_PATH &&
    !fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)
  ) {
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  const puppeteer = require('puppeteer');
  const expectedExe = puppeteer.executablePath();

  if (canLaunchBinary(expectedExe)) {
    ensureWorldReadable(cacheDir);
    console.log(`Chrome ready at ${expectedExe}`);
    return;
  }

  // Reuse pre-installed Chrome from /root/.cache/puppeteer if present in this container
  const rootChromeDir = '/root/.cache/puppeteer/chrome';
  const localChromeDir = path.join(cacheDir, 'chrome');
  if (fs.existsSync(rootChromeDir) && !fs.existsSync(localChromeDir)) {
    console.log(`Copying cached Chrome from ${rootChromeDir} to ${localChromeDir}...`);
    fs.cpSync(rootChromeDir, localChromeDir, { recursive: true });
    if (canLaunchBinary(expectedExe)) {
      ensureWorldReadable(cacheDir);
      console.log(`Chrome ready at ${expectedExe}`);
      return;
    }
  }

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const installCmd = isRoot
    ? 'npx puppeteer browsers install chrome --install-deps'
    : 'npx puppeteer browsers install chrome';

  console.log(`Installing Chrome into ${cacheDir}...`);
  execSync(installCmd, {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      PUPPETEER_CACHE_DIR: cacheDir,
    },
  });

  ensureWorldReadable(cacheDir);
  console.log(`Chrome installed at ${puppeteer.executablePath()}`);
}

main();
