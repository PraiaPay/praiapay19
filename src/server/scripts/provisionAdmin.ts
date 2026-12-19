/**
 * PRAIAPAY — Script de Linha de Comando de Provisionamento de Administradores
 * 
 * Uso exclusivo em console restrito de servidor / container:
 *   npx tsx src/server/scripts/provisionAdmin.ts --email=<email> [--name=<nome>] [--role=superadmin|analista_cadastral|auditor_financeiro] [--password=<senha>]
 * 
 * Regras Obrigatórias de Segurança:
 * 1. Proibição absoluta de cadastro público de administradores via HTTP.
 * 2. Hash scrypt com sal criptográfico aleatório e individual de 16 bytes.
 * 3. Validação mandatória de política de senhas fortes.
 * 4. Geração automática de credencial de alta entropia caso nenhuma senha seja informada.
 * 5. Exibição segura da senha gerada exclusivamente na sessão do terminal (nunca gravada em texto plano).
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { OperationsStorageFactory } from '../storage/storageFactory.js';
import { validatePasswordStrength } from '../storage/cryptoUtils.js';
import type { PlatformAdminRole } from '../storage/IOperationsStorage.js';

interface CliArgs {
  email?: string;
  name?: string;
  role?: PlatformAdminRole;
  password?: string;
  promptPassword?: boolean;
  suppressPasswordOutput?: boolean;
}

export function parseAdminArgs(argv: string[] = process.argv.slice(2)): CliArgs {
  const result: CliArgs = {};

  for (const arg of argv) {
    if (arg.startsWith('--email=')) {
      result.email = arg.slice(8).trim().toLowerCase();
    } else if (arg.startsWith('--name=')) {
      result.name = arg.slice(7).trim();
    } else if (arg.startsWith('--password=')) {
      result.password = arg.slice(11).trim();
    } else if (arg === '--prompt-password') {
      result.promptPassword = true;
    } else if (arg === '--silent-password' || arg === '--no-print-password') {
      result.suppressPasswordOutput = true;
    } else if (arg.startsWith('--role=')) {
      const r = arg.slice(7).trim().toLowerCase();
      if (r === 'superadmin' || r === 'analista_cadastral' || r === 'auditor_financeiro') {
        result.role = r;
      }
    }
  }

  return result;
}

export function generateHighEntropyAdminPassword(): string {
  // Senha de alta entropia com minúsculas, maiúsculas, números e caracteres especiais
  const randomPart = crypto.randomBytes(12).toString('base64url');
  return `AdM!nP#${randomPart}!9`;
}

/**
 * Lê uma entrada oculta diretamente do TTY sem exibir caracteres na tela,
 * sem gravar em arquivos, logs ou histórico do shell.
 */
export async function readHiddenInputFromTty(promptLabel: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      'Entrada oculta interativa requer um terminal TTY ativo. Não informe senhas em argumentos de linha de comando nem em chats.'
    );
  }

  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = Boolean((stdin as any).isRaw);
    const chars: string[] = [];

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          stdout.write('\n');
          cleanup();
          resolve(chars.join(''));
          return;
        }
        // Ctrl+C (ETX) ou Ctrl+D (EOT)
        if (ch === '\u0003' || ch === '\u0004') {
          stdout.write('\n');
          cleanup();
          reject(new Error('Operação cancelada pelo usuário.'));
          return;
        }
        // Backspace / DEL
        if (ch === '\u007f' || ch === '\b') {
          if (chars.length > 0) {
            chars.pop();
          }
          continue;
        }
        // Ignora caracteres de controle não imprimíveis
        if (ch >= ' ') {
          chars.push(ch);
        }
      }
    };

    stdout.write(promptLabel);
    stdin.resume();
    if (typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.on('data', onData);
  });
}

export async function promptConfirmedHiddenPassword(): Promise<string> {
  const first = await readHiddenInputFromTty('Digite a senha inicial (entrada oculta): ');
  const second = await readHiddenInputFromTty('Confirme a senha inicial (entrada oculta): ');

  if (!first || first !== second) {
    throw new Error('As senhas digitadas não conferem ou estão vazias.');
  }

  return first;
}

export async function runAdminProvisioning(args?: CliArgs) {
  const parsed = args || parseAdminArgs();

  if (!parsed.email) {
    console.error('❌ Parâmetro obrigatório ausente: --email=<email>');
    console.error(
      'Uso: npx tsx src/server/scripts/provisionAdmin.ts --email=<email> [--name=<nome>] [--role=superadmin] [--silent-password | --prompt-password | --password=<senha>]'
    );
    if (!args) process.exit(1);
    throw new Error('Parâmetro obrigatório ausente: --email');
  }

  const email = parsed.email.trim().toLowerCase();
  const role: PlatformAdminRole = parsed.role || 'superadmin';
  const name = parsed.name || (role === 'superadmin' ? 'Super Administrador' : 'Analista Cadastral');

  let password = parsed.password;
  let wasGenerated = false;

  if (!password && parsed.promptPassword) {
    password = await promptConfirmedHiddenPassword();
  } else if (!password) {
    wasGenerated = true;
    password = generateHighEntropyAdminPassword();
  }

  const strength = validatePasswordStrength(password);
  if (!strength.valid) {
    const msg = `❌ Senha rejeitada pela política de segurança: ${strength.reason}`;
    console.error(msg);
    if (!args) process.exit(1);
    throw new Error(msg);
  }

  const adapterName = OperationsStorageFactory.getSelectedAdapterName();
  const storage = OperationsStorageFactory.getStorage();

  try {
    if (!storage.createAdminUser) {
      throw new Error('O adaptador de armazenamento selecionado não suporta createAdminUser.');
    }

    const created = await storage.createAdminUser({
      email,
      name,
      role,
      password,
    });

    console.log('========================================================');
    console.log('✅ ADMINISTRADOR PROVISIONADO COM SUCESSO');
    console.log('========================================================');
    console.log(`Adaptador:    ${adapterName}`);
    console.log(`ID:           ${created.id}`);
    console.log(`E-mail:       ${created.email}`);
    console.log(`Nome:         ${created.name}`);
    console.log(`Função:       ${created.role}`);
    console.log(`Status:       ${created.active ? 'Ativo' : 'Inativo'}`);
    console.log(`Token Version:${created.tokenVersion}`);

    if (wasGenerated && !parsed.suppressPasswordOutput) {
      console.log('--------------------------------------------------------');
      console.log('⚠️  ATENÇÃO: Senha gerada exibida exclusivamente nesta sessão do terminal.');
      console.log('Copie e guarde esta credencial com segurança no seu cofre de senhas:');
      console.log(`Senha: ${password}`);
      console.log('--------------------------------------------------------');
    } else if (wasGenerated && parsed.suppressPasswordOutput) {
      console.log('Senha aleatória de alta entropia gerada e cadastrada com hash seguro scrypt (suprimida da saída por segurança; utilize recuperação por e-mail para definir sua senha).');
    } else {
      console.log('Senha cadastrada com hash seguro scrypt e sal criptográfico individual de 16 bytes (nunca registrada em texto plano).');
    }

    return {
      created,
      generatedPassword: wasGenerated && !parsed.suppressPasswordOutput ? password : null,
    };
  } catch (err: any) {
    console.error(`❌ Falha ao provisionar administrador: ${err.message}`);
    if (!args) process.exit(1);
    throw err;
  } finally {
    if (!args) {
      await storage.close();
    }
  }
}

// Executa se chamado diretamente pela linha de comando
const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runAdminProvisioning().catch(() => process.exit(1));
}
