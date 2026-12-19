/**
 * PRAIAPAY — Script Administrativo de Provisionamento Seguro de Operadores
 * 
 * Uso exclusivo em ambiente administrativo (linha de comando / container Cloud Run):
 *   npx tsx src/server/scripts/provisionOperator.ts --kioskId=<kioskId> --username=<username> [--password=<senha>] [--role=proprietario|gerente|atendente] [--name=<nome>]
 * 
 * Regras de Segurança:
 * 1. Execução restrita ao console do servidor (nunca exposto em rota pública HTTP).
 * 2. Se a senha não for fornecida, gera uma credencial de alta entropia (base64url).
 * 3. Validação estrita de política de senhas fortes.
 * 4. Armazena exclusivamente o hash scrypt com sal criptográfico individual de 16 bytes.
 */

import crypto from 'node:crypto';
import { OperationsStorageFactory } from '../storage/storageFactory.js';
import { validatePasswordStrength } from '../storage/cryptoUtils.js';

interface CliArgs {
  kioskId?: string;
  username?: string;
  password?: string;
  role?: 'proprietario' | 'gerente' | 'atendente';
  name?: string;
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const result: CliArgs = {};

  for (const arg of args) {
    if (arg.startsWith('--kioskId=')) {
      result.kioskId = arg.slice(10).trim();
    } else if (arg.startsWith('--username=')) {
      result.username = arg.slice(11).trim().toLowerCase();
    } else if (arg.startsWith('--password=')) {
      result.password = arg.slice(11).trim();
    } else if (arg.startsWith('--role=')) {
      const r = arg.slice(7).trim().toLowerCase();
      if (r === 'proprietario' || r === 'gerente' || r === 'atendente') {
        result.role = r;
      }
    } else if (arg.startsWith('--name=')) {
      result.name = arg.slice(7).trim();
    }
  }

  return result;
}

function generateHighEntropyPassword(): string {
  // Gera senha forte de 20 caracteres com letras maiúsculas, minúsculas, números e caracteres especiais
  const randomPart = crypto.randomBytes(12).toString('base64url');
  return `Pr@ia#${randomPart}!9`;
}

async function run() {
  const parsed = parseArgs();

  if (!parsed.kioskId || !parsed.username) {
    console.error('❌ Parâmetros obrigatórios ausentes.');
    console.error('Uso: npx tsx src/server/scripts/provisionOperator.ts --kioskId=<kioskId> --username=<username> [--password=<senha>] [--role=proprietario] [--name=<nome>]');
    process.exit(1);
  }

  const role = parsed.role || 'proprietario';
  const name = parsed.name || (role === 'proprietario' ? 'Proprietário Oficial' : 'Operador');
  const wasGenerated = !parsed.password;
  const password = parsed.password || generateHighEntropyPassword();

  const strength = validatePasswordStrength(password);
  if (!strength.valid) {
    console.error(`❌ Senha rejeitada pela política de segurança: ${strength.reason}`);
    process.exit(1);
  }

  const storage = OperationsStorageFactory.getStorage();

  try {
    if (!storage.createOperatorAccount) {
      throw new Error('O adaptador de armazenamento selecionado não suporta createOperatorAccount.');
    }

    const created = await storage.createOperatorAccount({
      kioskId: parsed.kioskId,
      username: parsed.username,
      password,
      role,
      name,
    });

    console.log('========================================================');
    console.log('✅ OPERADOR PROVISIONADO COM SUCESSO');
    console.log('========================================================');
    console.log(`ID:           ${created.id}`);
    console.log(`Quiosque:     ${created.kioskId}`);
    console.log(`Usuário:      ${created.username}`);
    console.log(`Função:       ${created.role}`);
    console.log(`Nome:         ${created.name}`);

    if (wasGenerated) {
      console.log('--------------------------------------------------------');
      console.log('⚠️  ATENÇÃO: Senha gerada de uso único exibida apenas nesta sessão do terminal.');
      console.log('Copie e guarde esta credencial com segurança no seu cofre de senhas:');
      console.log(`Senha: ${password}`);
      console.log('--------------------------------------------------------');
    } else {
      console.log('Senha cadastrada com hash seguro scrypt e sal criptográfico individual.');
    }

    await storage.close();
    process.exit(0);
  } catch (err: any) {
    console.error(`❌ Falha ao provisionar operador: ${err.message}`);
    await storage.close();
    process.exit(1);
  }
}

// Executa se chamado diretamente
if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}

export { run as provisionOperatorCli };
