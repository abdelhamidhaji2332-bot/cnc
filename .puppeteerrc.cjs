const path = require('path');

/**
 * Store Puppeteer's downloaded Chrome inside the project directory so both
 * build-time (root) and runtime (www-data) environments locate the same binary.
 * @type {import("puppeteer").Configuration}
 */
module.exports = {
  cacheDirectory: path.join(__dirname, '.cache', 'puppeteer'),
};
