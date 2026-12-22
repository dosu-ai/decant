const EXIT_GRACE_MS = 1_000;

export function exitOnceIdleOrAfterGrace(code: number): void {
  process.exitCode = code;
  // Bun keeps a process alive while any worker is blocked in a system call.
  setTimeout(() => process.exit(code), EXIT_GRACE_MS).unref();
}
