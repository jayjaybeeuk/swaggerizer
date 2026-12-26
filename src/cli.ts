import path from "node:path";
import readline from "node:readline/promises";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { checkChanges, generate } from "./generate";
import { exceedsThreshold, formatReport, type FailOn } from "./contract";
import { optionsFromConfig, startSwaggerizer } from "./server";
import type { ChangeReport } from "./types";
import type { SwaggerizerConfig } from "./config";
import { loadConfig } from "./load-config";
import { pull } from "./pull";
import { mergeHeaders } from "./headers";

const FAIL_ON = ["breaking", "warning", "any", "none"] as const;
const VALIDATE_MODES = ["off", "warn", "enforce"] as const;
const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

async function confirm(reports: ChangeReport[]): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const breaking = reports.reduce((n, r) => n + r.counts.breaking, 0);
  const warnings = reports.reduce((n, r) => n + r.counts.warning, 0);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `\nThe specs contain ${breaking} breaking change(s) and ${warnings} warning(s) compared with the generated code.\n` +
        "Regenerate the client, models and mocks anyway? [y/N] "
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function configLoaded(file: string | undefined, quiet = false) {
  const loaded = await loadConfig(file);
  if (loaded && !quiet && !process.env.SWAGGERIZER_QUIET) {
    console.log(`Using ${path.relative(process.cwd(), loaded.file) || loaded.file}`);
  }
  return loaded;
}

async function configFrom(file: string | undefined, quiet = false) {
  return (await configLoaded(file, quiet))?.config;
}

function needSpecs(folder: unknown, config: SwaggerizerConfig | undefined) {
  if (!config && !(Array.isArray(folder) && folder.length)) {
    throw new Error("Pass --folder <specs…> or create a swaggerizer.config.ts (see the README).");
  }
}

const configOption = { type: "string", describe: "config file (default: ./swaggerizer.config.{ts,mts,js,mjs,json} when present)" } as const;
const folderOption = { alias: ["f", "specs"], type: "string", array: true, describe: "spec files, folders or URLs" } as const;
const headerOption = { alias: "H", type: "string", array: true, describe: "request header for spec URLs, e.g. -H 'Authorization: Bearer …'" } as const;

/**
 * `-H 'Name: value'` flags; undefined when there are none. The config's `headers` are merged
 * underneath by each command (see `specRequestHeaders`), so these always win.
 */
function headersFrom(flags: unknown): Record<string, string> | undefined {
  let headers: Record<string, string> = {};
  for (const h of (flags as string[] | undefined) ?? []) {
    const i = h.indexOf(":");
    const name = i > 0 ? h.slice(0, i).trim() : "";
    if (name) headers = mergeHeaders(headers, { [name]: h.slice(i + 1).trim() });
  }
  return Object.keys(headers).length ? headers : undefined;
}

