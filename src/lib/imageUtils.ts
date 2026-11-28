export const MAX_SAFE_IMAGE_URL_LENGTH = 80000;

export const SAFE_IMAGE_URL_REGEX =
  /^(https:\/\/[^\s]+|\/[^\s]+|data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+)$/;

export function isValidSafeImageUrl(rawUrl: string, allowEmpty = false): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return allowEmpty;
  if (trimmed.length > MAX_SAFE_IMAGE_URL_LENGTH) return false;
  return SAFE_IMAGE_URL_REGEX.test(trimmed);
}

export function sanitizeSafeImageUrl(
  rawUrl: string | undefined,
  fallback = '',
  maxLength = MAX_SAFE_IMAGE_URL_LENGTH
): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return fallback;
  if (trimmed.length <= maxLength && SAFE_IMAGE_URL_REGEX.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

export async function prepareProductImageBlob(
  file: File
): Promise<{ blob: Blob; contentType: 'image/jpeg' | 'image/png' | 'image/webp' }> {
  const allowedTypes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
  const normalizedType = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
  if (!allowedTypes.has(file.type)) {
    throw new Error('Formato no compatible. Selecciona una imagen JPG, PNG o WebP.');
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error('La imagen supera los 12 MB permitidos.');
  }

  const shouldKeepOriginal =
    file.size <= 512 * 1024 &&
    (normalizedType === 'image/jpeg' ||
      normalizedType === 'image/png' ||
      normalizedType === 'image/webp');

  if (shouldKeepOriginal) {
    return {
      blob: file,
      contentType: normalizedType as 'image/jpeg' | 'image/png' | 'image/webp',
    };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
      el.src = objectUrl;
    });

    const maxSide = 1200;
    const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
    const targetWidth = Math.max(1, Math.round(img.width * scale));
    const targetHeight = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (file.size <= 4 * 1024 * 1024) {
        return {
          blob: file,
          contentType: normalizedType as 'image/jpeg' | 'image/png' | 'image/webp',
        };
      }
      throw new Error('No se pudo procesar la imagen en este navegador.');
    }
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

    const outputType: 'image/webp' | 'image/jpeg' =
      normalizedType === 'image/png' ? 'image/webp' : 'image/jpeg';
    const compressed = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), outputType, 0.86)
    );
    if (!compressed || compressed.size > 4 * 1024 * 1024) {
      throw new Error('La imagen comprimida sigue superando los 4 MB.');
    }
    return {
      blob: compressed,
      contentType: compressed.type === 'image/webp' ? 'image/webp' : 'image/jpeg',
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function compressImageFileToDataUrl(
  file: File,
  options?: { maxSide?: number; maxDataUrlLength?: number }
): Promise<string> {
  const allowedTypes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
  if (!allowedTypes.has(file.type)) {
    throw new Error('Formato no compatible. Selecciona una imagen JPG, PNG o WebP.');
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error('La imagen supera los 12 MB permitidos.');
  }

  const initialSide = options?.maxSide ?? 320;
  const maxLen = options?.maxDataUrlLength ?? 65000;
  const objectUrl = URL.createObjectURL(file);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
      el.src = objectUrl;
    });

    const sideSteps = [
      initialSide,
      Math.max(120, Math.round(initialSide * 0.78)),
      Math.max(96, Math.round(initialSide * 0.56)),
      96,
    ];
    const qualitySteps = [0.84, 0.72, 0.58, 0.44, 0.34];
    const formats: Array<'image/webp' | 'image/jpeg'> = ['image/webp', 'image/jpeg'];

    for (const maxDim of sideSteps) {
      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const targetWidth = Math.max(1, Math.round(img.width * scale));
      const targetHeight = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('No se pudo procesar la imagen en este navegador.');
      }

      for (const fmt of formats) {
        ctx.clearRect(0, 0, targetWidth, targetHeight);
        if (fmt === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetWidth, targetHeight);
        }
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

        for (const q of qualitySteps) {
          const dataUrl = canvas.toDataURL(fmt, q);
          if (
            dataUrl.startsWith(`data:${fmt};base64,`) &&
            dataUrl.length <= maxLen &&
            SAFE_IMAGE_URL_REGEX.test(dataUrl)
          ) {
            return dataUrl;
          }
        }
      }
    }

    throw new Error(
      'La imagen es demasiado pesada incluso tras comprimirla. Prueba con una imagen más liviana.'
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
