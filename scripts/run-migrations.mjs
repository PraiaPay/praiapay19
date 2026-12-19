import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const compiledEntry = path.join(projectRoot, 'dist-server', 'db', 'runMigrations.js');
const sourceEntry = path.join(projectRoot, 'src', 'db', 'runMigrations.ts');
const localTsxBin = path.join(
  projectRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
);

const args = process.argv.slice(2);
const isProduction = process.env.NODE_ENV === 'production';
const hasTsx = fs.existsSync(localTsxBin);
const hasCompiled = fs.existsSync(compiledEntry);

let cmd;
let cmdArgs;

if (isProduction || !hasTsx) {
  if (!hasCompiled) {
    console.error(
      '[MIGRATOR] Erro: Artefato compilado dist-server/db/runMigrations.js não encontrado e tsx não está disponível. Execute "npm run build" primeiro.'
    );
    process.exit(1);
  }
  cmd = process.execPath;
  cmdArgs = [compiledEntry, ...args];
} else {
  cmd = localTsxBin;
  cmdArgs = [sourceEntry, ...args];
}

const result = spawnSync(cmd, cmdArgs, {
  stdio: 'inherit',
  cwd: projectRoot,
  env: process.env,
});

if (result.error) {
  console.error('[MIGRATOR] Falha ao iniciar executor de migrações:', result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 0);
