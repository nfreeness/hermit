import { t } from '@lingui/core/macro';
import { serverAssetUrl } from '../serverBase';

export class ImageCopyError extends Error {}

/** Fetch an image through the server base before copying or re-encoding it. */
export async function fetchImageBlob(source: string, fetchImpl: typeof fetch = fetch): Promise<Blob> {
  const response = await fetchImpl(serverAssetUrl(source));
  if (!response.ok) throw new ImageCopyError(t`图片读取失败，请另存为`);
  return response.blob();
}
