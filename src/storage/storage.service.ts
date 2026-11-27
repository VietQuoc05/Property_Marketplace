import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import sharp from 'sharp';

@Injectable()
export class StorageService {
  private readonly s3Client: S3Client;
  private readonly bucket: string;
  private readonly endpoint: string;

  constructor(private readonly configService: ConfigService) {
    this.bucket = (
      this.configService.get<string>('STORAGE_BUCKET') ||
      this.configService.get<string>('MINIO_BUCKET') ||
      'rent-finder'
    ).trim();

    const storageEndpoint = this.configService.get<string>('STORAGE_ENDPOINT')?.trim();
    let rawEndpoint = storageEndpoint
      ? storageEndpoint.replace(/\/+$/, '')
      : `http://${this.configService.get('MINIO_ENDPOINT') || 'localhost'}:${this.configService.get('MINIO_PORT') || 9000}`;

    // Prevent double bucket in path when forcePathStyle is true
    if (rawEndpoint.endsWith(`/${this.bucket}`)) {
      rawEndpoint = rawEndpoint.slice(0, -(this.bucket.length + 1));
    }
    this.endpoint = rawEndpoint;

    const region = (
      this.configService.get<string>('STORAGE_REGION') || 'auto'
    ).trim();

    const accessKeyId = (
      this.configService.get<string>('STORAGE_ACCESS_KEY') ||
      this.configService.get<string>('MINIO_ACCESS_KEY') ||
      ''
    ).trim();

    const secretAccessKey = (
      this.configService.get<string>('STORAGE_SECRET_KEY') ||
      this.configService.get<string>('MINIO_SECRET_KEY') ||
      ''
    ).trim();

    this.s3Client = new S3Client({
      region,
      endpoint: this.endpoint,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async optimizeImage(
    buffer: Buffer,
    maxWidth = 1200,
    maxHeight = 1200,
    quality = 80,
  ): Promise<{ buffer: Buffer; contentType: string; extension: string }> {
    try {
      const optimizedBuffer = await sharp(buffer)
        .rotate()
        .resize({
          width: maxWidth,
          height: maxHeight,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality })
        .toBuffer();

      return {
        buffer: optimizedBuffer,
        contentType: 'image/webp',
        extension: 'webp',
      };
    } catch {
      return {
        buffer,
        contentType: 'application/octet-stream',
        extension: 'bin',
      };
    }
  }

  async uploadFile(
    fileName: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<string> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: fileName,
        Body: buffer,
        ContentType: contentType,
      });

      await this.s3Client.send(command);

      return this.getPublicUrl(fileName);
    } catch (error: any) {
      const errCode = error?.Code || error?.code || error?.name || 'UnknownError';
      const httpStatus = error?.$metadata?.httpStatusCode || '';
      console.error(
        `[StorageService Error] Upload failed for ${fileName} to bucket "${this.bucket}" (endpoint="${this.endpoint}", code=${errCode}, status=${httpStatus}):`,
        error,
      );
      throw new InternalServerErrorException(
        `Storage upload error [${errCode}${httpStatus ? `/${httpStatus}` : ''}] (bucket="${this.bucket}", endpoint="${this.endpoint}"): ${error?.message || 'Check storage credentials and bucket configuration'}`,
      );
    }
  }

  async uploadAvatar(file: Express.Multer.File): Promise<string> {
    const { buffer, contentType, extension } = await this.optimizeImage(
      file.buffer,
      300,
      300,
      80,
    );
    const fileName = `users/${randomUUID()}.${extension}`;

    return this.uploadFile(fileName, buffer, contentType);
  }

  async uploadListingImage(file: Express.Multer.File): Promise<string> {
    const { buffer, contentType, extension } = await this.optimizeImage(
      file.buffer,
      1200,
      1200,
      80,
    );
    const baseName =
      file.originalname.substring(0, file.originalname.lastIndexOf('.')) ||
      file.originalname;
    const cleanName = baseName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `listings/${randomUUID()}-${cleanName}.${extension}`;

    return this.uploadFile(fileName, buffer, contentType);
  }

  async uploadMessageAttachment(file: Express.Multer.File): Promise<string> {
    const isImage =
      file.mimetype?.startsWith('image/') &&
      !file.mimetype.includes('svg+xml') &&
      !file.mimetype.includes('gif');

    if (isImage) {
      const { buffer, contentType, extension } = await this.optimizeImage(
        file.buffer,
        1200,
        1200,
        80,
      );

      if (extension === 'webp') {
        const baseName =
          file.originalname.substring(0, file.originalname.lastIndexOf('.')) ||
          file.originalname;
        const cleanName = baseName.replace(/[^a-zA-Z0-9_-]/g, '_');
        const fileName = `messages/${randomUUID()}-${cleanName}.${extension}`;

        return this.uploadFile(fileName, buffer, contentType);
      }
    }

    const fileName = `messages/${randomUUID()}-${file.originalname}`;
    return this.uploadFile(fileName, file.buffer, file.mimetype);
  }

  getPublicUrl(fileName: string): string {
    const publicBaseUrl = this.configService.get<string>('STORAGE_PUBLIC_URL');
    if (publicBaseUrl) {
      return `${publicBaseUrl.replace(/\/+$/, '')}/${fileName}`;
    }

    return `http://${this.configService.get(
      'MINIO_ENDPOINT',
    )}:${this.configService.get('MINIO_PORT')}/${this.bucket}/${fileName}`;
  }
}
