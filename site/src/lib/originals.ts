import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { slugify } from './obsidian';

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i;
export const originalsBase = `${config.basePath}/originals`;
export const contentType = (name: string) => CONTENT_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

const names = new Map<string, string>();

export function originalName(file: string): string {
  let name = names.get(file);
  if (!name) {
    const ext = path.extname(file).toLowerCase();
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    name = `${slugify(path.basename(file, ext)) || 'image'}-${hash}${ext}`;
    names.set(file, name);
  }
  return name;
}

export const originalUrl = (file: string) => `${originalsBase}/${originalName(file)}`;
