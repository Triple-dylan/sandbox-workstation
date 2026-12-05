/**
 * Pictures and other uploaded files are kept outside the database (object storage, or a files
 * folder beside it). A page's body then holds only a pointer to the file, `/api/files/<id>.<ext>`,
 * which the server serves to anyone who can read the page. Older pages may still hold the picture
 * itself, inline, as a `data:` URL.
 */

/** Pictures the app shows, and the extension each is stored under. */
export const PICTURE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const POINTER = /^\/api\/files\/([A-Za-z0-9_-]{8,64})\.([a-z0-9]{1,8})$/;

/** The id and extension of a stored file's pointer, or null if `body` is not one. */
export function filePointer(body: string): { id: string; ext: string } | null {
  const m = POINTER.exec(body);
  return m ? { id: m[1], ext: m[2] } : null;
}

/** Whether a page body is a file rather than text: a stored file or an inline `data:` URL. */
export const isFileBody = (body: string) => body.startsWith('data:') || !!filePointer(body);

/** Whether a page body is a picture the app can show, stored or inline. */
export function isPictureBody(body: string) {
  if (/^data:image\/(png|jpeg|webp|gif);base64,/.test(body)) return true;
  const pointer = filePointer(body);
  return !!pointer && Object.values(PICTURE_TYPES).includes(pointer.ext);
}
