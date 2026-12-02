// Exit only after stdout and stderr have handed their queued output to the OS: with a pipe, process.exit() right after
// console.log drops everything beyond the first 64 KiB. A reader that never drains the pipe must not keep the process alive,
// so the wait is capped.
export async function exitAfterOutput(code, { maxWaitMs = 5000 } = {}) {
  let timer;
  const capped = new Promise(resolve => { timer = setTimeout(resolve, maxWaitMs); timer.unref?.(); });
  // A zero-byte write's callback runs after the stream's pending writes (also on error).
  const flushed = Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise(resolve => { try { stream.write('', () => resolve()); } catch { resolve(); } })));
  await Promise.race([flushed, capped]);
  clearTimeout(timer);
  process.exit(code);
}
