// Produce versioned static files without changing the editable site tree.
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

await cp('site', 'dist', { recursive: true });
const digest = createHash('sha256');
for (const name of (await readdir('site', { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile())
  .map(entry => entry.parentPath.replaceAll('\\', '/') + '/' + entry.name).sort()) {
  if (!name.endsWith('.html')) digest.update(name).update(await readFile(name));
}
const version = '?v=' + digest.digest('hex').slice(0, 16);
const html = await readFile('site/index.html', 'utf8');
const css = await readFile('site/css/styles.css', 'utf8');
await writeFile('dist/index.html', html.replace(
  /((?:css|js|images|fonts)\/[\w./-]+\.(?:css|js|svg|webp|woff2)|favicon\.svg)(?:\?v=[\w-]+)?/g,
  (_, asset) => asset + version
));
await writeFile('dist/css/styles.css', css.replace(/\.woff2\)/g, '.woff2' + version + ')'));
