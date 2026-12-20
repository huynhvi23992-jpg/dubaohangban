import { CopyObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { APP_CONFIG, AppConfig } from '../config/config';

@Injectable()
export class StorageService {
  readonly bucket: string;
  private readonly s3: S3Client;
  /** Signs browser download links; differs from `s3` when the internal endpoint is not reachable by users. */
  private readonly signer: S3Client;

  constructor(@Inject(APP_CONFIG) cfg: AppConfig) {
    this.bucket = cfg.S3_BUCKET;
    const base = {
      region: cfg.S3_REGION,
      forcePathStyle: cfg.S3_FORCE_PATH_STYLE,
      credentials: cfg.S3_ACCESS_KEY_ID && cfg.S3_SECRET_ACCESS_KEY ? { accessKeyId: cfg.S3_ACCESS_KEY_ID, secretAccessKey: cfg.S3_SECRET_ACCESS_KEY } : undefined,
    };
    this.s3 = new S3Client({ ...base, endpoint: cfg.S3_ENDPOINT });
    this.signer = cfg.S3_PUBLIC_ENDPOINT ? new S3Client({ ...base, endpoint: cfg.S3_PUBLIC_ENDPOINT }) : this.s3;
  }

  uri(key: string): string {
    return `s3://${this.bucket}/${key}`;
  }

  keyFromUri(uri: string): string {
    const prefix = `s3://${this.bucket}/`;
    if (!uri.startsWith(prefix)) throw new Error('URI ngoài bucket của hệ thống');
    return uri.slice(prefix.length);
  }

  /** Streams a local file to S3 and returns its sha256 + size. */
  async putFile(key: string, path: string, contentType: string): Promise<{ sha256: string; sizeBytes: number }> {
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      createReadStream(path).on('data', (c) => hash.update(c)).on('end', () => resolve()).on('error', reject);
    });
    const { size } = await stat(path);
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: createReadStream(path), ContentType: contentType, ContentLength: size, ServerSideEncryption: 'AES256' }));
    return { sha256: hash.digest('hex'), sizeBytes: size };
  }

  async putBuffer(key: string, body: Buffer, contentType: string): Promise<{ sha256: string; sizeBytes: number }> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: 'AES256' }));
    return { sha256: createHash('sha256').update(body).digest('hex'), sizeBytes: body.length };
  }

  async getText(key: string, maxBytes = 2_000_000): Promise<string> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${maxBytes - 1}` }));
    return (await out.Body?.transformToString('utf-8')) ?? '';
  }

  async copy(sourceBucketKey: string, destKey: string): Promise<void> {
    await this.s3.send(new CopyObjectCommand({ Bucket: this.bucket, Key: destKey, CopySource: encodeURI(sourceBucketKey) }));
  }

  /** Short-lived download link; callers must audit the access. */
  presignedGet(key: string, filename: string, expiresIn = 300): Promise<string> {
    const safe = filename.replace(/[^\w.\-]+/g, '_');
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: `attachment; filename="${safe}"` }), { expiresIn });
  }

  async ping(): Promise<boolean> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }
}

@Global()
@Module({ providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
