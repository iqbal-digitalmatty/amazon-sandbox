// Startup file for Passenger (cPanel → Setup Node.js App). Run `npm run build` first.
// Passenger loads this with require() and can't pass `node --env-file`, so it is done here.
process.chdir(__dirname); // the sandbox reads res/, public/ and data/ from its own folder
try {
  process.loadEnvFile(".env"); // variables already set (e.g. in cPanel) win
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
import("./dist/src/index.js").catch((error) => {
  console.error("The sandbox could not start. Was `npm run build` run?", error);
  process.exit(1);
});
