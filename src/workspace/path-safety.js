function shellQuote(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

async function assertNoSymlinkInPath(session, path, operation) {
  const label = operation === 'read' ? 'Read' : 'Write';
  const marker = operation === 'read' ? 'SYMLINK_READ_PATH' : 'SYMLINK_WRITE_PATH';
  const workdir = String(session.workdir || '/app').replace(/\/+$/, '') || '/';
  const prefix = workdir === '/' ? '/' : `${workdir}/`;
  let relative;
  if (path.startsWith('/')) {
    if (path === workdir) relative = '';
    else if (path.startsWith(prefix)) relative = path.slice(prefix.length);
    else throw new Error(`${label} blocked: path is outside the task workspace`);
  } else {
    relative = path.replace(/^\.\/+/, '');
  }
  const segments = relative.split('/').filter(Boolean);
  if (!segments.length || segments.some((part) => part === '.' || part === '..')) {
    throw new Error(`${label} blocked: invalid or escaping path`);
  }
  let current = workdir;
  const checks = [`if [ -L ${shellQuote(workdir)} ]; then echo '${marker}'; exit 42; fi`];
  for (const segment of segments) {
    current = current === '/' ? `/${segment}` : `${current}/${segment}`;
    checks.push(`if [ -L ${shellQuote(current)} ]; then echo '${marker}'; exit 42; fi`);
  }
  const result = await session.exec(checks.join('\n'), 30);
  if (result.exit_code !== 0) {
    throw new Error(`${label} blocked: destination or a parent directory is a symlink (${path}).`);
  }
}

export async function assertNoSymlinkInReadPath(session, path) {
  return assertNoSymlinkInPath(session, path, 'read');
}

export async function assertNoSymlinkInWritePath(session, path) {
  return assertNoSymlinkInPath(session, path, 'write');
}
