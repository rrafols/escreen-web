// Shrinks photos before upload (long side 2000 px, JPEG), keeping the repo small;
// the frames Action crops them to 800x480 afterwards. Browsers apply the EXIF
// orientation when drawing an <img>, and iPhones hand HEIC photos to web pages
// as JPEG (or decode HEIC themselves), so any photo from the library works.

export const MAX_PIXELS = 2000;
export const QUALITY = 0.85;

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`${file.name || 'That photo'} couldn't be read.`));
    };
    img.src = url;
  });
}

export async function shrink(file) {
  const { img, url } = await loadImage(file);
  try {
    const w = img.naturalWidth, h = img.naturalHeight;
    const scale = Math.min(1, MAX_PIXELS / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', QUALITY));
    if (!blob) throw new Error(`${file.name || 'That photo'} couldn't be converted.`);
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 2026-12-12-153000-ab12.jpg (local time; date-named so the newest sort first) */
export function newName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const rand = [...crypto.getRandomValues(new Uint8Array(2))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${rand}.jpg`;
}
