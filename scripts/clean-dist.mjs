// A file and not an inline script: npm runs the build inside an installed package, where
// this is not shipped, and it must stop there before dist is gone.
import { rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
