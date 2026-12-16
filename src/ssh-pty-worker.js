// A native PTY lives in its own process: native failures and ConPTY handles must
// not take down the gateway or keep it alive after a session has ended.
let pty;
// @lydell/node-pty ships ready-made binaries for Windows, macOS and Linux (no C++ build tools needed);
// node-pty is still used when someone installed it instead.
try { pty = (await import('@lydell/node-pty')).default; }
catch { try { pty = (await import('node-pty')).default; } catch {} }
try { if (!pty) throw new Error('No PTY module is installed'); }
catch (error) {
  const message = { type: 'error', message: `PTY engine could not load. Run npm install for this Node.js version and platform. ${error.message}` };
  if (process.connected) process.send(message, () => process.exit(1)); else process.exit(1);
  await new Promise(() => {});
}

let terminal = null, stopping = false, paused = false, buffer = '', flushTimer, lastFlush = 0;
const send = (message, callback) => {
  if (process.connected) process.send(message, callback); else callback?.();
};
function flush() {
  clearTimeout(flushTimer); clearImmediate(flushTimer); flushTimer = null;
  if (!buffer) return;
  lastFlush = performance.now();
  const data = buffer; buffer = '';
  if (!process.connected) return;
  const writable = process.send({ type: 'data', data }, () => {
    if (paused && !stopping) { paused = false; terminal?.resume(); }
  });
  if (!writable && !paused && !stopping) { paused = true; terminal?.pause(); }
}
function stop() {
  if (stopping) return;
  stopping = true;
  try { terminal?.kill(); } catch {}
  setTimeout(() => process.exit(0), 700).unref();
}
process.on('message', (message) => {
  try {
    if (message.type === 'start' && !terminal && !stopping) {
      terminal = pty.spawn(message.file, message.args, {
        name: 'xterm-256color', cwd: message.cwd, env: message.env,
        cols: message.cols, rows: message.rows, useConpty: true,
      });
      // A typed character's echo leaves at once; only a burst of output (a build log, cat) is gathered
      // for up to 12 ms, so the browser gets fewer, larger messages.
      // On Windows the PTY may learn the process id only once ConPTY has connected (first output): report it then.
      let pidSent = terminal.pid > 0;
      terminal.onData((data) => {
        if (!pidSent && terminal.pid > 0) { pidSent = true; send({ type: 'pid', pid: terminal.pid }); }
        buffer += data;
        if (buffer.length >= 32_768) flush();
        else if (!flushTimer) flushTimer = performance.now() - lastFlush >= 12 ? setImmediate(flush) : setTimeout(flush, 12);
      });
      terminal.onExit(({ exitCode, signal }) => {
        stopping = true; flush();
        send({ type: 'exit', exitCode, signal }, () => process.exit(0));
      });
      send({ type: 'ready', pid: terminal.pid });
    } else if (message.type === 'input' && !stopping) terminal?.write(message.data);
    // A resize can race with the process exiting; that is not a terminal error.
    else if (message.type === 'resize' && !stopping) { try { terminal?.resize(message.cols, message.rows); } catch {} }
    else if (message.type === 'close') stop();
  } catch (error) {
    send({ type: 'error', message: error.message }); stop();
  }
});
process.on('disconnect', stop);
process.on('SIGTERM', stop);
