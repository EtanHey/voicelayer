import { sttTestPaths } from "./setup/stt-env";
import { testSourceFiles } from "./setup/spawn-env-guard";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import ts from "typescript";
import { polishTranscriptionText } from "../stt-polish";

// On macOS a server on every address ("::", what Bun and Node use when none is
// named) is given automatic ports that another program already holds on
// 127.0.0.1, and a test that then calls 127.0.0.1 reaches that other program.
// Naming 127.0.0.1 makes macOS skip those ports.

/** Test servers that do not name their address, as "file:line". */
function serversWithoutAddress(source: string, file = "fixture.ts"): string[] {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const names = (node: ts.Expression | undefined, keys: string[]) =>
    !!node && ts.isObjectLiteralExpression(node) &&
    node.properties.some((property) => keys.includes(property.name?.getText(ast).replace(/["']/g, "") ?? ""));
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const [first, second] = node.arguments;
      const call = node.expression.getText(ast);
      const bun = call === "Bun.serve" && !names(first, ["hostname", "unix"]);
      const automatic = call.endsWith(".listen") && call !== "Bun.listen" && !!first && (
        (ts.isNumericLiteral(first) && (!second || ts.isFunctionLike(second))) ||
        (names(first, ["port"]) && !names(first, ["host"])));
      if (bun || automatic) found.push(`${file}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return found;
}

test("every test server names its address", () => {
  const missing = testSourceFiles(process.cwd()).flatMap((file) => serversWithoutAddress(readFileSync(file, "utf8"), file));
  expect(missing.join("\n")).toBe("");
});

test("the address check covers Bun and Node servers", () => {
  for (const source of ["Bun.serve({ port: 0, fetch })", "Bun.serve(options)", "server.listen(0)",
    "server.listen(0, () => {})", "server.listen({ port: 0 })"]) {
    expect(serversWithoutAddress(source)).toEqual(["fixture.ts:1"]);
  }
  for (const source of ['Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })', "Bun.serve({ unix: path, fetch })",
    'server.listen(0, "127.0.0.1", done)', 'server.listen({ port: 0, host: "127.0.0.1" })', "server.listen(socketPath)"]) {
    expect(serversWithoutAddress(source)).toEqual([]);
  }
});

test.skipIf(process.platform !== "darwin")("a server on every address can lose its calls to a program on 127.0.0.1", async () => {
  let taken = 0;
  const other = createServer((client) => {
    client.on("error", () => {});
    client.once("data", () => {
      taken++;
      client.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const { port } = other.address() as AddressInfo;
  const fetch = () => Response.json({ choices: [{ message: { content: "Keep every word." } }] });
  const everyAddress = Bun.serve({ hostname: "::", port, fetch });
  try {
    const result = await polishTranscriptionText({
      rawText: "keep every word",
      cleanedText: "keep every word",
      env: { ...sttTestPaths(), QA_VOICE_STT_POLISH: "on",
        QA_VOICE_STT_POLISH_ENDPOINT: `http://127.0.0.1:${port}/v1/chat/completions` },
    });
    expect(taken).toBe(1);
    expect(result).toMatchObject({ status: "failed", failureKind: "endpoint-error", text: "keep every word",
      reason: "polish health check failed: 404 Not Found" });
    expect(() => Bun.serve({ hostname: "127.0.0.1", port, fetch })).toThrow();
  } finally {
    everyAddress.stop(true);
    await new Promise<void>((resolve) => other.close(() => resolve()));
  }
});
