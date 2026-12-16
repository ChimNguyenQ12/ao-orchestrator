import { randomBytes } from 'node:crypto';

// A fixed, transient shell hook. The browser can request it, but cannot supply shell code.
export function cwdHookCommand(marker) {
  if (!/^[a-f0-9]{24}$/.test(marker)) throw new Error('Invalid cwd setup marker');
  const fn = "__ao_cwd(){ printf '\\033]7;file://%s%s\\033\\\\' \"${HOSTNAME:-}\" \"$PWD\"; }";
  const bash = `case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in 'declare -a '*) eval 'PROMPT_COMMAND=(__ao_cwd "\${PROMPT_COMMAND[@]}")';; *) PROMPT_COMMAND="__ao_cwd\${PROMPT_COMMAND:+;$PROMPT_COMMAND}";; esac; history -d "$HISTCMD" 2>/dev/null`;
  return ` ${fn}; if [ -n "\${ZSH_VERSION:-}" ]; then eval 'precmd_functions+=(__ao_cwd)'; elif [ -n "\${BASH_VERSION:-}" ]; then ${bash}; fi; __ao_cwd; printf '\\033]777;ao-cwd-${marker}\\007'\r`;
}

const OSC7 = /\x1b\]7;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ECHO_START = '__ao_cwd(){';

// Capture just this setup's echo/output before it reaches replay history or the browser.
// Keystrokes arriving during the short handshake wait until the shell is ready again.
// A slow server may only read the setup after the timeout. Its echo then still arrives, so for a while
// (without holding the user's input) that echo keeps being removed instead of showing in the terminal.
export function createCwdSetup({ writeInput, emitOutput, timeoutMs = 5000, lateMs = 60_000, echoMs = 3000 }) {
  let pending = null, attempted = false, epoch = 0, late = null;
  function finish() {
    const p = pending;
    if (!p) return null;
    clearTimeout(p.timer); pending = null;
    const generation = epoch;
    if (p.input) queueMicrotask(() => { if (generation === epoch) writeInput(p.input); });
    return p;
  }
  function endLate() {
    const l = late;
    if (!l) return '';
    clearTimeout(l.timer); clearTimeout(l.tailTimer); late = null;
    return l.buf;
  }
  // A held tail (output that merely ends like "_" or "__ao") is shown if nothing follows it soon.
  function releaseTail() {
    if (!late || late.inEcho || !late.buf) return;
    const held = late.buf; late.buf = ''; late.release = true;
    try { emitOutput(held); } finally { if (late) late.release = false; }
  }
  function lateFor(ms) {
    clearTimeout(late.timer);
    late.timer = setTimeout(() => { const rest = endLate(); if (rest) emitOutput(rest); }, ms);
    late.timer.unref?.();
  }
  function failed() {
    const p = finish();
    if (!p) return;
    // The echo already came but the shell never confirmed: it cannot run the hook, so stop filtering.
    if (!p.output.includes(ECHO_START)) { late = { end: p.end, inEcho: false, buf: '', timer: null }; lateFor(lateMs); }
    emitOutput('\r\x1b[2K\r\n[Automatic folder tracking could not be enabled. Enter the folder path manually.]\r\n');
  }
  function lateFilter(data) {
    if (late.release) return data;
    clearTimeout(late.tailTimer);
    let buf = late.buf + data, out = '';
    late.buf = '';
    if (!late.inEcho) {
      const at = buf.indexOf(ECHO_START);
      if (at < 0) {
        // Hold back only a tail that could begin the echo, so ordinary output is not delayed.
        let keep = Math.min(buf.length, ECHO_START.length - 1);
        while (keep && !ECHO_START.startsWith(buf.slice(-keep))) keep--;
        late.buf = buf.slice(buf.length - keep);
        if (keep) { late.tailTimer = setTimeout(releaseTail, 200); late.tailTimer.unref?.(); }
        return buf.slice(0, buf.length - keep);
      }
      out = buf.slice(0, at); buf = buf.slice(at); late.inEcho = true;
      lateFor(echoMs); // the shell is running the hook now; its marker follows within moments
    }
    const at = buf.indexOf(late.end);
    if (at < 0) {
      if (buf.length > 64 * 1024) { endLate(); return out + buf; }
      late.buf = buf; return out;
    }
    const cwd = buf.slice(0, at).match(OSC7)?.at(-1) || '';
    const after = buf.slice(at + late.end.length);
    endLate();
    return out + '\r\x1b[2K' + cwd + after;
  }
  return {
    start() {
      if (attempted) return false;
      attempted = true;
      const marker = randomBytes(12).toString('hex');
      pending = { end: `\x1b]777;ao-cwd-${marker}\x07`, output: '', input: '', timer: setTimeout(failed, timeoutMs) };
      pending.timer.unref?.();
      writeInput(cwdHookCommand(marker));
      return true;
    },
    filter(data) {
      if (!pending) return late ? lateFilter(data) : data;
      pending.output += data;
      const at = pending.output.indexOf(pending.end);
      if (at < 0) { if (pending.output.length > 64 * 1024) failed(); return ''; }
      const before = pending.output.slice(0, at), after = pending.output.slice(at + pending.end.length);
      const cwd = before.match(OSC7)?.at(-1) || '';
      finish();
      // Redraw only the current prompt line; never guess wrapped rows or clear scrollback.
      return '\r\x1b[2K' + cwd + after;
    },
    queueInput(data) {
      if (!pending) return false;
      if (Buffer.byteLength(pending.input + data) > 32 * 1024) throw new Error('Folder setup input queue is full');
      pending.input += data; return true;
    },
    cancel() { epoch++; if (pending) clearTimeout(pending.timer); pending = null; endLate(); },
  };
}
