const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_PREPARED_BYTES = 2 * 1024 * 1024;
const MAX_EDGE = 1600;

export class PhotoPreparationError extends Error {}

function bounded<T>(operation: Promise<T>, message: string, milliseconds = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([operation, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new PhotoPreparationError(message)), milliseconds); })]).finally(() => clearTimeout(timer));
}

function imageMime(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG' && bytes[4] === 13 && bytes[5] === 10) return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && /heic|heix|hevc|hevx|mif1|msf1/.test(ascii(8, 48))) return 'image/heic';
  return null;
}

/** Always produce a browser-readable, bounded JPEG. Never pass an undecoded original through. */
export async function preparePhoto(file: File): Promise<File> {
  if (!file.size) throw new PhotoPreparationError('This photo is empty. Take another photo or choose one from Photos.');
  if (file.size > MAX_SOURCE_BYTES) throw new PhotoPreparationError('This photo is too large to prepare on your phone. Take a standard photo without RAW, or choose one below 20 MB.');
  const header = await bounded(file.slice(0, 64).arrayBuffer(), 'The photo could not be read. Keep Safari open and choose the photo again.');
  const mime = imageMime(new Uint8Array(header));
  if (!mime) throw new PhotoPreparationError('Choose a JPEG, PNG, WebP or HEIC photo of the room. This file is not a supported photo.');
  // Browsers can omit or generalize the native camera MIME. The validated signature
  // supplies a decoding hint; the actual image still has to decode successfully.
  const url = URL.createObjectURL(new Blob([file], { type: mime }));
  const image = new Image();
  const canvas = document.createElement('canvas');
  try {
    image.decoding = 'async';
    await bounded(new Promise<void>((resolve, reject) => {
      image.onload = () => image.naturalWidth && image.naturalHeight ? resolve() : reject(new PhotoPreparationError('This photo has no readable image. Choose another photo.'));
      image.onerror = () => reject(new PhotoPreparationError(mime === 'image/heic' ? 'Safari could not open this HEIC photo. Try a new camera photo or a JPEG from Photos. For future photos, iPhone Settings → Camera → Formats → Most Compatible can help.' : 'This photo could not be opened. Take another photo or choose a different one from Photos.'));
      image.src = url;
    }), 'Preparing this photo took too long. Keep Safari open, then try another photo.');
    const scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new PhotoPreparationError('Your phone could not prepare this photo. Close unused tabs and try again, or choose a smaller photo.');
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encode = (quality: number) => bounded(new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob && blob.size && blob.type === 'image/jpeg' ? resolve(blob) : reject(new PhotoPreparationError('The photo could not be prepared for upload. Choose another photo and try again.')), 'image/jpeg', quality);
    }), 'Preparing this photo took too long. Try another photo.');
    let blob = await encode(0.82);
    if (blob.size > 1024 * 1024) blob = await encode(0.65);
    if (blob.size > MAX_PREPARED_BYTES) throw new PhotoPreparationError('This photo is still too large to upload. Choose a smaller photo or take a standard camera photo.');
    return new File([blob], 'room-photo.jpg', { type: 'image/jpeg' });
  } finally {
    image.onload = null; image.onerror = null; image.src = '';
    URL.revokeObjectURL(url); canvas.width = 1; canvas.height = 1;
  }
}
