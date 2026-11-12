import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const action = process.argv[2];
if (action === "reset") {
  if (existsSync(".context/local-deployment/control.json")) {
    const { token } = JSON.parse(readFileSync(".context/local-deployment/control.json", "utf8"));
    try {
      await fetch("http://127.0.0.1:8090/stop", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          await fetch("http://127.0.0.1:8090/status", { signal: AbortSignal.timeout(1000) });
        } catch (error) {
          if (error.cause?.code !== "ECONNREFUSED") throw error;
          break;
        }
        if (attempt === 59) throw new Error("The launcher is still stopping; retry reset after it stops.");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
  }
  if (existsSync(".context/local-deployment/compose.env")) {
    for (const name of ["resolver.env", "relayer.env"]) {
      const file = `.context/local-deployment/${name}`;
      if (!existsSync(file)) writeFileSync(file, "");
    }
    execFileSync(
      "docker",
      [
        "compose",
        "--env-file",
        ".context/local-deployment/compose.env",
        "-f",
        "deployer/local/compose.yaml",
        "down",
        "--volumes",
        "--remove-orphans",
      ],
      { stdio: "inherit" },
    );
  }
  rmSync(".context/local-deployment", { recursive: true, force: true });
  console.log("Removed the local deployment, its generated files, and its database volumes.");
  process.exit(0);
}

try {
  const { token } = JSON.parse(readFileSync(".context/local-deployment/control.json", "utf8"));
  const endpoint = action === "down" ? "stop" : "status";
  const response = await fetch(`http://127.0.0.1:8090/${endpoint}`, {
    method: endpoint === "status" ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
} catch {
  console.error("The local deployment is not running.");
  process.exitCode = 1;
}
