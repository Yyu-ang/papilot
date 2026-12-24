import type { Attachment } from '../shared.ts';

export const FILE_CARDS_FOLD_AT = 4;

export type ImageCollageLayout = 'single' | 'pair' | 'trio' | 'grid';

export function isImageAttachment(file: Pick<Attachment, 'mime'>): boolean {
  return typeof file.mime === 'string' && file.mime.toLowerCase().startsWith('image/');
}

export function partitionAttachments<T extends Pick<Attachment, 'mime'>>(files: readonly T[]): { images: T[]; others: T[] } {
  const images: T[] = [];
  const others: T[] = [];
  for (const file of files) {
    if (isImageAttachment(file)) images.push(file);
    else others.push(file);
  }
  return { images, others };
}

export function visibleFileAttachments<T>(files: readonly T[], expanded: boolean): { shown: readonly T[]; hiddenCount: number; foldable: boolean } {
  const foldable = files.length > FILE_CARDS_FOLD_AT;
  const shown = foldable && !expanded ? files.slice(0, FILE_CARDS_FOLD_AT - 1) : files;
  return { shown, hiddenCount: files.length - shown.length, foldable };
}

export function imageCollageLayout(count: number): ImageCollageLayout {
  if (count <= 1) return 'single';
  if (count === 2) return 'pair';
  if (count === 3) return 'trio';
  return 'grid';
}
