import pc from "picocolors";

export const log = {
  step: (msg: string) => console.log(`${pc.cyan("›")} ${msg}`),
  ok: (msg: string) => console.log(`${pc.green("✓")} ${msg}`),
  warn: (msg: string) => console.warn(`${pc.yellow("!")} ${msg}`),
  err: (msg: string) => console.error(`${pc.red("✗")} ${msg}`),
  info: (msg: string) => console.log(`  ${pc.dim(msg)}`),
  blank: () => console.log(""),
};

/** Renders a multi-line block with a dim left rule, for previews. */
export function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `  ${pc.dim("│")} ${line}`)
    .join("\n");
}

export function fatal(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  log.err(message);
  process.exit(1);
}
