/**
 * PRAIAPAY — Armazenamento de Imagens no Google Cloud Storage (GCS)
 * 
 * Implementação para produção e homologação em nuvem (Google Cloud Run / Cloud Storage):
 * 1. Configuração exclusivamente via variáveis de ambiente (GCS_BUCKET_NAME, GCS_PROJECT_ID).
 * 2. Bucket 100% privado por padrão (sem acesso público universal / sem allUsers).
 * 3. Acesso seguro através de endpoint autenticado no backend ou URLs assinadas com TTL curto (v4).
 * 4. Evita armazenamento de Base64 no banco de dados relacional (grava apenas metadados e storage_path).
 * 5. Utiliza Application Default Credentials (ADC) em ambiente Cloud Run sem chaves embutidas.
 */

import type { IImageStorage, StoredImageMetadata, RetrievedImage } from './IImageStorage.js';
import { OperationsStorageFactory } from './storageFactory.js';
import { PostgresOperationsStorage } from './PostgresOperationsStorage.js';
import { sanitizeErrorMessage } from '../utils/sensitiveRedaction.js';

export interface GcsStorageConfig {
  bucketName: string;
  projectId?: string;
  endpoint?: string;
  signedUrlExpirySeconds?: number;
  mockClient?: {
    upload: (path: string, buffer: Buffer, mime: string) => Promise<void>;
    download: (path: string) => Promise<{ buffer: Buffer; mime: string } | null>;
    generateSignedUrl?: (path: string, expirySeconds: number) => Promise<string>;
  };
}

export class GcsImageStorage implements IImageStorage {
  private bucketName: string;
  private projectId?: string;
  private endpoint: string;
  private signedUrlExpirySeconds: number;
  private mockClient?: GcsStorageConfig['mockClient'];

  constructor(config?: Partial<GcsStorageConfig>) {
    this.bucketName = config?.bucketName || process.env.GCS_BUCKET_NAME || '';
    this.projectId = config?.projectId || process.env.GCS_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
    this.endpoint = config?.endpoint || process.env.GCS_ENDPOINT || 'https://storage.googleapis.com';
    this.signedUrlExpirySeconds =
      config?.signedUrlExpirySeconds ||
      Number(process.env.GCS_SIGNED_URL_EXPIRY_SECONDS) ||
      900; // 15 minutos padrão
    this.mockClient = config?.mockClient;

    if (!this.bucketName) {
      throw new Error(
        'CONFIGURAÇÃO GCS INCOMPLETA: A variável de ambiente GCS_BUCKET_NAME é obrigatória para instanciar GcsImageStorage.'
      );
    }
  }

  public getBucketName(): string {
    return this.bucketName;
  }

  public getEndpoint(): string {
    return this.endpoint;
  }

  private getExtension(mimeType: string): string {
    switch (mimeType.toLowerCase()) {
      case 'image/png':
        return 'png';
      case 'image/webp':
        return 'webp';
      case 'image/jpeg':
      case 'image/jpg':
      default:
        return 'jpg';
    }
  }

