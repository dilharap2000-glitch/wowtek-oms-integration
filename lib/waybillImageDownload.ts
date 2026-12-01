'use client';

export interface DownloadWaybillImageResult {
  ok: boolean;
  filename?: string;
  contentType?: string;
  error?: string;
}

function wrapLines(text: string, maxChars: number): string[] {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxChars) {
      current = `${current} ${w}`;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

/**
 * Downloads a booked Trans Express dispatch waybill as a high-DPI PNG image
 * (1200x1800 for 4x6 thermal, 1588x2246 for A4) rendered from the authoritative
 * vector waybill endpoint `/api/waybills/label?output=svg`.
 */
export async function downloadWaybillAsImage(params: {
  lookupId: string;
  trackingNumber: string;
  format?: '4x6' | 'a4';
}): Promise<DownloadWaybillImageResult> {
  const format = params.format === 'a4' ? 'a4' : '4x6';
  const safeTracking =
    String(params.trackingNumber || params.lookupId || 'waybill')
      .trim()
      .replace(/[^A-Za-z0-9_-]/g, '') || 'waybill';

  try {
    const res = await fetch(
      `/api/waybills/label?id=${encodeURIComponent(params.lookupId)}&format=${format}&output=svg`
    );

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      return {
        ok: false,
        error: errData?.error || `Failed to generate ${format.toUpperCase()} waybill image.`,
      };
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();

    if (contentType.includes('image/png')) {
      const blob = await res.blob();
      const filename = `WOWTEK-Waybill-${safeTracking}-${format}.png`;
      triggerBlobDownload(blob, filename);
      return { ok: true, filename, contentType };
    }

    if (contentType.includes('image/jpeg') || contentType.includes('image/webp')) {
      const ext = contentType.includes('webp') ? 'webp' : 'jpg';
      const blob = await res.blob();
      const filename = `WOWTEK-Waybill-${safeTracking}-${format}.${ext}`;
      triggerBlobDownload(blob, filename);
      return { ok: true, filename, contentType };
    }

    if (contentType.includes('application/pdf')) {
      const blob = await res.blob();
      const filename = `TransExpress-Waybill-${safeTracking}.pdf`;
      triggerBlobDownload(blob, filename);
      return { ok: true, filename, contentType };
    }

    const svgText = await res.text();
    const targetWidth = format === 'a4' ? 1588 : 1200;
    const targetHeight = format === 'a4' ? 2246 : 1800;

    try {
      const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);

      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        const img = new window.Image();
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              URL.revokeObjectURL(svgUrl);
              reject(new Error('Canvas 2D context unavailable'));
              return;
            }
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, targetWidth, targetHeight);
            ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
            URL.revokeObjectURL(svgUrl);
            canvas.toBlob(
              (out) => {
                if (out) resolve(out);
                else reject(new Error('Failed to encode PNG'));
              },
              'image/png',
              1.0
            );
          } catch (e) {
            URL.revokeObjectURL(svgUrl);
            reject(e);
          }
        };
        img.onerror = () => {
          URL.revokeObjectURL(svgUrl);
          reject(new Error('Failed to decode waybill SVG'));
        };
        img.src = svgUrl;
      });

      const filename = `WOWTEK-Waybill-${safeTracking}-${format}.png`;
      triggerBlobDownload(pngBlob, filename);
      return { ok: true, filename, contentType: 'image/png' };
    } catch {
      const fallbackSvgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const filename = `WOWTEK-Waybill-${safeTracking}-${format}.svg`;
      triggerBlobDownload(fallbackSvgBlob, filename);
      return { ok: true, filename, contentType: 'image/svg+xml' };
    }
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Waybill image download failed.',
    };
  }
}

export { wrapLines };
