// Checks on names a git server sends, before they become paths on the drive or lines of .git files.
// Tree entry names git itself refuses (verify_path): empty, ".", "..", a slash or NUL, and ".git" in any
// spelling a file system may treat as ".git" (case, trailing dots or spaces, ignorable Unicode, the 8.3
// name). A repository could otherwise ship its own .git/config (core.fsmonitor and friends run commands)
// or write outside the clone's folder.
const IGNORABLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2063\u206a-\u206f\ufeff]/g;
export function badName(name) {
  if (!name || name === "." || name === ".." || /[\/\0\\]/.test(name)) return true;
  const n = name.replace(IGNORABLE, "").replace(/[. ]+$/, "").toLowerCase();
  return n === ".git" || n === "git~1";
}
// A branch name safe to write into .git/config, HEAD and a ref path.
export const goodBranch = (b) => typeof b === "string" && /^[A-Za-z0-9._\/-]{1,200}$/.test(b) && !/(^|\/)\.|\.\.|\/\/|^\/|\/$|\.lock(\/|$)|^-/.test(b);
export const OID = /^[0-9a-f]{40}$/;
