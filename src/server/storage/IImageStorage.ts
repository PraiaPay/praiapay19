/**
 * PRAIAPAY — Interface de Armazenamento de Imagens
 * 
 * Desacopla o armazenamento de imagens do banco de dados relacional:
 * - Em desenvolvimento / fallback: `DatabaseImageStorage` (persistido em SQLite/PostgreSQL como Base64).
 * - Em produção em nuvem: `GcsImageStorage` (persistido em bucket privado no Google Cloud Storage com URLs assinadas ou proxy seguro).
 */

export interface StoredImageMetadata {
  id: string;
  kioskId: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  storageType: 'database' | 'gcs' | 'local';
  storagePath?: string;
  createdAt: number;
}

export interface RetrievedImage {
  mimeType: string;
  data?: Buffer;
  redirectUrl?: string;
  cacheControl?: string;
}

export interface IImageStorage {
  /**
   * Salva imagem no meio de armazenamento apropriado (Banco ou Cloud Storage).
   */
  saveImage(params: {
    kioskId: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<StoredImageMetadata>;

  /**
   * Recupera imagem para entrega HTTP segura.
   */
  getImage(kioskId: string, imageId: string): Promise<RetrievedImage | null>;

  /**
   * Exclui imagem do meio de armazenamento (opcional).
   */
  deleteImage?(kioskId: string, imageId: string): Promise<boolean>;
}
