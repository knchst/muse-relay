import { getStore } from "../src/lib/runtime";

getStore().then(() => {
  process.stdout.write("Database schema and hash-only account bootstrap are ready.\n");
}).catch(() => {
  process.stderr.write("Database initialization failed. Check the database connection and hash-only bootstrap configuration. No connection details were logged.\n");
  process.exitCode = 1;
});