export async function run(argv = process.argv): Promise<void> {
  await yargs(hideBin(argv))
    .scriptName("swaggerizer")
    .command(
      ["serve", "$0"],
      "Serve mock APIs from OpenAPI/Swagger specs with a live admin page",
      y =>
        y
          .option("config", configOption)
          .option("folder", folderOption)
          .option("header", headerOption)
          .option("port", { alias: "p", type: "number", describe: "port to listen on (default 8080)" })
          .option("host", { type: "string", describe: "interface to bind (default: all)" })
          .option("endpoint", { type: "string", describe: "path of the admin API and page (default swaggerizer)" })
          .option("allow-origin", {
            type: "string",
            array: true,
            describe: "origin or hostname allowed to call the admin API, besides localhost ('*' for any)"
          })
          .option("ui", { type: "boolean", default: true, describe: "serve the admin page (disable with --no-ui)" })
          .option("proxy", { type: "string", describe: "upstream base URL for 'Real API' mode (default: each spec's servers URL)" })
          .option("delay", { type: "number", describe: "default latency for every operation, in ms" })
          .option("fallback", { type: "string", describe: "proxy requests that match no operation to this URL" })
          .option("validate", {
            choices: VALIDATE_MODES,
            describe: "check requests against the spec: off (default), warn or enforce"
          })
          .option("state-file", { type: "string", describe: "persist scenario choices to this JSON file" })
          .option("generated", { alias: "output", type: "string", describe: "generated code folder: warn when the specs drift from it" })
          .option("watch", { alias: "w", type: "boolean", default: false, describe: "reload specs when files change" })
          .option("silent", { type: "boolean", default: false }),
      async args => {
        const config = await configFrom(args.config);
        needSpecs(args.folder, config);
        const fromConfig = config ? optionsFromConfig(config) : {};
        await startSwaggerizer({
          config,
          specs: args.folder as string[] | undefined,
          headers: headersFrom(args.header),
          port: args.port ?? config?.port ?? 8080,
          host: args.host ?? config?.host,
          endpoint: args.endpoint ?? fromConfig.endpoint,
          allowOrigins: (args["allow-origin"] as string[] | undefined) ?? fromConfig.allowOrigins,
          ui: args.ui,
          proxy: args.proxy,
          delay: args.delay ?? fromConfig.delay,
          fallback: args.fallback ?? fromConfig.fallback,
          validate: (args.validate as (typeof VALIDATE_MODES)[number] | undefined) ?? fromConfig.validate,
          stateFile: args["state-file"] ?? fromConfig.stateFile,
          generated: args.generated ?? fromConfig.generated,
          watch: args.watch,
          silent: args.silent
        });
      }
    )
    .command(
      "generate",
      "Generate a typed client, models and MSW mocks with orval — after warning about contract changes",
      y =>
        y
          .option("config", configOption)
          .option("folder", folderOption)
          .option("header", headerOption)
          .option("output", { alias: "o", type: "string", describe: "folder for generated code (default src/api)" })
          .option("client", { type: "string", describe: "orval client: fetch (default), axios, axios-functions, react-query, swr, vue-query, angular…" })
          .option("base-url", { type: "string", describe: "base URL baked into the generated client" })
          .option("mock", { type: "boolean", default: true, describe: "generate MSW handlers (disable with --no-mock)" })
          .option("state-file", { type: "string", describe: "embed scenario choices saved by `serve --state-file` as mock defaults" })
          .option("fail-on", { choices: FAIL_ON, default: "breaking" as FailOn, describe: "change level that needs confirmation" })
          .option("yes", { alias: "y", type: "boolean", default: false, describe: "accept contract changes without asking" })
          .option("runtime-import", { type: "string", describe: "module the generated wrapper imports (default swaggerizer/msw)" })
          .option("verbose", { type: "boolean", default: false, describe: "list non-breaking details too" }),
      async args => {
        const config = await configFrom(args.config);
        needSpecs(args.folder, config);
        const result = await generate({
          config,
          specs: args.folder as string[] | undefined,
          output: args.output,
          client: args.client,
          baseUrl: args["base-url"],
          mock: args.mock,
          stateFile: args["state-file"] ?? config?.stateFile,
          failOn: args["fail-on"] as FailOn,
          yes: args.yes,
          runtimeImport: args["runtime-import"],
          headers: headersFrom(args.header),
          verbose: args.verbose,
          color: useColor,
          confirm
        });
        if (result.skipped || result.failed.length) process.exitCode = 1;
      }
    )
    .command(
      ["diff", "check"],
      "Report new, removed and changed APIs compared with the last generated code (no files written)",
      y =>
        y
          .option("config", configOption)
          .option("folder", folderOption)
          .option("header", headerOption)
          .option("output", { alias: "o", type: "string", describe: "folder holding the generated code (default src/api)" })
          .option("fail-on", { choices: FAIL_ON, default: "breaking" as FailOn, describe: "exit 1 when changes reach this level" })
          .option("json", { type: "boolean", default: false, describe: "print the reports as JSON" })
          .option("verbose", { type: "boolean", default: false }),
      async args => {
        const config = await configFrom(args.config, args.json);
        needSpecs(args.folder, config);
        const { specs, reports } = await checkChanges(args.folder as string[] | undefined, args.output, config, headersFrom(args.header));
        // On stderr, so `--json` output stays parseable.
        for (const spec of specs) {
          for (const warning of spec.warnings.filter(w => /matches no operation/.test(w))) console.error(`  ! ${spec.id}: ${warning}`);
        }
        if (args.json) console.log(JSON.stringify(reports, null, 2));
        else for (const r of reports) console.log(formatReport(r, { color: useColor, verbose: args.verbose }) + "\n");
        if (reports.some(r => exceedsThreshold(r, args["fail-on"] as FailOn))) process.exitCode = 1;
      }
    )
    .command(
      "pull [ids..]",
      "Refresh committed spec files from the `source` URLs in swaggerizer.config.ts, showing what changed",
      y =>
        y
          .positional("ids", { type: "string", array: true, describe: "only these spec ids" })
          .option("config", configOption)
          .option("header", headerOption)
          .option("verbose", { type: "boolean", default: false }),
      async args => {
        const loaded = await configLoaded(args.config);
        if (!loaded) throw new Error("`pull` needs a swaggerizer.config.ts with `source` URLs.");
        const result = await pull({
          config: loaded.config,
          configDir: path.dirname(loaded.file),
          only: args.ids as string[] | undefined,
          headers: headersFrom(args.header),
          color: useColor,
          verbose: args.verbose
        });
        if (result.failed.length) process.exitCode = 1;
      }
    )
    .strict()
    .exitProcess(false)
    .fail((msg, err) => {
      throw err ?? new Error(msg);
    })
    .showHelpOnFail(false)
    .help()
    .parseAsync();
}

if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  run().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
