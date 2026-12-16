// A message with attached files ends with this list (the agent opens the files from it). Titles and summaries
// use only the words the user typed; the screen shows the files as thumbnails instead.
export const ATTACHED_HEAD = 'Attached files — saved in the project; open them from disk (images included):';

export function withoutAttachments(text) {
  const s = String(text ?? ''), at = s.lastIndexOf('\n\n' + ATTACHED_HEAD);
  return at < 0 ? s : s.slice(0, at);
}
