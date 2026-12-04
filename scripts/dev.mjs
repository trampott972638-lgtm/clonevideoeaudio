import { spawn } from "node:child_process";
const children = [
  spawn(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      "-p",
      "tsconfig.server.json",
      "--watch",
      "--preserveWatchOutput",
    ],
    { stdio: "inherit" },
  ),
  spawn(process.execPath, ["--watch", "dist-server/index.js"], {
    stdio: "inherit",
  }),
  spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--configLoader",
      "native",
      "--host",
      "127.0.0.1",
    ],
    { stdio: "inherit" },
  ),
];
const stop = () => children.forEach((c) => c.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const child of children)
  child.on("exit", (code) => {
    stop();
    process.exitCode = code || 0;
  });
