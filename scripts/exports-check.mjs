// Fails the build when package.json promises a file dist does not have: a
// version already on a release cannot be packed again.
import { existsSync, readFileSync } from 'node:fs';

const { exports, bin, main, module, types } = JSON.parse(readFileSync('package.json', 'utf8'));

const files = (value) =>
  typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(files);

const missing = files([exports, bin, main, module, types]).filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.error(`missing from the build: ${missing.join(', ')}`);
  process.exit(1);
}
