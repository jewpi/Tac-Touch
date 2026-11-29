import { build } from 'esbuild'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appPath = fileURLToPath(new URL('../', import.meta.url))
const result = await build({
  absWorkingDir: appPath,
  entryPoints: ['mcp/server.mjs'],
  outfile: 'out/mcp/server.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  metafile: true,
  // The bundled SDK includes CommonJS dependencies that load Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
})

// Keep the license notices for every dependency included in the standalone entry.
const packages = new Set()
for (const input of Object.keys(result.metafile.inputs)) {
  const root = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]
  if (root) packages.add(root)
}
const notices = await Promise.all([...packages].sort().map(async (root) => {
  const dir = join(appPath, root)
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  const files = (await readdir(dir)).filter((name) => /^(license|notice|copying)(\.|$)/i.test(name)).sort()
  if (!files.length) throw new Error(`Missing license notice for ${pkg.name}`)
  const text = await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')))
  return `${pkg.name} ${pkg.version}\n\n${text.map((notice) => notice.trimEnd()).join('\n\n')}\n`
}))
await writeFile(join(appPath, 'out/mcp/third-party-licenses.txt'), notices.join('\n---\n\n'), 'utf8')
