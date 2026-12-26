/**
 * Whether a picture in an answer or a document may load as soon as it is shown. Loading one from the web tells its
 * server whatever the address carries, and a text can be talked into putting the conversation there.
 */
export function loadsByItself(src: string): boolean {
  if (/^\s*(?:data:image\/|blob:)/i.test(src)) return true;
  try {
    // Parsed as a browser would: "//host", "/\\host" and stray spaces lead outside too.
    const u = new URL(src, "http://here.invalid");
    return u.protocol === "http:" && u.host === "here.invalid";
  } catch {
    return false;
  }
}
