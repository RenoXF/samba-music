import { db } from "./db";
import { scanner } from "./services/scanner";

async function run() {
  const force = process.argv.includes("--force");
  await db.init();
  const res = await scanner.scanAll(force);
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
