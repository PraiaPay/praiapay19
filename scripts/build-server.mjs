import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const outDir = path.resolve(rootDir, 'dist-server');
const migrationsSrcDir = path.resolve(rootDir, 'src/db/migrations');
const migrationsOutDir = path.resolve(outDir, 'db/migrations');

async function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  await build({
    entryPoints: {
      server: path.resolve(rootDir, 'server.ts'),
      'db/runMigrations': path.resolve(rootDir, 'src/db/runMigrations.ts'),
      'server/scripts/provisionAdmin': path.resolve(
        rootDir,
        'src/server/scripts/provisionAdmin.ts'
      ),
      'server/scripts/provisionOperator': path.resolve(
        rootDir,
        'src/server/scripts/provisionOperator.ts'
      ),
    },
    outdir: outDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
    logLevel: 'info',
  });

  if (!fs.existsSync(migrationsSrcDir)) {
    throw new Error(`Diretório de migrações não encontrado: ${migrationsSrcDir}`);
  }

  fs.mkdirSync(migrationsOutDir, { recursive: true });
  const migrationFiles = fs
    .readdirSync(migrationsSrcDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of migrationFiles) {
    fs.copyFileSync(path.join(migrationsSrcDir, file), path.join(migrationsOutDir, file));
  }

  const requiredOutputs = [
    path.join(outDir, 'server.js'),
    path.join(outDir, 'db/runMigrations.js'),
    path.join(outDir, 'server/scripts/provisionAdmin.js'),
    path.join(outDir, 'server/scripts/provisionOperator.js'),
  ];

  for (const file of requiredOutputs) {
    if (!fs.existsSync(file)) {
      throw new Error(`Artefato de build backend ausente: ${file}`);
    }
  }

  console.log(
    `[BUILD_SERVER] Backend compilado em dist-server/ com ${migrationFiles.length} arquivos SQL de migração.`
  );
}

main().catch((err) => {
  console.error('[BUILD_SERVER] Falha na compilação do backend:', err);
  process.exit(1);
});
