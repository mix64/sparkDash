/**
 * Skip reason for tests that run the Spark-side shell programs for real: GNU
 * find/stat/du, /proc, systemd, nvidia-smi, `tail --pid`, SSH to this machine.
 * They only pass on Linux, so elsewhere (a Mac) they are reported as skipped
 * instead of failing.
 */
export const LINUX_ONLY = process.platform === "linux" ? false : "needs Linux: runs the Spark-side shell programs for real";