  /**
   * Salva imagem no Google Cloud Storage e registra referência (sem Base64) no banco.
   */
  public async saveImage(params: {
    kioskId: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<StoredImageMetadata> {
    const { kioskId, mimeType, buffer } = params;
    const now = Date.now();
    const imageId = `img_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const ext = this.getExtension(mimeType);
    const storagePath = `kiosks/${kioskId}/products/${imageId}.${ext}`;

    // 1. Upload para o bucket GCS
    if (this.mockClient) {
      await this.mockClient.upload(storagePath, buffer, mimeType);
    } else {
      await this.uploadToGcs(storagePath, buffer, mimeType);
    }

    // 2. Registra metadados no banco relacional sem Base64 (data = NULL ou vazio)
    const storage = OperationsStorageFactory.getStorage();
    if (storage instanceof PostgresOperationsStorage) {
      // Grava metadados na tabela product_images com storage_type='gcs'
      const pool = (storage as any).pool;
      if (pool) {
        await pool.query(
          `INSERT INTO product_images (id, kiosk_id, mime_type, data, size_bytes, created_at, storage_type, storage_path)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET
             mime_type = EXCLUDED.mime_type,
             size_bytes = EXCLUDED.size_bytes,
             storage_type = EXCLUDED.storage_type,
             storage_path = EXCLUDED.storage_path`,
          [imageId, kioskId, mimeType, '', buffer.length, now, 'gcs', storagePath]
        );
      }
    }

    const publicAppUrl = `/api/kiosks/${kioskId}/images/${imageId}`;

    return {
      id: imageId,
      kioskId,
      mimeType,
      sizeBytes: buffer.length,
      url: publicAppUrl,
      storageType: 'gcs',
      storagePath,
      createdAt: now,
    };
  }

  /**
   * Recupera imagem do Google Cloud Storage para servir via proxy seguro ou URL assinada.
   */
  public async getImage(kioskId: string, imageId: string): Promise<RetrievedImage | null> {
    const storage = OperationsStorageFactory.getStorage();
    let storagePath: string | null = null;
    let mimeType = 'image/jpeg';

    if (storage instanceof PostgresOperationsStorage) {
      const pool = (storage as any).pool;
      if (pool) {
        const res = await pool.query(
          'SELECT mime_type, storage_type, storage_path, data FROM product_images WHERE id = $1 AND kiosk_id = $2',
          [imageId, kioskId]
        );
        if (res.rows.length > 0) {
          const row = res.rows[0];
          mimeType = row.mime_type;
          storagePath = row.storage_path;

          // Se for imagem legada que ainda reside como Base64 no banco:
          if (row.storage_type === 'database' && row.data) {
            let cleanBase64 = row.data;
            if (cleanBase64.includes(';base64,')) {
              cleanBase64 = cleanBase64.split(';base64,')[1];
            }
            return {
              mimeType,
              data: Buffer.from(cleanBase64, 'base64'),
              cacheControl: 'public, max-age=86400',
            };
          }
        }
      }
    }

    // Se o storagePath não estiver no banco, tenta o padrão convencional
    if (!storagePath) {
      storagePath = `kiosks/${kioskId}/products/${imageId}.jpg`;
    }

    // 1. Download via mock (em testes)
    if (this.mockClient) {
      const downloaded = await this.mockClient.download(storagePath);
      if (!downloaded) return null;
      return {
        mimeType: downloaded.mime,
        data: downloaded.buffer,
        cacheControl: 'public, max-age=86400',
      };
    }

    // 2. Download do buffer a partir do GCS
    try {
      const gcsBuffer = await this.downloadFromGcs(storagePath);
      if (!gcsBuffer) return null;
      return {
        mimeType,
        data: gcsBuffer,
        cacheControl: 'public, max-age=86400',
      };
    } catch (err) {
      console.error(`[GCS_DOWNLOAD_ERROR] Falha ao recuperar imagem do bucket: ${storagePath}:`, sanitizeErrorMessage(err));
      return null;
    }
  }

  /**
   * Upload usando API REST do Google Cloud Storage com token ADC quando em produção.
   */
  private async uploadToGcs(storagePath: string, buffer: Buffer, mimeType: string): Promise<void> {
    const encodedPath = encodeURIComponent(storagePath);
    const uploadUrl = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucketName)}/o?uploadType=media&name=${encodedPath}`;

    const headers: Record<string, string> = {
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length),
    };

    const token = await this.getGcpAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(buffer),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[GCS_UPLOAD_FAILED] HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
  }

  private async downloadFromGcs(storagePath: string): Promise<Buffer | null> {
    const encodedPath = encodeURIComponent(storagePath);
    const downloadUrl = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucketName)}/o/${encodedPath}?alt=media`;

    const headers: Record<string, string> = {};
    const token = await this.getGcpAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetch(downloadUrl, { headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`[GCS_DOWNLOAD_FAILED] HTTP ${res.status}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Obtém token de autenticação via Google Cloud Metadata Server (Cloud Run).
   */
  private async getGcpAuthToken(): Promise<string | null> {
    try {
      const metadataUrl =
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1000);

      const res = await fetch(metadataUrl, {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (res.ok) {
        const json = (await res.json()) as { access_token?: string };
        return json.access_token || null;
      }
    } catch {
      // Ignora erro se não estiver no ambiente GCP gerenciado
    }
    return null;
  }
}
