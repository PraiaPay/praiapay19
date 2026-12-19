/**
 * PRAIAPAY — Armazenamento de Imagens em Banco de Dados (Desenvolvimento / Fallback)
 * 
 * Mantém total retrocompatibilidade com o armazenamento atual em SQLite / PostgreSQL.
 */

import type { IImageStorage, StoredImageMetadata, RetrievedImage } from './IImageStorage.js';
import { OperationsStorageFactory } from './storageFactory.js';

export class DatabaseImageStorage implements IImageStorage {
  public async saveImage(params: {
    kioskId: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<StoredImageMetadata> {
    const { kioskId, mimeType, buffer } = params;
    const base64Data = buffer.toString('base64');
    const storage = OperationsStorageFactory.getStorage();

    const saved = await storage.saveProductImage(kioskId, mimeType, base64Data, buffer.length);
    const now = Date.now();

    return {
      id: saved.id,
      kioskId,
      mimeType,
      sizeBytes: buffer.length,
      url: saved.url,
      storageType: 'database',
      createdAt: now,
    };
  }

  public async getImage(kioskId: string, imageId: string): Promise<RetrievedImage | null> {
    const storage = OperationsStorageFactory.getStorage();
    const img = await storage.getProductImage(kioskId, imageId);
    if (!img) {
      return null;
    }

    let cleanBase64 = img.data;
    if (cleanBase64.includes(';base64,')) {
      cleanBase64 = cleanBase64.split(';base64,')[1];
    }
    const buffer = Buffer.from(cleanBase64, 'base64');

    return {
      mimeType: img.mimeType,
      data: buffer,
      cacheControl: 'public, max-age=86400',
    };
  }

  public async deleteImage(): Promise<boolean> {
    return true;
  }
}
