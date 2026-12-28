import type { SessionDetail } from '@hermit/protocol';
import { collectImageUrls } from '@hermit/export/meta';
import type { ExportFormat, ExportRenderOptions } from '@hermit/export';
import { serverAssetUrl } from '../serverBase';

/**
 * Map each attachment URL in the transcript to the absolute URL the exporter
 * should fetch. The map itself stays keyed by the transcript URL so the
 * renderer keeps matching relative/signed URLs without rewriting the detail.
 */
export function resolveExportImageUrls(detail: Pick<SessionDetail, 'items'>): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const url of collectImageUrls(detail)) {
    if (url) resolved[url] = serverAssetUrl(url);
  }
  return resolved;
}

/** Worker-side lookup: fetch the absolute URL when supplied, else the original. */
export function exportImageFetchUrl(originalUrl: string, imageUrls?: Record<string, string>): string {
  return imageUrls?.[originalUrl] ?? originalUrl;
}

export interface ExportWorkerRequest {
  id: number;
  detail: SessionDetail;
  format: ExportFormat;
  options: ExportRenderOptions;
  token?: string;
  /** Absolute server URLs keyed by the transcript's original image URL. */
  imageUrls?: Record<string, string>;
}

/** Build the worker message without rewriting the transcript's relative URLs. */
export function buildExportWorkerRequest(input: {
  id: number;
  detail: SessionDetail;
  format: ExportFormat;
  options: ExportRenderOptions;
  token?: string;
}): ExportWorkerRequest {
  const imageUrls = resolveExportImageUrls(input.detail);
  return {
    id: input.id,
    detail: input.detail,
    format: input.format,
    options: input.options,
    ...(input.token !== undefined ? { token: input.token } : {}),
    ...(Object.keys(imageUrls).length > 0 ? { imageUrls } : {}),
  };
}
