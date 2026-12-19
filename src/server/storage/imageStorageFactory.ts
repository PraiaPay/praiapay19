/**
 * PRAIAPAY — Fábrica de Armazenamento de Imagens
 * 
 * Seleciona a estratégia de armazenamento com base nas variáveis de ambiente:
 * - Se GCS_BUCKET_NAME estiver definido: utiliza GcsImageStorage (bucket privado no GCS).
 * - Caso contrário (desenvolvimento/testes): utiliza DatabaseImageStorage (Base64 no banco).
 * - Em produção sem GCS_BUCKET_NAME: emite alerta explícito e utiliza DatabaseImageStorage
 *   como contingência para evitar perda silenciosa de uploads de cardápio.
 */

import type { IImageStorage } from './IImageStorage.js';
import { DatabaseImageStorage } from './DatabaseImageStorage.js';
import { GcsImageStorage } from './GcsImageStorage.js';

class ImageStorageFactory {
  private static instance: IImageStorage | null = null;

  public static getStorage(): IImageStorage {
    if (this.instance) {
      return this.instance;
    }

    const bucketName = process.env.GCS_BUCKET_NAME?.trim();
    const isProduction = process.env.NODE_ENV === 'production';

    if (bucketName) {
      this.instance = new GcsImageStorage({ bucketName });
      return this.instance;
    }

    if (isProduction) {
      console.warn(
        '[IMAGE_STORAGE] AVISO OPERACIONAL: A variável de ambiente GCS_BUCKET_NAME não foi definida em produção. ' +
        'O sistema utilizará temporariamente o DatabaseImageStorage como contingência para que nenhuma imagem seja descartada. ' +
        'Configure GCS_BUCKET_NAME para desacoplar as imagens do banco de dados relacional.'
      );
    }

    this.instance = new DatabaseImageStorage();
    return this.instance;
  }

  public static setStorage(storage: IImageStorage | null): void {
    this.instance = storage;
  }

  public static resetInstance(): void {
    this.instance = null;
  }
}

export const imageStorage = ImageStorageFactory.getStorage();
export { ImageStorageFactory };
