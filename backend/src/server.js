import { createApplication } from "./app.js";
const application = await createApplication();
const url = await application.listen(
  Number(process.env.PORT || 8000),
  process.env.IP || "0.0.0.0",
);
console.log(`ArrowMatch listening at ${url}`);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    const timeout = setTimeout(() => process.exit(1), 10000);
    timeout.unref();
    try {
      await application.close();
      process.exitCode = 0;
    } catch {
      process.exitCode = 1;
    }
  });
