/** Without the marks that turn the direction of text around, which can make "exe.txt" of "txt.exe" and any address look like another. */
export const unturned = (s: string) => s.replace(/[\u202a-\u202e\u2066-\u2069]/g, '');

/** A name a stranger gave a file, made into one that is safe to write on any system. This is the name to judge a file by: Windows ignores dots and spaces at the end. */
export const fileName = (n: string) => (n.replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+|(?<![. ])[. ]+$/g, '') || 'attachment').slice(-180);

// Only what is known to be a document, picture, recording or archive, because a list of dangerous types is never
// complete. Left out on purpose: web pages and SVG (they run scripts, and are the usual fake sign-in page), Office files
// that say they carry macros, disk images, playlists, and anything that starts or sets up a program.
const ORDINARY = /\.(?:pdf|txt|text|log|md|csv|tsv|rtf|docx?|xlsx?|pptx?|ppsx?|od[tspg]|pages|numbers|key|epub|eml|msg|ics|vcf|png|jpe?g|jpe|jfif|gif|webp|bmp|tiff?|hei[cf]|avif|psd|mp3|m4a|aac|wav|flac|og[ga]|opus|wma|aiff?|midi?|amr|mp4|m4v|mov|avi|mkv|webm|wmv|mpe?g|3gp|zip|7z|rar|gz|tgz|tar|bz2|xz)$/i;
/** Whether an attachment may be opened straight from its message. Everything else has to be saved first. */
export const canOpen = (name: string) => ORDINARY.test(fileName(name));
/**
 * What Word, Excel and PowerPoint open. The older kinds can carry macros without saying so in their name, and all of them are only
 * opened carefully (read-only, macros off) when the system knows that they came from outside. So these open from a message only with that mark on them.
 */
export const needsMark = (name: string) => /\.(?:rtf|docx?|xlsx?|pptx?|ppsx?)$/i.test(fileName(name));
