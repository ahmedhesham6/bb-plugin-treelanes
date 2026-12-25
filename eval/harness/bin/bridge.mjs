// The sandbox has no network. This carries local port 4100 to the runner's socket and then starts the given command.
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

createServer(client => {
  const runner = connect("/run/gate/gate.sock");
  client.pipe(runner).pipe(client);
  client.on("error", () => runner.destroy()); runner.on("error", () => client.destroy());
}).listen(4100, "127.0.0.1", () => {
  const [command, ...args] = process.argv.slice(2);
  spawn(command, args, { stdio: "inherit" }).on("error", error => { console.error(error.message); process.exit(127); }).on("exit", code => process.exit(code ?? 1));
});
